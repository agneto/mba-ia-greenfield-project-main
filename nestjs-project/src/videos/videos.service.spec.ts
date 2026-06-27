import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { QueryFailedError } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  ForbiddenVideoAccessException,
  UploadNotCompletedException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoStatusConflictException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from './videos.constants';
import { VideosService } from './videos.service';

const mockChannel = {
  id: 'chan-id',
  user_id: 'user-id',
  name: 'test',
  nickname: 'test',
};
const mockVideo = (overrides: Partial<Video> = {}): Video => ({
  id: 'vid-id',
  slug: 'slug1234567',
  title: 'Test',
  status: VideoStatus.PENDING_UPLOAD,
  storage_key: 'videos/slug1234567',
  thumbnail_key: null,
  duration_seconds: null,
  metadata: null,
  error_message: null,
  channel_id: 'chan-id',
  created_at: new Date(),
  updated_at: new Date(),
  channel: mockChannel as any,
  ...overrides,
});

function buildModule(): Promise<TestingModule> {
  return Test.createTestingModule({
    providers: [
      VideosService,
      {
        provide: getRepositoryToken(Video),
        useValue: {
          create: jest.fn((v) => v),
          save: jest.fn(),
          findOne: jest.fn(),
          update: jest.fn(),
        },
      },
      {
        provide: StorageService,
        useValue: {
          generateUploadPresignedUrl: jest
            .fn()
            .mockResolvedValue('http://localhost:9000/upload?sig=x'),
          generateStreamPresignedUrl: jest
            .fn()
            .mockResolvedValue('http://localhost:9000/stream?sig=x'),
          generateDownloadPresignedUrl: jest
            .fn()
            .mockResolvedValue('http://localhost:9000/dl?sig=x'),
          objectExists: jest.fn().mockResolvedValue(true),
        },
      },
      {
        provide: ChannelsService,
        useValue: {
          findByUserId: jest.fn().mockResolvedValue(mockChannel),
        },
      },
      {
        provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
        useValue: { add: jest.fn().mockResolvedValue({}) },
      },
    ],
  }).compile();
}

