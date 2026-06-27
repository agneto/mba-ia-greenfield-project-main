---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-06-26T00:00:00-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-06-26T00:00:00-03:00"
issues: []
advisories:
  - id: ADV-01
    text: "Worker container requires FFmpeg binary — Dockerfile.worker.dev must install ffmpeg via apt. The worker reads video directly from MinIO via presigned URL (no local download), so FFprobe and FFmpeg must support HTTP input."
  - id: ADV-02
    text: "Presigned URL host rewriting: STORAGE_ENDPOINT (http://minio:9000) is the internal Docker hostname used by the S3Client. STORAGE_PUBLIC_URL (http://localhost:9000) is the client-accessible URL. StorageService must replace the endpoint origin with the public origin in all client-facing presigned URLs. Worker-internal presigned URLs (for ffprobe/ffmpeg input) use the internal endpoint directly."
  - id: ADV-03
    text: "BullMQ @Processor + WorkerHost: the worker module must NOT import HttpAdapterHost or any Express-specific provider. NestFactory.createApplicationContext() creates a context without an HTTP adapter."
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None. All seven open decision areas are resolved in technical-decisions-phase-03-videos.md:_
- _Queue technology: BullMQ + Redis (TD-01)_
- _Upload strategy: Presigned URL (TD-02)_
- _Worker execution model: Separate container (TD-03)_
- _Processing tools: child_process (TD-04)_
- _Unique URL: base64url slug (TD-05)_
- _Streaming strategy: 302 redirect (TD-06)_
- _Status lifecycle: five-state enum (TD-07)_

### Dependency Gaps

_None. All phase capabilities map to at least one TD:_
- _Storage: TD-02_
- _Queue + worker: TD-01, TD-03_
- _Upload without blocking: TD-02_
- _Auto-draft on initiation: TD-07_
- _Metadata extraction + thumbnail: TD-04_
- _Unique URL: TD-05_
- _Streaming + download: TD-06_

### Inherited Constraint Conflicts

_None. All inherited conventions are compatible:_
- _New config namespaces (`storage`, `queue`) follow the `registerAs` pattern from TD-01 phase 01._
- _Video exceptions extend `DomainException` from TD-07 phase 02._
- _JwtAuthGuard APP_GUARD: streaming and download endpoints explicitly noted as requiring `@Public()` in context.md._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None. Phase 03 has no UI scope — explicitly deferred._

## Advisories (non-blocking)

### ADV-01 — FFmpeg binary in worker container
The worker Dockerfile must install `ffmpeg` (includes `ffprobe`) via `apt-get install -y ffmpeg`. Both `ffprobe` and `ffmpeg` must support HTTP URLs as input — this is the default behavior in standard builds. No action required during planning; confirmed at implementation time (SI-03.1).

### ADV-02 — Public vs internal host for presigned URLs
Client-facing presigned URLs must target the public-accessible host, while server/worker operations target the internal Docker host. Because `host` is a SigV4-signed header, this is implemented with **two S3 clients** in `StorageService` (a public client signed against `STORAGE_PUBLIC_URL` and an internal client signed against `STORAGE_ENDPOINT`) — not by string-rewriting the origin after signing, which would invalidate the signature. This is documented in TD-06.

### ADV-03 — Worker uses NestFactory.createApplicationContext
The worker standalone app must not import any HTTP-specific modules (NestJS HTTP adapters, Express middleware, Swagger). WorkerModule imports: ConfigModule, TypeOrmModule, BullModule, StorageModule, and the VideoProcessingConsumer. No AuthModule or ThrottlerModule needed in the worker.

## Resolved Issues

_No issues were raised — phase went directly to clean status after full TD coverage verification._
