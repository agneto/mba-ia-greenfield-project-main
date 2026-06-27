---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-06-26T00:00:00-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-06-26T00:00:00-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-06-26T00:00:00-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete video upload and processing pipeline: a video module with presigned-URL upload (up to 10GB without blocking the API), automatic background processing via BullMQ + Redis worker (FFprobe metadata extraction + FFmpeg thumbnail), unique URL per video, streaming via 302 redirect to MinIO, and download. All infrastructure (MinIO, Redis, video-worker container) runs in Docker Compose alongside the existing API.

---

## Technical Specifications

### Data Model

**Table: `videos`**

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | uuid | PK, generated | Internal identifier |
| `channel_id` | uuid | FK → channels(id), NOT NULL | Owner channel |
| `title` | varchar(255) | NOT NULL | Editable in Phase 04 |
| `status` | enum | NOT NULL, default `pending_upload` | Five-state lifecycle (TD-07) |
| `storage_key` | varchar(500) | nullable | MinIO object key for the video file |
| `thumbnail_key` | varchar(500) | nullable | MinIO object key for the thumbnail |
| `duration_seconds` | float | nullable | Extracted by FFprobe |
| `metadata` | jsonb | nullable | Full FFprobe format+streams output |
| `slug` | varchar(11) | UNIQUE, NOT NULL | URL identifier (base64url, TD-05) |
| `error_message` | text | nullable | Last worker error — set when status = error |
| `created_at` | timestamp | NOT NULL | Auto |
| `updated_at` | timestamp | NOT NULL | Auto |

**Enum: `video_status`**
```
pending_upload | queued | processing | ready | error
```

**Relationship:** `videos.channel_id` → `channels.id` (ManyToOne). A channel has many videos.

### API Contracts

#### POST /videos — Initiate upload
- **Auth:** authenticated (JWT required — global guard)
- **Body:** `{ title: string }` (1–255 chars, required)
- **Response 201:** `{ id: string, slug: string, uploadUrl: string }`
  - `uploadUrl` — presigned MinIO PUT URL, 15-minute expiry, public hostname
