---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-04-08T14:58:57-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-06-26T00:00:00-03:00"
  docs/phases/phase-02-auth/context.md: "2026-05-12T13:36:17-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-05-12T12:23:19-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-05-12T12:21:12-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails) — MinIO/S3-compatible object storage
- Serviço de processamento em segundo plano (filas) — BullMQ + Redis
- Upload de vídeos de até 10GB sem impacto na performance — presigned PUT URL strategy (client → MinIO directly)
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload — status `pending_upload` on `POST /videos`
- Processamento automático após upload: extração de duração e metadados — FFprobe via child_process in worker
- Geração automática de thumbnail a partir de um frame do vídeo — FFmpeg via child_process in worker
- URL única por vídeo, sem conflito — 11-char base64url slug (crypto.randomBytes)
- Reprodução via streaming (sem necessidade de download completo) — 302 redirect to presigned MinIO GET URL (range requests handled by MinIO)
- Download do vídeo pelo usuário — 302 redirect to presigned URL with `Content-Disposition: attachment`

**Out of scope:** Upload UI (next-frontend), video editing (Fase 04), comments/likes/subscriptions (Fase 06), search (Fase 07), production S3 deployment, resumable/chunked upload protocol.

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/` (API + worker container)

**Deferred subprojects:** `next-frontend/` — video upload and playback UI deferred to future phases.

**Sequencing notes:** Depends on Fase 01 (base config patterns) and Fase 02 (JWT auth guard, channel entity, domain exception filter).

**Neighbors (for boundary detection only):** Fase 02 (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend + Infra | Message Queue Technology | decided | A (BullMQ + Redis) | @nestjs/bullmq@^11.x, bullmq@^5.x, ioredis@^5.x |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend + Infra | Large File Upload Strategy | decided | A (Presigned URL) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend + Infra | Worker Execution Model | decided | A (Separate Docker container) | — |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend (worker) | Video Processing Tools | decided | B (child_process) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Unique Video URL Strategy | decided | A (crypto.randomBytes base64url) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Backend | Streaming and Download Strategy | decided | A (302 redirect to presigned URL) | — |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Backend | Video Status Lifecycle | decided | A (pending_upload → queued → processing → ready \| error) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos | phase-03-videos/TD-02 |
| Serviço de processamento em segundo plano | phase-03-videos/TD-01 |
| Upload de até 10GB sem impacto | phase-03-videos/TD-02, phase-03-videos/TD-03 |
| Pré-cadastro automático como rascunho | phase-03-videos/TD-07 |
| Processamento automático: duração e metadados | phase-03-videos/TD-04, phase-03-videos/TD-03 |
| Geração automática de thumbnail | phase-03-videos/TD-04, phase-03-videos/TD-03 |
| URL única por vídeo | phase-03-videos/TD-05 |
| Reprodução via streaming | phase-03-videos/TD-06 |
| Download do vídeo | phase-03-videos/TD-06 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** BullMQ + Redis — First-class NestJS integration via `@nestjs/bullmq`, Redis is battle-tested and minimal operational cost.

**Libraries:** `@nestjs/bullmq@^11.x`, `bullmq@^5.x` (peer dep, already bundled by @nestjs/bullmq), `ioredis@^5.x`

### phase-03-videos/TD-02

**Recommendation:** Presigned URL — Removes API from the data path entirely. Client uploads directly to MinIO. API only creates the metadata record and returns the presigned PUT URL.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-03

**Recommendation:** Separate Docker container running a NestJS standalone application (`NestFactory.createApplicationContext`) with `@Processor` consumer. Container includes FFmpeg binary. Source lives in `nestjs-project/src/worker/`.

**Libraries:** — (shares nestjs-project deps)

### phase-03-videos/TD-04

**Recommendation:** child_process via `util.promisify(execFile)`. Zero extra dependencies. FFprobe outputs structured JSON (`-print_format json`). FFmpeg frame extraction with `-ss 10 -vframes 1`.

**Libraries:** — (Node.js stdlib)

### phase-03-videos/TD-05

**Recommendation:** `crypto.randomBytes(8).toString('base64url')` — 11-char, 64-bit entropy, zero dependency, URL-safe (same format as YouTube IDs). On collision, retry once.

**Libraries:** — (Node.js stdlib)

### phase-03-videos/TD-06

**Recommendation:** 302 redirect to presigned `GetObject` URL (1-hour expiry). MinIO handles HTTP Range requests natively — `<video>` seek works without API involvement. Public URL rewriting: `STORAGE_PUBLIC_URL` replaces internal Docker hostname (`minio:9000`) with external host (`localhost:9000`) in presigned URLs before returning to clients.

**Libraries:** — (aws-sdk already in TD-02)

### phase-03-videos/TD-07

**Recommendation:** Five-state enum: `pending_upload` → `queued` → `processing` → `ready` | `error`. Separates "waiting for client upload" from "job in queue". `error_message` column stores last failure reason.

**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01
**Recommendation:** @nestjs/config with `registerAs()` — used for all new config namespaces (`storage.config.ts`, `queue.config.ts`).

### phase-01-configuracao-base/TD-02
**Recommendation:** Joi for env validation — `envValidationSchema` extended with new storage and queue variables.

### phase-01-configuracao-base/TD-03
**Recommendation:** Namespaced config with `registerAs` — `storage` and `queue` namespaces follow the same pattern.

### phase-02-auth/TD-02
**Recommendation:** Custom JwtAuthGuard as APP_GUARD — all video endpoints protected by default. Video streaming and download endpoints require `@Public()` decorator (anonymous access per project plan: "Acesso anônimo à visualização de vídeos").

### phase-02-auth/TD-07
**Recommendation:** Custom Domain Exception Filter — new video-domain exceptions extend `DomainException` (e.g., `VideoNotFoundException`, `VideoNotReadyException`, `UploadNotCompletedException`, `ForbiddenVideoAccessException`).

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables validated by Joi schema in `src/config/env.validation.ts` — extend with new variables for storage and queue. _(from phase 01)_
- Config injected via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`. _(from phase 01)_
- `TypeOrmModule.forRootAsync` with `autoLoadEntities: true`, `synchronize: false` — new Video entity auto-loaded via `@Entity()`. _(from phase 01)_
- JwtAuthGuard registered as APP_GUARD — streaming and download endpoints must declare `@Public()`. _(from phase 02)_
- DomainException filter registered globally — new video exceptions extend `DomainException`. _(from phase 02)_
- ValidationPipe global with `whitelist: true`, `transform: true` — video DTOs follow same decorator pattern. _(from phase 02)_
- Migration files timestamped in `src/database/migrations/`. _(from phase 01/02)_
- Integration tests use `createTestDataSource()` from `src/test/create-test-data-source.ts`. _(from phase 02)_
- E2E tests use `jest-e2e.json` config with supertest. _(from phase 02)_
- Docker services communicate via Compose service name (`db`, `redis`, `minio`), never `localhost`. _(from CLAUDE.md)_

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|------------|--------|-----------|---------|
| Telas de upload, progresso e reprodução de vídeos | deferred | `next-frontend/` video UI not in scope for Fase 03. | — |
| Upload resumável / chunked protocol | deferred | Project plan does not specify resumability — only "sem travar o sistema". Option C from TD-02. | phase-03-videos/TD-02 |
| Ambiente de produção S3 | deferred | MinIO (dev) is S3-compatible; S3 swap is a config change, not a code change. | — |

## Testing Requirements

Refer to the `testing-guide-nestjs-project` Skill for layer requirements. Phase 03 introduces new entities (Video), services (VideosService, StorageService), a background processor (VideoProcessingConsumer), and new HTTP endpoints. Each layer covered:

- **Unit:** VideosService (mocked StorageService + Queue), StorageService (mocked S3Client), VideoProcessingConsumer (mocked execFile + StorageService + TypeORM), slug generation utility
- **Integration:** Video entity constraints (real DB), VideosService with real DB and mocked StorageService/Queue, StorageService with real MinIO container
- **E2E:** `POST /videos`, `POST /videos/:id/complete-upload`, `GET /videos/:slug/stream`, `GET /videos/:slug/download`, `GET /videos/:slug` — full HTTP lifecycle via supertest