describe('VideosService', () => {
  let service: VideosService;
  let videoRepo: jest.Mocked<{
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  }>;
  let storageService: jest.Mocked<StorageService>;
  let queue: jest.Mocked<{ add: jest.Mock }>;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await buildModule();
    service = module.get(VideosService);
    videoRepo = module.get(getRepositoryToken(Video));
    storageService = module.get(StorageService);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
  });

  describe('initiateUpload', () => {
    it('creates video with correct fields and returns { id, slug, uploadUrl }', async () => {
      const saved = mockVideo();
      videoRepo.save.mockResolvedValue(saved);

      const result = await service.initiateUpload('user-id', {
        title: 'My Video',
      });

      expect(result).toMatchObject({ id: saved.id, slug: saved.slug });
      expect(result.uploadUrl).toContain('localhost:9000');
      expect(videoRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          channel_id: 'chan-id',
          title: 'My Video',
          status: VideoStatus.PENDING_UPLOAD,
        }),
      );
    });

    it('retries on unique constraint violation', async () => {
      const uniqueErr = Object.assign(
        new QueryFailedError('', [], new Error()),
        { code: '23505' },
      );
      const saved = mockVideo();
      videoRepo.save
        .mockRejectedValueOnce(uniqueErr)
        .mockResolvedValueOnce(saved);

      const result = await service.initiateUpload('user-id', { title: 'T' });
      expect(result.id).toBe(saved.id);
      expect(videoRepo.save).toHaveBeenCalledTimes(2);
    });

    it('calls storageService.generateUploadPresignedUrl with storage_key', async () => {
      const saved = mockVideo();
      videoRepo.save.mockResolvedValue(saved);

      await service.initiateUpload('user-id', { title: 'T' });

      expect(storageService.generateUploadPresignedUrl).toHaveBeenCalledWith(
        saved.storage_key,
      );
    });
  });

  describe('completeUpload', () => {
    it('transitions status to queued and publishes job', async () => {
      videoRepo.findOne.mockResolvedValue(mockVideo());
      videoRepo.update.mockResolvedValue({} as any);

      await service.completeUpload('vid-id', 'user-id');

      expect(videoRepo.update).toHaveBeenCalledWith('vid-id', {
        status: VideoStatus.QUEUED,
      });
      expect(queue.add).toHaveBeenCalledWith(
        'process-video',
        { videoId: 'vid-id' },
        expect.any(Object),
      );
    });

    it('throws VideoNotFoundException when video not found', async () => {
      videoRepo.findOne.mockResolvedValue(null);
      await expect(service.completeUpload('bad-id', 'user-id')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('throws ForbiddenVideoAccessException when user does not own video', async () => {
      videoRepo.findOne.mockResolvedValue(
        mockVideo({ channel_id: 'other-channel' }),
      );
      await expect(service.completeUpload('vid-id', 'user-id')).rejects.toThrow(
        ForbiddenVideoAccessException,
      );
    });

    it('throws VideoStatusConflictException when status is not pending_upload', async () => {
      videoRepo.findOne.mockResolvedValue(
        mockVideo({ status: VideoStatus.READY }),
      );
      await expect(service.completeUpload('vid-id', 'user-id')).rejects.toThrow(
        VideoStatusConflictException,
      );
    });

    it('throws UploadNotCompletedException when object not in storage', async () => {
      videoRepo.findOne.mockResolvedValue(mockVideo());
      storageService.objectExists.mockResolvedValue(false);
      await expect(service.completeUpload('vid-id', 'user-id')).rejects.toThrow(
        UploadNotCompletedException,
      );
    });
  });

  describe('getStream', () => {
    it('returns presigned URL for ready video', async () => {
      videoRepo.findOne.mockResolvedValue(
        mockVideo({ status: VideoStatus.READY, storage_key: 'videos/abc' }),
      );
      const url = await service.getStream('slug1234567');
      expect(url).toContain('localhost:9000');
    });

    it('throws VideoNotReadyException for non-ready video', async () => {
      videoRepo.findOne.mockResolvedValue(
        mockVideo({ status: VideoStatus.PENDING_UPLOAD }),
      );
      await expect(service.getStream('slug1234567')).rejects.toThrow(
        VideoNotReadyException,
      );
    });

    it('throws VideoNotFoundException for unknown slug', async () => {
      videoRepo.findOne.mockResolvedValue(null);
      await expect(service.getStream('unknown')).rejects.toThrow(
        VideoNotFoundException,
      );
    });
  });

  describe('getDownload', () => {
    it('calls generateDownloadPresignedUrl with filename including title', async () => {
      const video = mockVideo({ status: VideoStatus.READY, title: 'My Video' });
      videoRepo.findOne.mockResolvedValue(video);

      await service.getDownload(video.slug);

      expect(storageService.generateDownloadPresignedUrl).toHaveBeenCalledWith(
        video.storage_key,
        'My Video.mp4',
      );
    });
  });

  describe('getInfo', () => {
    it('returns VideoInfoDto with thumbnailUrl null when no thumbnail', async () => {
      const video = mockVideo({ thumbnail_key: null });
      videoRepo.findOne.mockResolvedValue(video);

      const info = await service.getInfo(video.slug);

      expect(info.thumbnailUrl).toBeNull();
      expect(info.id).toBe(video.id);
    });

    it('returns thumbnailUrl when thumbnail_key is set', async () => {
      const video = mockVideo({
        thumbnail_key: 'videos/abc/thumbnail.jpg',
        status: VideoStatus.READY,
      });
      videoRepo.findOne.mockResolvedValue(video);

      const info = await service.getInfo(video.slug);

      expect(info.thumbnailUrl).toContain('localhost:9000');
    });
  });
});
