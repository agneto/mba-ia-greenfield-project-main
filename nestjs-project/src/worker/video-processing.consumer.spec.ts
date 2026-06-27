import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFile, unlink } from 'fs/promises';
import type { Job } from 'bullmq';
import { VideoStatus } from '../videos/entities/video.entity';
import type { VideoProcessingPayload } from '../videos/videos.constants';
import { VideoProcessingConsumer } from './video-processing.consumer';

// Mock execFile with util.promisify.custom so that promisify(execFile) returns the custom fn,
// allowing full control over { stdout, stderr } resolution in tests.
jest.mock('child_process', () => {
  const util = jest.requireActual<typeof import('util')>('util');
  const mockFn = jest.fn();
  (mockFn as unknown as Record<symbol, unknown>)[util.promisify.custom] =
    jest.fn();
  return { execFile: mockFn };
});

jest.mock('fs/promises', () => ({
  readFile: jest.fn(),
  unlink: jest.fn(),
}));

// util.promisify returns the custom symbol function directly when it exists
const mockExecFileAsync = (execFile as unknown as Record<symbol, unknown>)[
  promisify.custom
] as jest.Mock;
const mockReadFile = readFile as jest.Mock;
const mockUnlink = unlink as jest.Mock;

const FAKE_VIDEO_ID = 'video-uuid-1234';
const FAKE_SLUG = 'slug1234567';
const FAKE_STORAGE_KEY = `videos/${FAKE_SLUG}`;
const FAKE_INTERNAL_URL =
  'http://minio:9000/streamtube-videos/videos/slug1234567?X-Amz-Signature=sig';
const FFPROBE_OUTPUT = JSON.stringify({
  format: { duration: '120.5', size: '10000000', bit_rate: '800000' },
  streams: [{ codec_type: 'video', codec_name: 'h264' }],
});

const fakeVideo = {
  id: FAKE_VIDEO_ID,
  slug: FAKE_SLUG,
  storage_key: FAKE_STORAGE_KEY,
  title: 'Test Video',
  status: VideoStatus.QUEUED,
};

function makeJob(
  data: VideoProcessingPayload = { videoId: FAKE_VIDEO_ID },
): Job<VideoProcessingPayload> {
  return {
    id: 'job-1',
    data,
    name: 'process-video',
  } as Job<VideoProcessingPayload>;
}

describe('VideoProcessingConsumer', () => {
  let consumer: VideoProcessingConsumer;
  let mockVideoRepo: { update: jest.Mock; findOne: jest.Mock; save: jest.Mock };
  let mockStorageService: {
    generateInternalPresignedUrl: jest.Mock;
    putObject: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();

    mockVideoRepo = {
      update: jest.fn().mockResolvedValue(undefined),
      findOne: jest.fn().mockResolvedValue({ ...fakeVideo }),
      save: jest.fn().mockResolvedValue(undefined),
    };

    mockStorageService = {
      generateInternalPresignedUrl: jest
        .fn()
        .mockResolvedValue(FAKE_INTERNAL_URL),
      putObject: jest.fn().mockResolvedValue(undefined),
    };

    mockReadFile.mockResolvedValue(Buffer.from('fake-jpeg-bytes'));
    mockUnlink.mockResolvedValue(undefined);

    mockExecFileAsync.mockImplementation((cmd: string) => {
      if (cmd === 'ffprobe')
        return Promise.resolve({ stdout: FFPROBE_OUTPUT, stderr: '' });
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    consumer = new VideoProcessingConsumer(
      mockVideoRepo as any,
      mockStorageService as any,
    );
  });

  describe('process()', () => {
    it('marks video as processing before heavy work', async () => {
      await consumer.process(makeJob());

      const firstUpdate = mockVideoRepo.update.mock.calls[0];
      expect(firstUpdate).toEqual([
        FAKE_VIDEO_ID,
        { status: VideoStatus.PROCESSING },
      ]);
    });

    it('transitions status to READY on success', async () => {
      await consumer.process(makeJob());

      const savedEntity = mockVideoRepo.save.mock.calls[0]?.[0] as Record<
        string,
        unknown
      >;
      expect(savedEntity?.['status']).toBe(VideoStatus.READY);
    });

    it('sets duration_seconds from ffprobe output', async () => {
      await consumer.process(makeJob());

      const savedEntity = mockVideoRepo.save.mock.calls[0]?.[0] as Record<
        string,
        unknown
      >;
      expect(savedEntity?.['duration_seconds']).toBe(120.5);
    });

    it('uploads thumbnail buffer to storage with correct key and content-type', async () => {
      await consumer.process(makeJob());

      expect(mockStorageService.putObject).toHaveBeenCalledWith(
        `thumbnails/${FAKE_SLUG}.jpg`,
        Buffer.from('fake-jpeg-bytes'),
        'image/jpeg',
      );
    });

    it('sets thumbnail_key on video record', async () => {
      await consumer.process(makeJob());

      const savedEntity = mockVideoRepo.save.mock.calls[0]?.[0] as Record<
        string,
        unknown
      >;
      expect(savedEntity?.['thumbnail_key']).toBe(
        `thumbnails/${FAKE_SLUG}.jpg`,
      );
    });

    it('uses internal presigned URL (not public URL) for ffprobe/ffmpeg', async () => {
      await consumer.process(makeJob());

      expect(
        mockStorageService.generateInternalPresignedUrl,
      ).toHaveBeenCalledWith(FAKE_STORAGE_KEY, 3600);
    });

    it('deletes the temp thumbnail file after upload', async () => {
      await consumer.process(makeJob());

      expect(mockUnlink).toHaveBeenCalledWith(
        `/tmp/thumb-${FAKE_VIDEO_ID}.jpg`,
      );
    });

    it('throws when video is not found in DB', async () => {
      mockVideoRepo.findOne.mockResolvedValue(null);

      await expect(consumer.process(makeJob())).rejects.toThrow(
        `Video ${FAKE_VIDEO_ID} not found or missing storage_key`,
      );
    });

    it('throws when ffprobe fails', async () => {
      mockExecFileAsync.mockImplementation((cmd: string) => {
        if (cmd === 'ffprobe')
          return Promise.reject(new Error('ffprobe: not found'));
        return Promise.resolve({ stdout: '', stderr: '' });
      });

      await expect(consumer.process(makeJob())).rejects.toThrow(
        'ffprobe: not found',
      );
    });

    it('stores full ffprobe JSON in metadata field', async () => {
      await consumer.process(makeJob());

      const savedEntity = mockVideoRepo.save.mock.calls[0]?.[0] as Record<
        string,
        unknown
      >;
      const metadata = savedEntity?.['metadata'] as Record<string, unknown>;
      expect(metadata).toHaveProperty('format');
      expect(metadata).toHaveProperty('streams');
    });
  });

  describe('onFailed()', () => {
    it('updates video to ERROR status with the error message', async () => {
      const error = new Error('FFmpeg exit code 1');

      await consumer.onFailed(makeJob(), error);

      expect(mockVideoRepo.update).toHaveBeenCalledWith(FAKE_VIDEO_ID, {
        status: VideoStatus.ERROR,
        error_message: 'FFmpeg exit code 1',
      });
    });

    it('does nothing when job is undefined (pre-job failures)', async () => {
      await consumer.onFailed(undefined as any, new Error('Queue error'));

      expect(mockVideoRepo.update).not.toHaveBeenCalled();
    });
  });
});