- **Errors:** 400 (validation), 401 (unauthenticated)
- **Effect:** Creates `Video` with `status = pending_upload`, derives `channel_id` from JWT `sub` (looks up user's channel), generates `slug` and `storage_key = videos/${slug}`, returns presigned upload URL.

#### POST /videos/:id/complete-upload — Notify upload done
- **Auth:** authenticated + channel owner
- **Params:** `id` — video UUID
- **Body:** none
- **Response 204:** no body
- **Errors:** 400 (invalid id), 401, 403 (not owner), 404 (video not found), 409 (upload not completed — object not in MinIO), 422 (wrong status — not pending_upload)
- **Effect:** Verifies object exists in MinIO (`HeadObject`). Transitions status `pending_upload → queued`. Publishes `{ videoId: id }` job to `VIDEO_PROCESSING_QUEUE` with 3 attempts + exponential backoff.

#### GET /videos/:slug — Get video info
- **Auth:** public (`@Public()`)
- **Response 200:** `{ id, slug, title, status, thumbnailUrl, durationSeconds, channelId, createdAt }`
  - `thumbnailUrl` — presigned MinIO GET URL (1-hour expiry, public hostname), or `null` if no thumbnail yet
- **Errors:** 404 (not found by slug)

#### GET /videos/:slug/stream — Stream video
- **Auth:** public (`@Public()`)
- **Response 302:** `Location: <presigned-GET-URL>` (1-hour expiry, public hostname)
- **Errors:** 404 (not found), 422 (status ≠ ready — use `VideoNotReadyException`)
- **Note:** MinIO handles HTTP Range requests from the browser's `<video>` element.

#### GET /videos/:slug/download — Download video
- **Auth:** public (`@Public()`)
- **Response 302:** `Location: <presigned-GET-URL-with-Content-Disposition>` (1-hour expiry)
- **Errors:** 404 (not found), 422 (status ≠ ready)

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Channel Owner |
|----------|-----------|---------------|---------------|
| POST /videos | ✗ | ✓ | — |
| POST /videos/:id/complete-upload | ✗ | — | ✓ |
| GET /videos/:slug | ✓ | ✓ | ✓ |
| GET /videos/:slug/stream | ✓ | ✓ | ✓ |
| GET /videos/:slug/download | ✓ | ✓ | ✓ |

Channel Owner check: `video.channel_id === user.channelId` (user's channelId resolved from `channels.user_id = JWT.sub`).

### Error Catalog

| Exception class | Code | HTTP | Message |
|-----------------|------|------|---------|
| `VideoNotFoundException` | `VIDEO_NOT_FOUND` | 404 | Video not found |
| `VideoNotReadyException` | `VIDEO_NOT_READY` | 422 | Video is not ready for playback |
| `UploadNotCompletedException` | `UPLOAD_NOT_COMPLETED` | 409 | Video file not found in storage — upload may not have completed |
| `VideoStatusConflictException` | `VIDEO_STATUS_CONFLICT` | 422 | Operation not allowed in current video status |
| `ForbiddenVideoAccessException` | `FORBIDDEN_VIDEO_ACCESS` | 403 | You do not own this video |

### Events / Messages

**Queue name constant:** `VIDEO_PROCESSING_QUEUE = 'video-processing'`

**Job name:** `'process-video'`

**Payload type:**
```typescript
interface VideoProcessingPayload {
  videoId: string; // UUID of the Video record
}
```

**Job options (published by VideosService):**
```typescript
{
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: true,
  removeOnFail: false,
}
```

**Worker processing steps (VideoProcessingConsumer.process):**
1. Load video from DB — verify status is `queued` or `processing` (idempotent retry safety).
2. Update status → `processing`.
3. Generate internal presigned GET URL for `storage_key` (15-min, uses internal MinIO endpoint).
4. Run `ffprobe` on the presigned URL → extract `duration_seconds` and `metadata`.
5. Run `ffmpeg` with the `thumbnail` filter (`-vf thumbnail,scale=1280:-1 -frames:v 1`) to capture a representative frame at `/tmp/thumb-${videoId}.jpg`.
6. Upload thumbnail Buffer to `thumbnail_key = thumbnails/${slug}.jpg`.
7. Update video: `{ status: 'ready', duration_seconds, metadata, thumbnail_key }`.
8. Remove the temp thumbnail file (best-effort `unlink`).

**Failure handling (`@OnWorkerEvent('failed')`):**
- Called after all retry attempts exhausted.
- Updates video: `{ status: 'error', error_message: error.message }`.

---

## Step Implementations

### SI-03.1 — Infrastructure: Config, Compose, and Worker Dockerfile

**Description:** Add storage and queue configuration namespaces, extend the Joi env validation schema, update Docker Compose with MinIO (+ init container), Redis, and video-worker, and add `Dockerfile.worker.dev`.

**Technical actions:**

- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading:
  - `STORAGE_ENDPOINT` (string, default `'http://minio:9000'`)
  - `STORAGE_PUBLIC_URL` (string, default `'http://localhost:9000'`)
  - `STORAGE_BUCKET` (string, default `'streamtube-videos'`)
  - `STORAGE_ACCESS_KEY` (string, required)
  - `STORAGE_SECRET_KEY` (string, required)
  - `STORAGE_USE_PATH_STYLE` (boolean, default `true`)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading:
  - `REDIS_HOST` (string, default `'redis'`)
  - `REDIS_PORT` (number, default `6379`)
- Update `src/config/env.validation.ts` — add Joi entries for all new env vars; `STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY` required; others with defaults
- Load `storageConfig` and `queueConfig` in `src/app.module.ts` (add to `ConfigModule.forRoot.load` array)
- Update `nestjs-project/compose.yaml`:
  - `minio` service: `minio/minio:latest`, command `server /data --console-address ":9001"`, ports `9000:9000` and `9001:9001`, env `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`, healthcheck on port 9000
  - `minio-init` service: `minio/mc`, depends on `minio` (healthy), entrypoint creates bucket `streamtube-videos` and exits
  - `redis` service: `redis:7-alpine`, port `6379:6379`, healthcheck via `redis-cli ping`
  - `video-worker` service: `build: { dockerfile: Dockerfile.worker.dev }`, same volume mount as API, depends on `db` (healthy), `redis` (healthy), `minio` (healthy)
  - `nestjs-api` now also depends on `redis` (started) and `minio` (healthy)
- Create `nestjs-project/Dockerfile.worker.dev`:
  - Base: `node:25.6.0-slim`
  - Install: `ffmpeg` via apt
  - WORKDIR `/home/node/app`
  - USER node
  - CMD runs the worker with ts-node
- Update `.env` (or `.env.example`) with new variables and Docker Compose defaults

**Dependencies:** None (first SI of the phase)

**Acceptance criteria:**
- `docker compose up` starts all services: db, mailpit, minio, minio-init (exits 0), redis, nestjs-api, video-worker
- MinIO console is accessible at `http://localhost:9001`
- `streamtube-videos` bucket exists after minio-init runs
- Redis is reachable from nestjs-api and video-worker containers
- API boots without errors (existing tests pass)

---

### SI-03.2 — Video Entity and Migration

**Description:** Create the `Video` entity with the five-state status enum, the `videos` table columns, the ManyToOne relation to `Channel`, and generate the migration.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts`:
  - `@Entity('videos')` with columns as per Data Model
  - `VideoStatus` enum exported from the same file: `PENDING_UPLOAD = 'pending_upload'`, `QUEUED = 'queued'`, `PROCESSING = 'processing'`, `READY = 'ready'`, `ERROR = 'error'`
  - `@ManyToOne(() => Channel, channel => channel.videos)` with `@JoinColumn({ name: 'channel_id' })`
  - `@Column({ type: 'enum', enum: VideoStatus, default: VideoStatus.PENDING_UPLOAD })` for status
  - `@Column({ type: 'varchar', length: 11, unique: true })` for slug
  - `@Column({ type: 'jsonb', nullable: true })` for metadata typed as `Record<string, unknown> | null`
- Update `src/channels/entities/channel.entity.ts` — add `@OneToMany(() => Video, video => video.channel) videos: Video[]` relation
- Create `src/videos/videos.module.ts` — `VideosModule` with `TypeOrmModule.forFeature([Video])`; exported so other modules can use the Video repository
- Generate migration: `npm run migration:generate -- src/database/migrations/CreateVideos` — review generated SQL for correct enum type, unique constraint on slug, index on channel_id, and foreign key to channels
- Update `src/test/create-test-data-source.ts` — add `Video` to the `cleanAllTables` function (DELETE FROM "videos" before channels/users) and export a combined entity list

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Unique slug constraint, enum valid values, channel FK, nullable fields nullable, required fields required, status default is pending_upload |
| `src/videos/videos.module.spec.ts` | Unit | Module compiles with TypeOrmModule.forFeature wiring |

**Dependencies:** SI-03.1

**Acceptance criteria:**
- `npm run migration:run` creates `videos` table with enum type `video_status`, unique slug, and FK to channels
- Inserting two videos with the same slug fails with unique constraint violation
- Inserting a video with an invalid status fails with enum constraint violation
- A newly created video has status `pending_upload` by default

---

### SI-03.3 — Storage Module

**Description:** Create a `StorageModule` with a `StorageService` that wraps the AWS SDK S3Client for MinIO: generates presigned upload/stream/download/internal URLs and uploads buffers. Handles public URL rewriting for client-facing URLs.

**Technical actions:**

- Install `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` in nestjs-project
- Create `src/storage/storage.module.ts` — `StorageModule` with `StorageService` as provider, marked `@Global()` and exported. Import `ConfigModule` to access `storageConfig`. The global marking avoids importing StorageModule in both VideosModule and WorkerModule.
- Create `src/storage/storage.service.ts` — `StorageService` injecting `storageCfg: ConfigType<typeof storageConfig>`:
  - Constructs **two** `S3Client`s sharing a base config (`region: 'us-east-1'`, `credentials`, `forcePathStyle: true`, `requestChecksumCalculation: 'WHEN_REQUIRED'`, `responseChecksumValidation: 'WHEN_REQUIRED'`): an **internal** client (`endpoint: STORAGE_ENDPOINT`) and a **public** client (`endpoint: STORAGE_PUBLIC_URL`). `host` is a signed header, so each presigned URL must be signed against the host the caller will hit — no string rewriting.
  - `generateUploadPresignedUrl(key: string): Promise<string>` — public client, PutObjectCommand, 15-min expiry
  - `generateStreamPresignedUrl(key: string): Promise<string>` — public client, GetObjectCommand, 1-hour expiry
  - `generateDownloadPresignedUrl(key: string, filename: string): Promise<string>` — public client, GetObjectCommand with `ResponseContentDisposition`, 1-hour expiry
  - `generateInternalPresignedUrl(key: string, expirySeconds?: number): Promise<string>` — internal client, GetObjectCommand — used by the worker for ffprobe/ffmpeg input
  - `putObject(key: string, body: Buffer, contentType: string): Promise<void>` — internal client, PutObjectCommand with Buffer body
  - `objectExists(key: string): Promise<boolean>` — internal client, HeadObjectCommand, catches NotFound error
- Add `StorageModule` to `src/app.module.ts` imports

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.spec.ts` | Unit | `generateUploadPresignedUrl` returns URL with public hostname; `generateInternalPresignedUrl` returns URL with internal hostname; `objectExists` returns true/false based on HeadObject mock; `putObject` calls PutObjectCommand with correct params |
| `src/storage/storage.service.integration-spec.ts` | Integration | Against real MinIO container: `putObject` uploads a Buffer; `objectExists` returns true after upload; `generateStreamPresignedUrl` returns a valid URL; HEAD request to URL returns 200 |

**Dependencies:** SI-03.1

**Acceptance criteria:**
- `StorageService.generateUploadPresignedUrl('videos/abc')` returns a URL starting with `http://localhost:9000/`
- `StorageService.generateInternalPresignedUrl('videos/abc')` returns a URL starting with `http://minio:9000/`
- `StorageService.objectExists('nonexistent')` returns `false` (real MinIO)
- After `StorageService.putObject('test/obj', Buffer.from('hi'), 'text/plain')`, `objectExists('test/obj')` returns `true` (real MinIO)

---

### SI-03.4 — Queue Infrastructure and Constants

**Description:** Define the queue constant and payload type, configure `BullModule.forRootAsync` at app root level, and provide the queue producer in `VideosModule`.

**Technical actions:**

- Create `src/videos/videos.constants.ts` — export `VIDEO_PROCESSING_QUEUE = 'video-processing'` and `VideoProcessingPayload` interface: `{ videoId: string }`
- Update `src/app.module.ts` — add `BullModule.forRootAsync({ inject: [queueConfig.KEY], useFactory: (cfg) => ({ connection: { host: cfg.redisHost, port: cfg.redisPort } }) })` to imports. This registers the Redis connection globally for all BullModule.registerQueue calls.
- Update `src/videos/videos.module.ts` — add `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })` to imports. This makes `@InjectQueue(VIDEO_PROCESSING_QUEUE)` available in VideosService.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.module.spec.ts` | Unit | Module compiles with BullModule.registerQueue wired; updated after SI-03.3 adds StorageModule |

**Dependencies:** SI-03.1, SI-03.3

**Acceptance criteria:**
- `AppModule` compiles with BullModule.forRootAsync without errors
- `VideosModule` compiles with BullModule.registerQueue
- The app starts (existing `GET /` test still passes)

---

### SI-03.5 — Upload Initiation: POST /videos

**Description:** Implement the `POST /videos` endpoint that creates a video record, generates the unique slug, derives the owner channel from the JWT, and returns a presigned upload URL.

**Technical actions:**

- Create `src/videos/dto/create-video.dto.ts` — `CreateVideoDto` with `@IsString() @MinLength(1) @MaxLength(255)` title
- Create `src/videos/slug.util.ts` — export `generateSlug(): string` → `crypto.randomBytes(8).toString('base64url')` (11 chars)
- Create `src/videos/videos.service.ts` — `VideosService` injecting `Repository<Video>`, `StorageService`, `@InjectQueue(VIDEO_PROCESSING_QUEUE) Queue`, `ChannelsService`:
  - `initiateUpload(userId: string, dto: CreateVideoDto): Promise<{ id, slug, uploadUrl }>`:
    1. Get channel via `channelsService.findByUserId(userId)` — channel must exist (it always does post-registration)
    2. Generate `slug = generateSlug()`; retry on unique constraint violation (max 3 attempts)
    3. `storage_key = \`videos/${slug}\``
    4. Save `Video` entity with `{ channel_id: channel.id, title, slug, storage_key, status: pending_upload }`
    5. `uploadUrl = await storageService.generateUploadPresignedUrl(storage_key)`
    6. Return `{ id: video.id, slug, uploadUrl }`
- Create `src/channels/channels.service.ts` — add `findByUserId(userId: string): Promise<Channel | null>` (if not already present in ChannelsService)
- Create `src/videos/videos.controller.ts` — `@Controller('videos')`:
  - `@Post() @HttpCode(201)` → `initiateUpload(@CurrentUser() user, @Body() dto)` returns `{ id, slug, uploadUrl }`
  - Full Swagger decorators
- Export `ChannelsModule` (or at minimum `ChannelsService`) and import in `VideosModule`
- Add `VideosModule` to `AppModule` imports

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/slug.util.spec.ts` | Unit | `generateSlug()` returns 11 chars, URL-safe, different on each call |
| `src/videos/videos.service.spec.ts` | Unit | `initiateUpload`: creates video with correct status/channel/slug; calls storageService; retries on slug collision; returns expected shape |
| `src/videos/videos.service.integration-spec.ts` | Integration | `initiateUpload` persists video in DB with correct channel_id; slug uniqueness constraint handled with retry |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos` returns 201 with `{ id, slug, uploadUrl }`; 401 without JWT; 400 with empty title |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**
- `POST /videos` with valid JWT and `{ title: "My Video" }` returns 201 with `{ id, slug, uploadUrl }`
- `uploadUrl` starts with `http://localhost:9000/` (public hostname)
- `uploadUrl` is a presigned PUT URL (contains `X-Amz-Signature`)
- `POST /videos` without JWT returns 401
- `POST /videos` with empty title returns 400

---

### SI-03.6 — Upload Completion: POST /videos/:id/complete-upload

**Description:** Implement the `POST /videos/:id/complete-upload` endpoint that verifies the video file exists in MinIO, transitions the status, and publishes the processing job.

**Technical actions:**

- Add `completeUpload(videoId: string, userId: string): Promise<void>` to `VideosService`:
  1. Load video by id (throw `VideoNotFoundException` if not found)
  2. Verify channel ownership: load user's channel, compare `video.channel_id === channel.id` (throw `ForbiddenVideoAccessException` if not owner)
  3. Verify `video.status === pending_upload` (throw `VideoStatusConflictException` if already queued/processing/ready/error)
  4. Verify object exists in MinIO via `storageService.objectExists(video.storage_key)` (throw `UploadNotCompletedException` if not found)
  5. Update `video.status = queued`
  6. Publish job: `await videoQueue.add('process-video', { videoId }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: false })`
- Add `@Post(':id/complete-upload') @HttpCode(204)` route to `VideosController`
- Add new domain exceptions to `src/common/exceptions/domain.exception.ts`: `VideoNotFoundException`, `VideoNotReadyException`, `UploadNotCompletedException`, `VideoStatusConflictException`, `ForbiddenVideoAccessException`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `completeUpload`: transitions status on valid call; throws VideoNotFoundException; throws ForbiddenVideoAccessException; throws VideoStatusConflictException on wrong status; throws UploadNotCompletedException when object missing; publishes job to queue |
| `src/videos/videos.service.integration-spec.ts` | Integration | Status transitions to queued in DB; job published (mock queue); throws on non-owner |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos/:id/complete-upload` returns 204 (mock MinIO objectExists = true); 403 on non-owner; 404 on unknown id; 409 when object not in MinIO; 422 on wrong status |

**Dependencies:** SI-03.5

**Acceptance criteria:**
- `POST /videos/:id/complete-upload` with valid JWT (owner) returns 204
- Video status transitions from `pending_upload` to `queued` in DB
- Processing job is published to `video-processing` queue
- Returns 403 if JWT user does not own the video
- Returns 409 if MinIO object not found (upload not complete)
- Returns 422 if video status is not `pending_upload`

---

### SI-03.7 — Video Worker (Processing Consumer)

**Description:** Create the NestJS standalone worker application that consumes processing jobs, runs FFprobe/FFmpeg, uploads thumbnails, and updates video status.

**Technical actions:**

- Create `src/worker/main.ts` — standalone bootstrap: `NestFactory.createApplicationContext(WorkerModule)`
- Create `src/worker/worker.module.ts` — `WorkerModule` imports:
  - `ConfigModule.forRoot({ isGlobal: true, load: [appConfig, databaseConfig, storageConfig, queueConfig], validationSchema: envValidationSchema, validationOptions: { allowUnknown: true, abortEarly: false } })`
  - `TypeOrmModule.forRootAsync` (same pattern as AppModule, using databaseConfig)
  - `TypeOrmModule.forFeature([Video])`
  - `BullModule.forRootAsync` (using queueConfig)
  - `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`
  - `StorageModule`
  - Provider: `VideoProcessingConsumer`
- Create `src/worker/video-processing.consumer.ts` — `@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 1 }) VideoProcessingConsumer extends WorkerHost`:
  - `process(job: Job<VideoProcessingPayload>)`:
    1. Load Video from DB; skip if status is `ready` or `error` (idempotent)
    2. Update status → `processing`
    3. Generate internal presigned GET URL for `storage_key` (1-hour, internal host)
    4. Run `ffprobe` on URL → parse duration and metadata
    5. Run `ffmpeg` with the `thumbnail` filter (`-vf thumbnail,scale=1280:-1 -frames:v 1`) → `/tmp/thumb-${videoId}.jpg`
    6. Read thumbnail Buffer; upload to `thumbnail_key = \`thumbnails/${video.slug}.jpg\``
    7. Update video: `{ status: ready, duration_seconds, metadata, thumbnail_key }`
    8. Remove the temp thumbnail file (best-effort `unlink`)
  - `@OnWorkerEvent('failed') onFailed(job, error)`:
    - If `job` is defined and attempts exhausted: update video `{ status: error, error_message: error.message }`
