import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { execFile } from 'child_process';
import { readFile, unlink } from 'fs/promises';
import { promisify } from 'util';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import {
  VIDEO_PROCESSING_QUEUE,
  VideoProcessingPayload,
} from '../videos/videos.constants';

const execFileAsync = promisify(execFile);

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessingConsumer extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingConsumer.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessingPayload>): Promise<void> {
    const { videoId } = job.data;
    this.logger.log(`Processing video ${videoId}`);

    await this.videoRepository.update(videoId, {
      status: VideoStatus.PROCESSING,
    });

    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video || !video.storage_key) {
      throw new Error(`Video ${videoId} not found or missing storage_key`);
    }

    const videoUrl = await this.storageService.generateInternalPresignedUrl(
      video.storage_key,
      3600,
    );

    const { stdout: ffprobeOut } = await execFileAsync('ffprobe', [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      videoUrl,
    ]);

    const probeData = JSON.parse(ffprobeOut) as Record<string, unknown>;
    const format = probeData['format'] as Record<string, unknown> | undefined;
    const rawDuration = format
      ? (format['duration'] as string | undefined)
      : undefined;
    const durationSeconds =
      rawDuration !== undefined ? parseFloat(rawDuration) : null;

    const thumbPath = `/tmp/thumb-${videoId}.jpg`;
    await execFileAsync('ffmpeg', [
      '-i',
      videoUrl,
      '-vf',
      'thumbnail,scale=1280:-1',
      '-frames:v',
      '1',
      '-y',
      thumbPath,
    ]);

    const thumbnailBuffer = await readFile(thumbPath);
    await unlink(thumbPath).catch(() => undefined);

    const thumbnailKey = `thumbnails/${video.slug}.jpg`;
    await this.storageService.putObject(
      thumbnailKey,
      thumbnailBuffer,
      'image/jpeg',
    );

    video.status = VideoStatus.READY;
    video.duration_seconds =
      durationSeconds !== null && !isNaN(durationSeconds)
        ? durationSeconds
        : null;
    video.thumbnail_key = thumbnailKey;
    video.metadata = probeData;
    await this.videoRepository.save(video);

    this.logger.log(`Video ${videoId} ready`);
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<VideoProcessingPayload> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const { videoId } = job.data;
    this.logger.error(
      `Video ${videoId} processing failed: ${error.message}`,
      error.stack,
    );
    await this.videoRepository.update(videoId, {
      status: VideoStatus.ERROR,
      error_message: error.message,
    });
  }
}
