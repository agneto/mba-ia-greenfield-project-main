import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import storageConfig from '../config/storage.config';

@Injectable()
export class StorageService {
  /** Server-to-storage operations and worker-internal presigned URLs (minio:9000). */
  private readonly internalClient: S3Client;
  /** Presigned URLs handed to external clients/browsers (localhost:9000). */
  private readonly publicClient: S3Client;
  private readonly bucket: string;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
  ) {
    const baseConfig = {
      region: 'us-east-1',
      credentials: {
        accessKeyId: storageCfg.accessKey,
        secretAccessKey: storageCfg.secretKey,
      },
      forcePathStyle: storageCfg.usePathStyle,
      // AWS SDK v3 (>=3.729) defaults to WHEN_SUPPORTED, which bakes a CRC32
      // checksum into presigned URLs. A plain client (browser/curl) PUT does
      // not send that header, so MinIO/S3 rejects it with SignatureDoesNotMatch.
      // WHEN_REQUIRED keeps presigned upload URLs usable by any HTTP client.
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };

    // `host` is a signed header, so the presigned URL must be signed against the
    // exact host the client will hit. Signing with the internal endpoint and then
    // rewriting the host string breaks the signature (SignatureDoesNotMatch).
    // Two clients keep server-side (internal) and client-facing (public) hosts
    // each signed correctly. When both URLs are equal (e.g. prod single endpoint),
    // the two clients are configured identically.
    this.internalClient = new S3Client({
      ...baseConfig,
      endpoint: storageCfg.endpoint,
    });
    this.publicClient = new S3Client({
      ...baseConfig,
      endpoint: storageCfg.publicUrl || storageCfg.endpoint,
    });
    this.bucket = storageCfg.bucket;
  }

  async generateUploadPresignedUrl(key: string): Promise<string> {
    return getSignedUrl(
      this.publicClient,
      new PutObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: 900 },
    );
  }

  async generateStreamPresignedUrl(key: string): Promise<string> {
    return getSignedUrl(
      this.publicClient,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: 3600 },
    );
  }

  async generateDownloadPresignedUrl(
    key: string,
    filename: string,
  ): Promise<string> {
    return getSignedUrl(
      this.publicClient,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      }),
      { expiresIn: 3600 },
    );
  }

  async generateInternalPresignedUrl(
    key: string,
    expirySeconds = 900,
  ): Promise<string> {
    return getSignedUrl(
      this.internalClient,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: expirySeconds },
    );
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.internalClient.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async objectExists(key: string): Promise<boolean> {
    try {
      await this.internalClient.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return true;
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === 'NotFound' || err.name === '404')
      ) {
        return false;
      }
      const asAny = err as Record<string, unknown>;
      if (
        asAny['$metadata'] &&
        (asAny['$metadata'] as Record<string, unknown>)['httpStatusCode'] ===
          404
      ) {
        return false;
      }
      throw err;
    }
  }
}
