---
libs:
  "@nestjs/bullmq":
    version: "^11.x"
    context7_id: "/nestjs/bull"
    fetched_at: "2026-06-26T00:00:00-03:00"
  bullmq:
    version: "^5.x"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-06-26T00:00:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-06-26T00:00:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-06-26T00:00:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-06-26T00:00:00-03:00"
---

# phase-03-videos — Library References

Libraries decided in this phase. Pulled from official docs and @nestjs/bullmq documentation.

---

## @nestjs/bullmq + bullmq

**Maps to:** phase-03-videos/TD-01 (Decision A — BullMQ + Redis)

### Module setup (API — producer side)

```typescript
// In VideosModule (or a shared QueueModule)
import { BullModule } from '@nestjs/bullmq';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [queueConfig.KEY],
      useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
        connection: {
          host: cfg.redisHost,
          port: cfg.redisPort,
        },
      }),
    }),
    BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
  ],
})
export class VideosModule {}
```

`BullModule.forRoot` / `forRootAsync` must be called once — either in `AppModule` or in the module that first uses BullMQ. Subsequent modules use `BullModule.registerQueue` only (no `forRoot`).

### Publishing a job (producer)

```typescript
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Injectable()
export class VideosService {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE) private readonly videoQueue: Queue,
  ) {}

  async enqueueProcessing(videoId: string): Promise<void> {
    await this.videoQueue.add(
      'process-video',
      { videoId },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
  }
}
```

### Worker (consumer side — standalone NestJS app)

```typescript
// Worker module imports BullModule.forRootAsync + BullModule.registerQueue
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';

@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 1 })
export class VideoProcessingConsumer extends WorkerHost {
  async process(job: Job<VideoProcessingPayload>): Promise<void> {
    // processing logic — throw on error to trigger retry
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<VideoProcessingPayload> | undefined, error: Error): Promise<void> {
    // Called after all retry attempts exhausted
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      // mark video as error
    }
  }
}
```

**Key contract:** `process()` must throw (or return a rejected Promise) to trigger BullMQ retry. BullMQ calls `onFailed` after the final attempt. The `job` parameter in `@OnWorkerEvent('failed')` may be `undefined` if the job cannot be loaded — always guard with `if (job)`.

### NestJS standalone app bootstrap (worker)

```typescript
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

async function bootstrap() {
  await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['log', 'error', 'warn'],
  });
  // App stays alive — BullMQ processor registers the Redis listener
}
bootstrap().catch(console.error);
```

---

## @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner

**Maps to:** phase-03-videos/TD-02 (Decision A — Presigned URL), TD-06 (Decision A — redirect to presigned URL)

### S3Client configuration for MinIO

```typescript
import { S3Client } from '@aws-sdk/client-s3';

const s3Client = new S3Client({
  endpoint: 'http://minio:9000',   // Internal Docker service name
  region: 'us-east-1',             // Any string — MinIO ignores region
  credentials: {
    accessKeyId: 'streamtube',
    secretAccessKey: 'streamtube_secret',
  },
  forcePathStyle: true,             // Required: MinIO uses path-style (bucket in path, not subdomain)
});
```

**Critical:** `forcePathStyle: true` is mandatory for MinIO. Without it, the SDK generates virtual-hosted-style URLs (`bucket.minio:9000`) which do not resolve inside Docker.

### Presigned upload URL (PUT)

```typescript
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const uploadUrl = await getSignedUrl(
  s3Client,
  new PutObjectCommand({ Bucket: 'streamtube-videos', Key: 'videos/abc123/original' }),
  { expiresIn: 900 }, // 15 minutes
);
// uploadUrl = http://minio:9000/streamtube-videos/videos/abc123/original?X-Amz-Signature=...
// Replace minio:9000 → localhost:9000 before returning to client
```

### Presigned stream/download URL (GET)

```typescript
import { GetObjectCommand } from '@aws-sdk/client-s3';

// For streaming
const streamUrl = await getSignedUrl(
  s3Client,
  new GetObjectCommand({ Bucket: 'streamtube-videos', Key: 'videos/abc123/original' }),
  { expiresIn: 3600 },
);

// For download (Content-Disposition in the signed request)
const downloadUrl = await getSignedUrl(
  s3Client,
  new GetObjectCommand({
    Bucket: 'streamtube-videos',
    Key: 'videos/abc123/original',
    ResponseContentDisposition: `attachment; filename="video.mp4"`,
  }),
  { expiresIn: 3600 },
);
```

