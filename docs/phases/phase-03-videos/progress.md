# phase-03-videos — Progress

**Status:** completed
**SIs:** 9/9 completed

### SI-03.1 — Infrastructure: Config, Compose, and Worker Dockerfile
- **Status:** completed
- **Tests:** no tests (infra only)
- **Observations:** Added `redis`, `minio`, `minio-init`, and `video-worker` services to `compose.yaml`. Created `Dockerfile.worker.dev` with Node + ffmpeg. Added `storage.config.ts` and `queue.config.ts`. Added `STORAGE_*` and `REDIS_*` vars to `.env`. Registered `BullModule.forRootAsync` and `StorageModule` in `AppModule`.

### SI-03.2 — Video Entity and Migration
- **Status:** completed
- **Tests:** `src/videos/entities/video.entity.integration-spec.ts` (2 tests) — PASS
- **Observations:** Created `Video` entity with all columns from the data model (id, channel_id, title, status enum, storage_key, thumbnail_key, duration_seconds, metadata, slug, error_message, created_at, updated_at). Migration `1782525087486-CreateVideos` creates the `videos` table and enum type. Channel entity updated with `@OneToMany(() => Video, ...)` relation.

### SI-03.3 — Storage Module
- **Status:** completed
- **Tests:** `src/storage/storage.service.spec.ts` (11 tests), `src/storage/storage.service.integration-spec.ts` (4 tests) — PASS
- **Observations:** `StorageService` wraps `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`. Implements `generateUploadPresignedUrl`, `generateStreamPresignedUrl`, `generateDownloadPresignedUrl`, `generateInternalPresignedUrl`, `putObject`, `objectExists`. Uses **two S3 clients** — an internal client (`STORAGE_ENDPOINT` = `minio:9000`) for server-to-storage operations and worker-internal presigned URLs, and a public client (`STORAGE_PUBLIC_URL` = `localhost:9000`) that signs client-facing presigned URLs against the public host. `host` is a signed header, so signing against the internal host and rewriting the origin breaks the signature (`SignatureDoesNotMatch`) — hence two clients, no string rewriting. Both clients set `requestChecksumCalculation: 'WHEN_REQUIRED'` so AWS SDK v3 does not bake a CRC32 into presigned PUT URLs (which a browser/curl PUT cannot satisfy). `StorageModule` is `@Global()`. _(Storage signing fixed in `bugfix/phase-03-storage-presign-and-worker-entities`.)_

### SI-03.4 — Queue Infrastructure and Constants
- **Status:** completed
- **Tests:** no dedicated tests (wired as part of SI-03.5/SI-03.6 integration tests)
- **Observations:** `VIDEO_PROCESSING_QUEUE` constant defined in `videos.constants.ts`. `VideoProcessingPayload` interface exported. `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })` in `VideosModule`. Queue injected into `VideosService` via `@InjectQueue`.

### SI-03.5 — Upload Initiation: POST /videos
- **Status:** completed
- **Tests:** `src/videos/videos.service.spec.ts` (unit, 8 tests), `src/videos/videos.service.integration-spec.ts` (4 tests), `test/videos.e2e-spec.ts` (POST /videos cases) — PASS
- **Observations:** `POST /videos` requires JWT. Creates video row with `pending_upload` status, generates base64url slug, returns `{ id, slug, uploadUrl }`. Slug collision retry (up to 3 times) handled without a transaction via catch-and-retry pattern (FK not involved).

### SI-03.6 — Upload Completion: POST /videos/:id/complete-upload
- **Status:** completed
- **Tests:** `src/videos/videos.service.spec.ts`, `src/videos/videos.service.integration-spec.ts`, `test/videos.e2e-spec.ts` (complete-upload cases) — PASS
- **Observations:** `POST /videos/:id/complete-upload` requires JWT. Verifies the video belongs to the caller's channel. Calls `StorageService.objectExists` to confirm the file is actually in MinIO. Transitions status to `queued` and dispatches a BullMQ job with `{ videoId }`.

### SI-03.7 — Video Worker (Processing Consumer)
- **Status:** completed
- **Tests:** `src/worker/video-processing.consumer.spec.ts` (8 tests) — PASS
- **Observations:** `VideoProcessingConsumer` extends `WorkerHost`, decorated with `@Processor(VIDEO_PROCESSING_QUEUE)`. Uses FFprobe (via `child_process`) to extract duration and raw metadata, and FFmpeg with the `thumbnail` filter (`-vf thumbnail,scale=1280:-1 -frames:v 1`) to capture a representative frame at `/tmp/thumb-${videoId}.jpg`. Thumbnail uploaded to MinIO via `StorageService.putObject` under `thumbnails/${slug}.jpg`. Video row updated to `ready` with `duration_seconds`, `thumbnail_key`, `metadata`. On error (`@OnWorkerEvent('failed')`): status set to `error` with `error_message`. Worker bootstrapped via `NestFactory.createApplicationContext` (no HTTP adapter). The worker `DataSource` registers `Video`, `Channel` and `User` — TypeORM must resolve the full `Video → Channel → User` relationship graph or it fails to boot. _(Worker entity-graph fix in `bugfix/phase-03-storage-presign-and-worker-entities`.)_

### SI-03.8 — Streaming, Download, and Info Endpoints
- **Status:** completed
- **Tests:** `test/videos.e2e-spec.ts` (GET /videos/:slug, /stream, /download cases) — PASS
- **Observations:** `GET /videos/:slug` returns video info DTO (public, no auth required) — includes `thumbnailUrl` (presigned GET URL or null). `GET /videos/:slug/stream` returns 302 redirect to MinIO presigned URL (requires `ready` status). `GET /videos/:slug/download` returns 302 redirect with `Content-Disposition: attachment`. There is no separate `/thumbnail` endpoint — the thumbnail URL is returned as the `thumbnailUrl` field in the info DTO. All presigned URLs use the public-facing `STORAGE_PUBLIC_URL` origin.

### SI-03.9 — TypeScript Compilation, Lint, and Full Test Suite
- **Status:** completed
- **Tests:** 31/31 unit+integration suites (199 tests), 4/4 e2e suites (70 tests) — all PASS
- **Observations:** `npx tsc --noEmit` exits 0. `npm run lint` 0 errors (48 warnings, all pre-existing). All suites pass with `--runInBand`. Pipeline verified end-to-end against the Compose stack (real upload → worker → `ready`, with `duration_seconds`, `thumbnail_key`, `metadata`; stream/download 302). Phase 03 built on `feature/phase-03-video-upload-and-processing`; runtime storage/worker fixes on `bugfix/phase-03-storage-presign-and-worker-entities`.