- Update `nestjs-project/Dockerfile.worker.dev`:
  - Install `ffmpeg` via apt
  - CMD: `["npx", "ts-node", "-r", "tsconfig-paths/register", "src/worker/main.ts"]`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/video-processing.consumer.spec.ts` | Unit | `process()`: updates status to processing, calls ffprobe mock, calls ffmpeg mock, uploads thumbnail, updates video to ready; idempotent on already-ready video; `onFailed()` sets status to error with message |

**Dependencies:** SI-03.3, SI-03.4, SI-03.2

**Acceptance criteria:**
- Worker container starts and connects to Redis queue (no errors in logs)
- When a job is published (via E2E trigger), worker processes the video: status transitions queued → processing → ready
- `thumbnail_key` is populated in DB after processing
- `duration_seconds` is populated
- On FFprobe failure, status transitions to `error` after 3 attempts

---

### SI-03.8 — Streaming, Download, and Info Endpoints

**Description:** Implement `GET /videos/:slug/stream`, `GET /videos/:slug/download`, and `GET /videos/:slug` endpoints. All are public (anonymous access).

**Technical actions:**

- Add `findBySlug(slug: string): Promise<Video>` to `VideosService` (throws `VideoNotFoundException` if not found)
- Add `getStream(slug: string): Promise<string>` to `VideosService`:
  - Load video; throw `VideoNotFoundException` if not found
  - Throw `VideoNotReadyException` if `status !== ready`
  - Return `storageService.generateStreamPresignedUrl(video.storage_key)`
- Add `getDownload(slug: string): Promise<string>` to `VideosService`:
  - Same as `getStream` but calls `generateDownloadPresignedUrl(video.storage_key, \`${video.title}.mp4\`)`
- Add `getInfo(slug: string): Promise<VideoInfoResponseDto>` to `VideosService`:
  - Load video; throw `VideoNotFoundException`
  - Build response including `thumbnailUrl` (presigned GET URL if thumbnail_key set, else null)
- Create `src/videos/dto/video-info.dto.ts` — `VideoInfoDto` with all public fields + `thumbnailUrl: string | null`
- Add three routes to `VideosController`:
  - `@Public() @Get(':slug') getInfo(...)` → returns VideoInfoDto
  - `@Public() @Get(':slug/stream') @Redirect() stream(...)` → `{ url: streamUrl, statusCode: 302 }`
  - `@Public() @Get(':slug/download') @Redirect() download(...)` → `{ url: downloadUrl, statusCode: 302 }`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `getStream` throws VideoNotReadyException for non-ready; returns presigned URL for ready video; `getDownload` includes Content-Disposition |
| `test/videos.e2e-spec.ts` | E2E | `GET /videos/:slug` returns 200 with video info; `GET /videos/:slug/stream` returns 302 for ready video, 422 for non-ready; `GET /videos/:slug/download` returns 302; all return 404 for unknown slug; all work without JWT (anonymous) |

**Dependencies:** SI-03.5, SI-03.6

**Acceptance criteria:**
- `GET /videos/:slug` returns 200 with `{ id, slug, title, status, thumbnailUrl, durationSeconds, channelId, createdAt }` without JWT
- `GET /videos/:slug/stream` returns 302 for a `ready` video without JWT
- `GET /videos/:slug/stream` returns 422 for a `pending_upload` video
- `GET /videos/:slug/download` returns 302 with a URL containing `Content-Disposition`
- All endpoints return 404 for unknown slug

---

### SI-03.9 — TypeScript Compilation, Lint, and Full Test Suite

**Description:** Run `npx tsc --noEmit`, `npm run lint`, and the full test suite (unit + integration + E2E). Fix any issues found.

**Technical actions:**

- Run `npx tsc --noEmit` — fix all TypeScript errors
- Run `npm run lint` — fix all ESLint errors
- Run `npm test -- --runInBand` — full unit + integration suite; fix any failures
- Run `npm run test:e2e` — E2E suite; fix any failures
- Update `src/test/create-test-data-source.ts` — add `'DELETE FROM "videos"'` to `cleanAllTables` before channels/users cleanup

**Tests:** Full suite — all existing tests (phases 01 and 02) plus all Phase 03 tests must pass.

**Dependencies:** All previous SIs

**Acceptance criteria:**
- `npx tsc --noEmit` exits with code 0
- `npm run lint` exits with code 0
- `npm test -- --runInBand` all tests pass
- `npm run test:e2e` all tests pass

---

## Dependency Map

```
SI-03.1 (infra/compose)
  └── SI-03.2 (Video entity + migration)
        └── SI-03.3 (StorageModule)    ← also depends on SI-03.1
              └── SI-03.4 (Queue infra)  ← also depends on SI-03.1
                    └── SI-03.5 (POST /videos)
                          └── SI-03.6 (complete-upload)
                                ├── SI-03.7 (worker)
                                └── SI-03.8 (stream/download/info)
                                      └── SI-03.9 (tsc/lint/tests)
```

---

## Deliverables

1. `docs/decisions/technical-decisions-phase-03-videos.md` — seven resolved TDs (queue, upload, worker, processing, slug, streaming, status)
2. `docs/phases/phase-03-videos/` — context.md, validation.md (clean), library-refs.md, phase-03-videos.md, progress.md
3. `nestjs-project/compose.yaml` — minio, minio-init, redis, video-worker services added
4. `nestjs-project/Dockerfile.worker.dev` — slim Node + FFmpeg
5. `nestjs-project/src/config/storage.config.ts` and `queue.config.ts`
6. `nestjs-project/src/storage/` — StorageModule + StorageService
7. `nestjs-project/src/videos/` — Video entity, slug util, VideosService, VideosController, DTOs, constants, tests
8. `nestjs-project/src/worker/` — main.ts, WorkerModule, VideoProcessingConsumer + unit tests
9. `nestjs-project/src/database/migrations/<timestamp>-CreateVideos.ts`
10. `nestjs-project/src/common/exceptions/domain.exception.ts` — five new video exceptions added
11. `CLAUDE.md` updated with Phase 03 section
