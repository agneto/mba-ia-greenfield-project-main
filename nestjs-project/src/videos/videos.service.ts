import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue, type JobsOptions } from 'bullmq';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  ForbiddenVideoAccessException,
  UploadNotCompletedException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoStatusConflictException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { CreateVideoDto } from './dto/create-video.dto';
import { VideoInfoDto } from './dto/video-info.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { generateSlug } from './slug.util';
import {
  VIDEO_PROCESSING_QUEUE,
  VideoProcessingPayload,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';
const MAX_SLUG_RETRIES = 3;
const PROCESSING_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: true,
  removeOnFail: false,
};

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly channelsService: ChannelsService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoQueue: Queue<VideoProcessingPayload>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: CreateVideoDto,
  ): Promise<{ id: string; slug: string; uploadUrl: string }> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new Error('Channel not found for user');
    }

    let slug = generateSlug();
    let video: Video | undefined;

    for (let attempt = 0; attempt < MAX_SLUG_RETRIES; attempt++) {
      try {
        video = await this.videoRepository.save(
          this.videoRepository.create({
            channel_id: channel.id,
            title: dto.title,
            slug,
            storage_key: `videos/${slug}`,
            status: VideoStatus.PENDING_UPLOAD,
          }),
        );
        break;
      } catch (err) {
        if (
          err instanceof QueryFailedError &&
          (err as unknown as Record<string, unknown>)['code'] ===
            PG_UNIQUE_VIOLATION
        ) {
          slug = generateSlug();
        } else {
          throw err;
        }
      }
    }

    if (!video) {
      throw new Error('Failed to generate a unique slug after retries');
    }

    const uploadUrl = await this.storageService.generateUploadPresignedUrl(
      video.storage_key!,
    );

    return { id: video.id, slug: video.slug, uploadUrl };
  }

  async completeUpload(videoId: string, userId: string): Promise<void> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel || video.channel_id !== channel.id) {
      throw new ForbiddenVideoAccessException();
    }

    if (video.status !== VideoStatus.PENDING_UPLOAD) {
      throw new VideoStatusConflictException();
    }

    const exists = await this.storageService.objectExists(video.storage_key!);
    if (!exists) {
      throw new UploadNotCompletedException();
    }

    await this.videoRepository.update(videoId, { status: VideoStatus.QUEUED });

    await this.videoQueue.add(
      'process-video',
      { videoId },
      PROCESSING_JOB_OPTIONS,
    );
  }

  async findBySlug(slug: string): Promise<Video> {
    const video = await this.videoRepository.findOne({ where: { slug } });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  async getInfo(slug: string): Promise<VideoInfoDto> {
    const video = await this.findBySlug(slug);

    let thumbnailUrl: string | null = null;
    if (video.thumbnail_key) {
      thumbnailUrl = await this.storageService.generateStreamPresignedUrl(
        video.thumbnail_key,
      );
    }

    return {
      id: video.id,
      slug: video.slug,
      title: video.title,
      status: video.status,
      thumbnailUrl,
      durationSeconds: video.duration_seconds,
      channelId: video.channel_id,
      createdAt: video.created_at,
    };
  }

  async getStream(slug: string): Promise<string> {
    const video = await this.findBySlug(slug);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return this.storageService.generateStreamPresignedUrl(video.storage_key!);
  }

  async getDownload(slug: string): Promise<string> {
    const video = await this.findBySlug(slug);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return this.storageService.generateDownloadPresignedUrl(
      video.storage_key!,
      `${video.title}.mp4`,
    );
  }
}
