---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-06-26
scope_description: "Video upload pipeline: message queue selection, large-file upload strategy, video worker execution model, processing tools (FFprobe/FFmpeg), unique video URL generation, streaming delivery, and video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend delivering all video endpoints (upload initiation, completion, streaming, download, status) plus the video worker container, object storage integration (MinIO/S3), and message queue integration.
- `next-frontend/` — out of scope for this phase; video UI surfaces are deferred.

---

## TD-01: Message Queue Technology

**Scope:** Backend + Infrastructure

**Capability:** Fila de processamento em segundo plano e um worker que a consome

**Context:** The project architecture diagram explicitly lists "Message Queue (TBD)" as a component to be decided in Phase 03. The queue decouples the upload flow from video processing: after a video is uploaded, a job is published to the queue and a worker consumes it. The choice affects developer experience, infrastructure complexity, persistence guarantees, and NestJS integration.

**Options:**

### Option A: BullMQ + Redis (@nestjs/bullmq)
- BullMQ is a modern, Redis-backed job queue. The `@nestjs/bullmq` package provides first-class NestJS DI integration via `BullModule.forRootAsync()`, `@Processor()` decorator, and `WorkerHost` base class. Jobs are persisted in Redis with configurable retry, backoff, and TTL. Redis runs as a separate Docker service.
- **Pros:** Native NestJS integration — `@Processor`, `WorkerHost`, `@InjectQueue`, `@OnWorkerEvent` all wire into DI. Active maintenance by the BullMQ team. Rich job lifecycle (delayed, scheduled, prioritized, retried with exponential backoff). Redis is battle-tested, single binary, no extra protocol overhead. Job dashboard available (Bull Board). Concurrency per processor is configurable. TypeScript-first.
- **Cons:** Adds Redis as a new infrastructure dependency. In-process retry state stored in Redis — Redis restart loses in-flight job state (mitigated by persistence via `appendonly yes`). BullMQ requires Redis 6.0+ — addressed by the Redis 7 Docker image.

### Option B: RabbitMQ + @nestjs/microservices (AMQP)
- Message broker with AMQP protocol. `@nestjs/microservices` provides a `ClientProxy` for publishing and `@MessagePattern` for consuming. Queues can be durable (survive restart), have dead-letter queues, and support complex routing via exchanges.
- **Pros:** Dedicated message broker with strong durability and delivery guarantees. Dead-letter queue routing is native. Management UI included. Protocol-agnostic (AMQP, STOMP). Supports fan-out and topic exchanges for future publish-subscribe patterns (e.g., notify multiple services on video ready).
- **Cons:** NestJS microservices pattern forces a different service boundary model — `ClientProxy` publishes to RabbitMQ, consumer is a separate microservice with `@MessagePattern`. For a single-queue, single-consumer use case, this is significant boilerplate. Heavier than Redis (Java-based Erlang runtime). Steeper learning curve. Less ergonomic for a standalone background processor.

### Option C: PostgreSQL-backed queue (pg-boss or custom)
- Use PostgreSQL (already in the stack) as the queue backend via `pg-boss`. Jobs are stored as rows in a `pgboss` schema. No new infrastructure service needed.
- **Pros:** Zero new Docker service — leverages existing PostgreSQL. ACID semantics — job creation is atomic with the triggering database transaction (guaranteed delivery). Simple operational model.
- **Cons:** Polling-based — job pickup adds latency (configurable, minimum ~1s). Higher DB load (polling queries + job table writes) — acceptable for low-throughput video processing but not ideal. Less ecosystem support for NestJS. `pg-boss` API doesn't integrate with `@nestjs/bullmq` patterns. If the project ever adds Redis for caching, BullMQ becomes free.

**Recommendation:** **Option A (BullMQ + Redis)** — The first-class NestJS integration with `@nestjs/bullmq` is the decisive factor: processor, worker, and queue injection all use the standard NestJS DI model, making the worker consistent with the API codebase. Redis is a single binary (Alpine image under 30MB) with negligible operational cost at this scale. The video processing queue is fire-and-forget (low throughput, one job per upload), so RabbitMQ's exchange routing is unnecessary overhead.