### Check object existence

```typescript
import { HeadObjectCommand, NotFound } from '@aws-sdk/client-s3';

async function objectExists(s3: S3Client, bucket: string, key: string): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === 'NotFound') return false;
    throw err;
  }
}
```

**Note:** The SDK v3 throws an error with `name === 'NotFound'` (or `$metadata.httpStatusCode === 404`) for missing objects. Do not check for `NoSuchKey` — that is the `GetObject` error; `HeadObject` returns `NotFound`.

### Upload object (from Buffer — for thumbnail)

```typescript
import { PutObjectCommand } from '@aws-sdk/client-s3';

await s3Client.send(new PutObjectCommand({
  Bucket: 'streamtube-videos',
  Key: 'thumbnails/abc123.jpg',   // thumbnails/${slug}.jpg
  Body: thumbnailBuffer,          // Buffer from fs.readFile()
  ContentType: 'image/jpeg',
}));
```

### Public vs internal hosts: two S3 clients (not URL rewriting)

`host` is a signed header in SigV4. Signing a presigned URL against the internal
endpoint (`minio:9000`) and then string-replacing the origin to the public host
(`localhost:9000`) invalidates the signature → `SignatureDoesNotMatch`. Use two
S3 clients instead, each signing against the host the caller will actually hit:

```typescript
const baseConfig = {
  region: 'us-east-1',
  credentials: { accessKeyId, secretAccessKey },
  forcePathStyle: true,
  // SDK v3 (>=3.729) defaults to WHEN_SUPPORTED, which bakes a CRC32 checksum
  // into presigned URLs that a plain browser/curl PUT does not send. WHEN_REQUIRED
  // keeps presigned upload URLs usable by any HTTP client.
  requestChecksumCalculation: 'WHEN_REQUIRED' as const,
  responseChecksumValidation: 'WHEN_REQUIRED' as const,
};

// Server-to-storage ops + worker-internal presigned URLs (ffprobe/ffmpeg input)
const internalClient = new S3Client({ ...baseConfig, endpoint: STORAGE_ENDPOINT });
// Client-facing presigned upload/stream/download URLs handed to the browser
const publicClient = new S3Client({ ...baseConfig, endpoint: STORAGE_PUBLIC_URL });
```

When `STORAGE_PUBLIC_URL === STORAGE_ENDPOINT` (e.g. prod single endpoint) the two
clients are configured identically.

---

## child_process (Node.js stdlib)

**Maps to:** phase-03-videos/TD-04 (Decision B — child_process)

### FFprobe metadata extraction

```typescript
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

interface FfprobeOutput {
  format: { duration: string; size: string; bit_rate: string };
  streams: Array<{ codec_type: string; codec_name: string; width?: number; height?: number; r_frame_rate?: string }>;
}

async function getVideoMetadata(inputUrl: string): Promise<FfprobeOutput> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_streams',
    '-show_format',
    inputUrl,
  ]);
  return JSON.parse(stdout) as FfprobeOutput;
}
```

Using `execFile` (not `exec`) avoids shell injection — arguments are passed as an array, not a string. The `inputUrl` can be a presigned HTTP URL or a local file path.

### FFmpeg thumbnail extraction

```typescript
async function generateThumbnail(inputUrl: string, outputPath: string): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-i', inputUrl,
    '-vf', 'thumbnail,scale=1280:-1', // pick a representative frame, scale to 1280px wide
    '-frames:v', '1',
    '-y',                              // overwrite output
    outputPath,
  ]);
}
```

The `thumbnail` filter selects the most representative frame across the stream
(avoids black/blank frames a fixed-time seek can hit), and `scale=1280:-1`
normalizes the width to 1280px keeping aspect ratio.

### Temp file management

```typescript
import { readFile, unlink } from 'fs/promises';

const thumbPath = `/tmp/thumb-${videoId}.jpg`;
await generateThumbnail(presignedUrl, thumbPath);
const thumbBuffer = await readFile(thumbPath);
await unlink(thumbPath).catch(() => undefined); // best-effort cleanup
// upload thumbBuffer to MinIO under key `thumbnails/${slug}.jpg`
```
