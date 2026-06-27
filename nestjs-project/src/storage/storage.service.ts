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
  private readonly s3Client: S3Client;
  private readonly bucket: string;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
  ) {
    this.s3Client = new S3Client({
      endpoint: storageCfg.endpoint,
      region: 'us-east-1',
      credentials: {
        accessKeyId: storageCfg.accessKey,
        secretAccessKey: storageCfg.secretKey,
      },
      forcePathStyle: storageCfg.usePathStyle,
    });
    this.bucket = storageCfg.bucket;
  }

  async generateUploadPresignedUrl(key: string): Promise<string> {
    const url = await getSignedUrl(
      this.s3Client,
      new PutObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: 900 },
    );
    return this.toPublicUrl(url);
  }

  async generateStreamPresignedUrl(key: string): Promise<string> {
    const url = await getSignedUrl(
      this.s3Client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: 3600 },
    );
    return this.toPublicUrl(url);
  }

  async generateDownloadPresignedUrl(
    key: string,
    filename: string,
  ): Promise<string> {
    const url = await getSignedUrl(
      this.s3Client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      }),
      { expiresIn: 3600 },
    );
    return this.toPublicUrl(url);
  }

  async generateInternalPresignedUrl(
    key: string,
    expirySeconds = 900,
  ): Promise<string> {
    return getSignedUrl(
      this.s3Client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: expirySeconds },
    );
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.s3Client.send(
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
      await this.s3Client.send(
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

  private toPublicUrl(url: string): string {
    if (
      !this.storageCfg.publicUrl ||
      this.storageCfg.publicUrl === this.storageCfg.endpoint
    ) {
      return url;
    }
    try {
      const internal = new URL(this.storageCfg.endpoint);
      const pub = new URL(this.storageCfg.publicUrl);
      return url.replace(internal.origin, pub.origin);
    } catch {
      return url;
    }
  }
}