**Decision:** A (BullMQ + Redis via @nestjs/bullmq)

---

## TD-02: Large File Upload Strategy

**Scope:** Backend + Infrastructure

**Capability:** Upload de vídeos de até 10GB sem travar o sistema

**Context:** Videos can be up to 10GB. If the API receives the file body (multipart upload), it must hold the connection open and stream the data to object storage — blocking a Node.js connection and a large memory buffer for the duration. An alternative is to offload the transfer to the client using a presigned URL, so the API only creates the metadata record and returns a one-time upload URL.

**Options:**

### Option A: Presigned URL (client uploads directly to MinIO/S3)
- `POST /videos` creates the video record (status: `pending_upload`) and returns a presigned `PUT` URL valid for 15 minutes. The client uploads the file directly to MinIO using the presigned URL. After the upload succeeds, the client calls `POST /videos/:id/complete-upload`, which the API uses to verify the object exists in MinIO and enqueue the processing job.
- **Pros:** API is never in the data path — no memory buffers, no connection held. API latency stays low regardless of file size. MinIO handles bandwidth and connection management. Scales to 10GB with zero API overhead. Standard pattern for large file uploads (S3 multipart, GCS signedURL, Azure SAS).
- **Cons:** Two API calls required per upload (initiation + completion). Client must handle the presigned PUT directly — requires proper Content-Type header on the PUT. Client must handle upload failures and retry independently. Requires a `complete-upload` guard to verify the object actually landed.

