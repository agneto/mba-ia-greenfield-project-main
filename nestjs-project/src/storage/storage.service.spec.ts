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

  describe('generateUploadPresignedUrl', () => {
    it('returns URL with public hostname after host replacement', async () => {
      mockGetSignedUrl.mockResolvedValue(
        'http://minio:9000/streamtube-videos/videos/abc?X-Amz-Signature=sig',
      );

      const url = await service.generateUploadPresignedUrl('videos/abc');
      expect(url).toBe(
        'http://localhost:9000/streamtube-videos/videos/abc?X-Amz-Signature=sig',
      );
    });
  });

  describe('generateInternalPresignedUrl', () => {
    it('returns URL with internal hostname (no replacement)', async () => {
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
    it('replaces internal host with public host', async () => {
      mockGetSignedUrl.mockResolvedValue('http://minio:9000/bucket/key?sig=x');

      const url = await service.generateStreamPresignedUrl('key');
      expect(url).toContain('http://localhost:9000');
      expect(url).not.toContain('minio:9000');
    });
  });

  describe('generateDownloadPresignedUrl', () => {
    it('passes Content-Disposition in the command', async () => {
      const { GetObjectCommand } = jest.requireMock('@aws-sdk/client-s3');
      mockGetSignedUrl.mockResolvedValue('http://minio:9000/bucket/key?sig=x');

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
      const mockSend = (S3Client as jest.Mock).mock.results[0].value
        .send as jest.Mock;
      mockSend.mockResolvedValue({});

      const result = await service.objectExists('videos/abc');
      expect(result).toBe(true);
    });

    it('returns false when HeadObject throws NotFound', async () => {
      const mockSend = (S3Client as jest.Mock).mock.results[0].value
        .send as jest.Mock;
      const err = Object.assign(new Error('Not Found'), { name: 'NotFound' });
      mockSend.mockRejectedValue(err);

      const result = await service.objectExists('videos/nonexistent');
      expect(result).toBe(false);
    });

    it('re-throws unexpected errors', async () => {
      const mockSend = (S3Client as jest.Mock).mock.results[0].value
        .send as jest.Mock;
      mockSend.mockRejectedValue(new Error('Network error'));

      await expect(service.objectExists('key')).rejects.toThrow(
        'Network error',
      );
    });
  });

  describe('putObject', () => {
    it('calls PutObjectCommand with correct params', async () => {
      const mockSend = (S3Client as jest.Mock).mock.results[0].value
        .send as jest.Mock;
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
