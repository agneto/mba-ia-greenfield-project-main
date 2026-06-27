import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { StorageService } from './storage.service';

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({
    send: jest.fn(),
  })),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  HeadObjectCommand: jest.fn(),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

import { S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const mockGetSignedUrl = getSignedUrl as jest.Mock;

function buildModule(
  overrides?: Record<string, string>,
): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        load: [storageConfig],
        ignoreEnvFile: true,
      }),
    ],
    providers: [StorageService],
  })
    .overrideProvider(storageConfig.KEY)
    .useValue({
      endpoint: 'http://minio:9000',
      publicUrl: 'http://localhost:9000',
      bucket: 'streamtube-videos',
      accessKey: 'streamtube',
      secretKey: 'streamtube_secret',
      usePathStyle: true,
      ...overrides,
    })
    .compile();
}

describe('StorageService', () => {
  let service: StorageService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await buildModule();
    service = module.get(StorageService);
  });

  // The first S3Client constructed is the internal one (server-to-storage),
  // the second is the public one (browser-facing presigned URLs).
  const internalSend = () =>
    (S3Client as jest.Mock).mock.results[0].value.send as jest.Mock;

  describe('client construction', () => {
    it('builds an internal client signed against the internal endpoint', () => {
      expect(S3Client).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ endpoint: 'http://minio:9000' }),
      );
    });

    it('builds a public client signed against the public endpoint', () => {
      expect(S3Client).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ endpoint: 'http://localhost:9000' }),
      );
    });

    it('disables automatic request checksums so presigned PUTs stay portable', () => {
      expect(S3Client).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          requestChecksumCalculation: 'WHEN_REQUIRED',
        }),
      );
    });
  });

  describe('generateUploadPresignedUrl', () => {
    it('returns the presigned URL signed against the public host', async () => {
      mockGetSignedUrl.mockResolvedValue(
        'http://localhost:9000/streamtube-videos/videos/abc?X-Amz-Signature=sig',
      );

      const url = await service.generateUploadPresignedUrl('videos/abc');
      expect(url).toBe(
        'http://localhost:9000/streamtube-videos/videos/abc?X-Amz-Signature=sig',
      );
    });
  });

  describe('generateInternalPresignedUrl', () => {
    it('returns the presigned URL signed against the internal host', async () => {
      mockGetSignedUrl.mockResolvedValue(
        'http://minio:9000/streamtube-videos/videos/abc?X-Amz-Signature=sig',
      );

      const url = await service.generateInternalPresignedUrl('videos/abc');
      expect(url).toBe(
        'http://minio:9000/streamtube-videos/videos/abc?X-Amz-Signature=sig',
      );
    });
  });

  describe('generateStreamPresignedUrl', () => {
    it('returns the presigned URL from the public client', async () => {
      mockGetSignedUrl.mockResolvedValue(
        'http://localhost:9000/bucket/key?sig=x',
      );

      const url = await service.generateStreamPresignedUrl('key');
      expect(url).toBe('http://localhost:9000/bucket/key?sig=x');
    });
  });

  describe('generateDownloadPresignedUrl', () => {
    it('passes Content-Disposition in the command', async () => {
      const { GetObjectCommand } = jest.requireMock('@aws-sdk/client-s3');
      mockGetSignedUrl.mockResolvedValue(
        'http://localhost:9000/bucket/key?sig=x',
      );

      await service.generateDownloadPresignedUrl('key', 'video.mp4');

      expect(GetObjectCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          ResponseContentDisposition: 'attachment; filename="video.mp4"',
        }),
      );
    });
  });

  describe('objectExists', () => {
    it('returns true when HeadObject succeeds', async () => {
      const mockSend = internalSend();
      mockSend.mockResolvedValue({});

      const result = await service.objectExists('videos/abc');
      expect(result).toBe(true);
    });

    it('returns false when HeadObject throws NotFound', async () => {
      const mockSend = internalSend();
      const err = Object.assign(new Error('Not Found'), { name: 'NotFound' });
      mockSend.mockRejectedValue(err);

      const result = await service.objectExists('videos/nonexistent');
      expect(result).toBe(false);
    });

    it('re-throws unexpected errors', async () => {
      const mockSend = internalSend();
      mockSend.mockRejectedValue(new Error('Network error'));

      await expect(service.objectExists('key')).rejects.toThrow(
        'Network error',
      );
    });
  });

  describe('putObject', () => {
    it('calls PutObjectCommand with correct params', async () => {
      const mockSend = internalSend();
      mockSend.mockResolvedValue({});
      const { PutObjectCommand } = jest.requireMock('@aws-sdk/client-s3');

      const buf = Buffer.from('test');
      await service.putObject('key', buf, 'image/jpeg');

      expect(PutObjectCommand).toHaveBeenCalledWith(
        expect.objectContaining({ Body: buf, ContentType: 'image/jpeg' }),
      );
    });
  });
});