### Option B: Streaming Proxy through the API (multipart/form-data)
- API receives the file via `multipart/form-data`, streams it to MinIO using the S3 SDK `PutObject` with a Readable stream body, and returns 201 when complete. Multer (or busboy) handles streaming — no full file buffering.
- **Pros:** Single API call from client. API controls authorization at the multipart receipt layer — no two-step flow. Simpler client implementation.
- **Cons:** API holds the HTTP connection open for the entire upload duration — up to 10GB / connection speed. One long-lived connection per upload blocks an Express worker thread context (even if streaming, Node.js's I/O is async but the connection occupies a descriptor). Memory pressure if multiple concurrent uploads stream simultaneously. Client timeout management becomes complex for multi-gigabyte payloads over flaky connections.

### Option C: Chunked / Multipart Upload Protocol (resumable)
- Implement a resumable upload protocol: the client splits the file into chunks (e.g., 10MB), uploads each chunk with a sequential `PUT /videos/:id/chunks/:n`, and calls `POST /videos/:id/assemble` when complete. The API reassembles chunks in MinIO using S3 multipart upload composition.
- **Pros:** True resumability — interrupted uploads can continue from the last completed chunk. Better UX for unstable connections.
- **Cons:** Significantly more complex implementation: chunk state table, reassembly logic, S3 multipart upload lifecycle management, chunk expiry. Out of scope for Phase 03; the project plan does not mention resumability — only "without blocking the system".

**Recommendation:** **Option A (Presigned URL)** — For the project requirement of "upload de até 10GB sem impacto na performance do sistema", Option A is the only approach that fully removes the API from the data path. The two-step flow (initiate + complete) is a well-known pattern, easily documented, and the client implementation is straightforward. Option B may work for small files but becomes problematic at 10GB. Option C is future scope.

**Decision:** A (Presigned URL — client uploads directly to MinIO)

---

## TD-03: Video Worker Execution Model

**Scope:** Backend + Infrastructure

**Capability:** Fila de processamento em segundo plano e um worker que a consome

**Context:** The video worker consumes jobs from BullMQ, processes videos with FFmpeg, and updates the database. It can run as part of the API process or as a separate container. The architecture diagram shows the worker as an independent container ("Video Worker — FFmpeg").

**Options:**

### Option A: Separate Docker container (NestJS standalone application)
- A dedicated `Dockerfile.worker.dev` installs FFmpeg and starts a NestJS standalone app (`NestFactory.createApplicationContext()`) containing only the queue consumer, StorageModule, and TypeORM connection. No HTTP server. The worker connects to the same Redis and PostgreSQL as the API.
- **Pros:** Matches the architecture diagram — worker is a distinct container. Can be scaled independently. FFmpeg binary lives in the worker container only — API container stays lean. Crash or OOM in the worker does not affect the API. Restarted independently. Can have different resource limits (more CPU for FFmpeg).
- **Cons:** Shares codebase with the API — must be careful about what is imported (no HTTP-specific modules). Requires a separate Docker Compose service and Dockerfile.

### Option B: Background module in the same API process
- Add a `VideoWorkerModule` to the main API app with the BullMQ consumer. API and worker share the same Node.js process and container.
- **Pros:** No extra Dockerfile or Compose service. Simpler setup for development.
- **Cons:** FFmpeg must be installed in the API container. CPU-heavy FFmpeg processing competes with HTTP request handling. A crash in the processor could affect the API. Does not match the architecture diagram. Harder to scale independently.

**Recommendation:** **Option A (Separate container)** — The architecture diagram explicitly shows the worker as a distinct container. Separating FFmpeg processing from the HTTP API is the correct isolation model: the API container stays lean, and worker crashes do not impact API availability. The implementation cost is one Dockerfile and one Compose service — minimal.

**Decision:** A (Separate Docker container — NestJS standalone application in `src/worker/`)

---

## TD-04: Video Processing Tools (Metadata Extraction and Thumbnail Generation)

**Scope:** Backend (worker)

**Capability:** Processamento automático após o upload: extração de duração e metadados; Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The worker must (a) extract video duration and stream metadata and (b) generate a thumbnail image from a representative frame of the video (via FFmpeg's `thumbnail` filter, which avoids the black/blank frames a fixed-time seek can land on). Both operations require FFmpeg/FFprobe, which are installed in the worker container. The question is whether to use a Node.js wrapper library or invoke the binaries directly.

**Options:**

### Option A: fluent-ffmpeg npm package
- A callback/event-based Node.js wrapper around the FFmpeg and FFprobe CLIs. Provides `ffprobe()` for metadata and `.screenshot()` / `.frames()` for thumbnail extraction. Requires `@types/fluent-ffmpeg` for TypeScript.
- **Pros:** Higher-level API — abstracts CLI flags. Built-in error event handling. Progress events. TypeScript types.
- **Cons:** Callback-based API requires Promise wrapping. Adds two packages (`fluent-ffmpeg`, `@types/fluent-ffmpeg`) and a `setFfmpegPath` / `setFfprobePath` call in the worker. The abstraction is thin — for two specific operations, the underlying CLI flags are well-known.

### Option B: child_process (direct CLI invocation)
- Use `util.promisify(exec)` or `execFile` to invoke `ffprobe` and `ffmpeg` directly. FFprobe is called with `-print_format json -show_streams -show_format` to get structured JSON output. FFmpeg is called with `-ss 10 -vframes 1` to extract a frame.
- **Pros:** No extra npm packages. Full control over CLI flags — easy to adapt for different video formats. Output is JSON from ffprobe — parsed directly. Async via `util.promisify`. Simple and transparent.
- **Cons:** Must manually parse ffprobe JSON output and handle stderr separately. No abstraction layer if requirements grow complex. CLI invocation strings must escape paths (mitigated by using arrays with `execFile`).

**Recommendation:** **Option B (child_process)** — For the two specific operations required (ffprobe metadata + ffmpeg thumbnail frame), direct CLI invocation is simpler: zero extra dependencies, transparent CLI flags, and ffprobe's JSON output is a stable, well-documented format. The wrapper's abstractions add complexity without reducing code length for these simple use cases.

**Decision:** B (child_process — `util.promisify(execFile)` for both ffprobe and ffmpeg)

---

## TD-05: Unique Video URL Strategy

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros

**Context:** Each video needs a short, unique, URL-safe identifier (slug) that appears in API routes (`GET /videos/:slug/stream`). The slug must be collision-resistant and not expose sequential information.

**Options:**

### Option A: crypto.randomBytes + base64url encoding (no dependency)
- `crypto.randomBytes(8).toString('base64url')` generates 11 URL-safe characters from 64 bits of entropy. No dependency. Available in Node.js stdlib. Collision probability: with 1 million videos, the birthday-problem collision probability is ~2.7×10⁻⁸ — effectively zero. On collision (duplicate slug in DB), retry once.
- **Pros:** Zero extra dependency. Node.js stdlib. 64 bits of entropy covers any foreseeable video count. URL-safe (base64url charset: `A-Z a-z 0-9 - _`). Compact (11 chars).
- **Cons:** Not human-memorable (but slugs rarely need to be). Uppercase letters in base64url may be unexpected in video URLs (visual inconsistency with lowercase paths).

### Option B: nanoid (npm package)
- `nanoid` generates customizable random IDs. CJS-compatible via `nanoid@3.x` (v4+ is ESM-only). Default alphabet excludes similar-looking characters. Common choice in Node.js projects.
- **Pros:** Configurable alphabet (e.g., lowercase-only). Very popular library (~15M weekly downloads). Built-in collision-resistance guarantees.
- **Cons:** Adds a npm dependency. NestJS projects are CommonJS by default; `nanoid@4+` requires ESM interop (`createRequire` workaround). Pinning to `nanoid@3.x` to avoid ESM complications is a tradeoff. The functionality is trivially reproducible with stdlib.

### Option C: UUID v4 as slug
- Use `crypto.randomUUID()` (Node.js stdlib, available since v15.6). A standard UUID v4 is 36 chars including hyphens, or 32 chars without.
- **Pros:** Zero dependency. UUIDs are already used as primary keys in the project.
- **Cons:** Too long for URL slugs (36 chars with hyphens). Not compact. Exposes the UUID format in URLs.

**Recommendation:** **Option A (crypto.randomBytes + base64url)** — 64 bits of entropy, zero dependency, Node.js stdlib. The uppercase letters in base64url are acceptable in a video platform URL (similar to YouTube's ID format: `dQw4w9WgXcQ`). If lowercase-only is required, a custom base62 encoder can be added without a library. Collision retry is trivial.

**Decision:** A (crypto.randomBytes(8).toString('base64url') — 11-char URL-safe slug)

---

## TD-06: Video Streaming and Download Strategy

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Videos are stored in MinIO/S3 object storage. Clients need to stream (play progressively) and download videos. The API must serve video content either by proxying through the API or by redirecting to a presigned URL on the storage backend.

**Options:**

### Option A: 302 Redirect to Presigned URL (MinIO handles range requests)
- The API generates a presigned `GET` URL (valid 1 hour) from MinIO and returns a `302 Found` response with `Location: <presigned-url>`. MinIO handles HTTP Range requests (`bytes=0-`, `bytes=500000-`) natively, enabling progressive streaming and seek. For download, the presigned URL includes `ResponseContentDisposition: attachment; filename="..."`.
- **Pros:** API is entirely out of the data path — zero streaming bandwidth through the API server. MinIO handles range requests natively (required for HTML `<video>` seek). No buffering in the API layer. Works with any media player that follows redirects. Scales independently of API load.
- **Cons:** Presigned URL is exposed to the client — valid for 1 hour; if shared, it provides temporary direct MinIO access. The MinIO public URL must be accessible from the client (host:9000 port must be mapped in Docker Compose). URL expiry must be long enough for the video session (1 hour is sufficient).

### Option B: Proxy through API (stream bytes from MinIO)
- The API fetches the object from MinIO using `GetObjectCommand` and pipes the response body to the client. Handles Range headers by forwarding them to the MinIO request. Returns `206 Partial Content` when a Range header is present.
- **Pros:** Storage URL never exposed to client. API can add per-request authorization on every byte-range request. Consistent URL structure (no redirect).
- **Cons:** API is in the hot path for all video traffic — every byte-range request hits the API, consuming CPU, memory, and network bandwidth. Does not scale. For large videos (10GB), streaming proxy amplifies API resource consumption proportionally to viewership. Negates the benefit of object storage.

**Recommendation:** **Option A (302 redirect to presigned URL)** — Streaming video through the API is an anti-pattern at any scale: it couples API CPU/bandwidth to viewership. The presigned URL approach lets MinIO handle streaming, seek (via Range requests), and bandwidth — which is exactly what object storage is designed for. The 1-hour presigned URL expiry is sufficient for a streaming session. The client-accessible MinIO port (9000) is already mapped in Docker Compose.

**Decision:** A (302 redirect to presigned MinIO/S3 URL)

**Note on public URL:** MinIO's internal hostname (`minio:9000`) is not accessible from the client browser, so client-facing presigned URLs must target `STORAGE_PUBLIC_URL` (`http://localhost:9000` in dev). Because `host` is a SigV4-signed header, the StorageService signs these with a dedicated **public S3 client** (`endpoint: STORAGE_PUBLIC_URL`) rather than rewriting the origin after signing — string-rewriting the host invalidates the signature (`SignatureDoesNotMatch`). A separate **internal client** (`endpoint: STORAGE_ENDPOINT`) handles worker-internal operations and server-to-storage calls.

---

## TD-07: Video Status Lifecycle

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; ciclo de status do vídeo

**Context:** A video goes through multiple states from creation to playback. The status must be reflected in the database and transitions must be atomic to prevent race conditions. The project plan specifies "rascunho" (draft) as the initial state.

**Options:**

### Option A: Five-state enum (pending_upload → queued → processing → ready | error)
- `pending_upload`: video record created, awaiting client upload to MinIO.
- `queued`: object confirmed in MinIO, processing job published to queue.
- `processing`: worker has picked up the job and is actively processing.
- `ready`: processing complete — thumbnail generated, metadata stored, video is playable.
- `error`: processing failed after all retries — `error_message` column stores the last error.
- **Pros:** Clear separation between "waiting for upload" and "waiting for processing" — easier debugging. `error` is a terminal state distinct from `pending_upload` — clear semantics. `queued` prevents the API from publishing duplicate jobs if `complete-upload` is called twice. Gradual transitions are visible in the status endpoint.
- **Cons:** Five states require careful guard logic in endpoints (e.g., only `ready` videos can be streamed). More states = more `switch` branches in the service layer.

### Option B: Three-state enum (draft → processing → ready | error)
- `draft`: combines "awaiting upload" and "upload confirmed, job queued".
- `processing`: worker active.
- `ready` / `error`: terminal states.
- **Pros:** Simpler — fewer states to manage.
- **Cons:** `draft` conflates two distinct conditions (no file uploaded vs. file uploaded awaiting processing). Cannot detect "upload initiated but never completed" (which maps to `pending_upload` in Option A). Harder to distinguish "waiting for client to upload" from "in the queue".

**Recommendation:** **Option A (five-state enum)** — The distinction between `pending_upload` and `queued` is important for debugging and future cleanup jobs. A video stuck in `pending_upload` means the client never finished uploading; a video stuck in `queued` means the worker is backed up. These are different operational problems.

**Decision:** A (`pending_upload` → `queued` → `processing` → `ready` | `error`)

---

## Decisions Summary

| ID | Decision | Recommendation | Choice |
|----|----------|---------------|--------|
| TD-01 | Message Queue Technology | BullMQ + Redis | A (BullMQ + Redis via @nestjs/bullmq) |
| TD-02 | Large File Upload Strategy | Presigned URL (client → MinIO) | A (Presigned URL) |
| TD-03 | Worker Execution Model | Separate Docker container | A (Separate container, NestJS standalone) |
| TD-04 | Video Processing Tools | child_process | B (child_process via util.promisify) |
| TD-05 | Unique Video URL Strategy | crypto.randomBytes + base64url | A (11-char base64url slug) |
| TD-06 | Video Streaming Strategy | 302 redirect to presigned URL | A (302 redirect, MinIO handles range requests) |
| TD-07 | Video Status Lifecycle | Five-state enum | A (pending_upload → queued → processing → ready \| error) |
