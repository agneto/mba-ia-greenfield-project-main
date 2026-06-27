# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `redis` — Redis 7, port `6379` — BullMQ job queue backend
- `minio` — MinIO object storage, API port `9000`, console port `9001`, credentials `streamtube`/`streamtube_secret`
- `minio-init` — one-shot container that creates the `streamtube-videos` bucket on startup
- `mailpit` — SMTP capture, port `1025` (SMTP), port `8025` (web UI)
- `video-worker` — video processing container (FFmpeg + Node), consumes BullMQ jobs from Redis

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Verify Redis is ready
docker compose exec redis redis-cli ping   # expect PONG

# Check MinIO health
curl -s http://localhost:9000/minio/health/live   # expect 200

# Check container logs
docker compose logs nestjs-api
docker compose logs db
docker compose logs video-worker

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

### Domain Modules

| Module | Provider class | Registered in | Notes |
|--------|---------------|--------------|-------|
| `UsersModule` | `UsersService` | `AppModule` | User CRUD, profile |
| `AuthModule` | `AuthService`, `JwtStrategy` | `AppModule` | JWT auth, refresh tokens, email verification |
| `ChannelsModule` | `ChannelsService` | `AppModule` | One channel per user, auto-created on registration |
| `StorageModule` | `StorageService` | `AppModule` | `@Global()` — S3-compatible (MinIO) presigned URL generation; injected globally |
| `VideosModule` | `VideosService`, `VideosController` | `AppModule` | Video lifecycle: upload initiation, completion, streaming, download |
| `MailModule` | `MailService` | `AppModule` | Transactional email via Nodemailer |

### Video Endpoints (`/videos`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/videos` | JWT | Initiate upload — creates video row, returns `{ id, slug, uploadUrl }` |
| `POST` | `/videos/:id/complete-upload` | JWT | Mark upload done — verifies file in MinIO, dispatches BullMQ job |
| `GET` | `/videos/:slug` | public | Video info DTO (id, slug, title, status, thumbnailUrl, durationSeconds, channelId, createdAt) — `thumbnailUrl` is a presigned GET URL (or null if no thumbnail yet) |
| `GET` | `/videos/:slug/stream` | public | 302 → presigned stream URL (requires `ready` status) |
| `GET` | `/videos/:slug/download` | public | 302 → presigned download URL with `Content-Disposition: attachment` (requires `ready` status) |

### Video Processing Worker

The `video-worker` container runs as a separate NestJS application context (`src/worker/main.ts`) bootstrapped with `NestFactory.createApplicationContext`. It has no HTTP adapter.

Its `WorkerModule` (`src/worker/worker.module.ts`) registers `Video`, `Channel` and `User` in its TypeORM `DataSource` — the worker only queries `Video`, but TypeORM must resolve the full `Video → Channel → User` relationship graph or it fails to boot.

`VideoProcessingConsumer` (`src/worker/video-processing.consumer.ts`) extends `WorkerHost` and processes `VIDEO_PROCESSING_QUEUE` jobs:
1. Sets the video row to `processing`, then loads it from DB
2. Generates an internal presigned URL for the video file (uses `minio:9000` directly)
3. Runs `ffprobe` to extract duration and metadata
4. Runs `ffmpeg` with the `thumbnail` filter (`-vf thumbnail,scale=1280:-1 -frames:v 1`) to capture a representative frame
5. Uploads the thumbnail to MinIO via `StorageService.putObject` under `thumbnails/${slug}.jpg`
6. Updates video row to `ready` with `duration_seconds`, `thumbnail_key`, `metadata`
7. On error (`@OnWorkerEvent('failed')`): updates status to `error` with `error_message`

### StorageService

`StorageService` (`src/storage/storage.service.ts`) is a global provider that wraps `@aws-sdk/client-s3` with **two S3 clients**, because `host` is a SigV4-signed header — a presigned URL must be signed against the exact host the caller will hit (signing internally and rewriting the origin yields `SignatureDoesNotMatch`):

- **Internal client** — `endpoint: STORAGE_ENDPOINT` (e.g. `http://minio:9000`). Used for server-to-storage operations (`putObject`, `objectExists`) and the worker's internal presigned input URLs.
- **Public client** — `endpoint: STORAGE_PUBLIC_URL` (e.g. `http://localhost:9000`). Signs client-facing presigned upload/stream/download URLs against the public host.
- Both clients set `requestChecksumCalculation`/`responseChecksumValidation` to `WHEN_REQUIRED`, so the SDK does not bake a CRC32 checksum into presigned PUT URLs (a plain browser/curl PUT cannot send it, which would otherwise cause `SignatureDoesNotMatch`).
- When `STORAGE_PUBLIC_URL === STORAGE_ENDPOINT` (e.g. a single prod endpoint), the two clients are configured identically.

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
