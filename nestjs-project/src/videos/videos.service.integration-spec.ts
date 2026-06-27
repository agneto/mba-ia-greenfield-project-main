import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { DataSource } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { ChannelsModule } from '../channels/channels.module';
import { User } from '../users/entities/user.entity';
import { StorageService } from '../storage/storage.service';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { Video, VideoStatus } from './entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from './videos.constants';
import { VideosService } from './videos.service';
import {
  ForbiddenVideoAccessException,
  VideoStatusConflictException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import appConfig from '../config/app.config';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

async function buildTestModule(): Promise<TestingModule> {
  const ds = createTestDataSource(ALL_ENTITIES);
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        load: [appConfig, storageConfig],
        validationOptions: { allowUnknown: true, abortEarly: false },
      }),
      TypeOrmModule.forRoot(ds.options),
      TypeOrmModule.forFeature([Video]),
      ChannelsModule,
    ],
    providers: [
      VideosService,
      {
        provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
        useValue: { add: jest.fn().mockResolvedValue({}) },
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
    ],
  }).compile();
}

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
  let dataSource: DataSource;
  let testUserId: string;
  let testChannelId: string;

  beforeAll(async () => {
    module = await buildTestModule();
    service = module.get(VideosService);
    dataSource = module.get(DataSource);

    const userRepo = dataSource.getRepository(User);
    const channelRepo = dataSource.getRepository(Channel);

    const user = await userRepo.save(
      userRepo.create({ email: 'vidservice@test.com', password: 'hashed' }),
    );
    testUserId = user.id;
    const channel = await channelRepo.save(
      channelRepo.create({
        name: 'vidtest',
        nickname: 'vidtest',
        user_id: user.id,
      }),
    );
    testChannelId = channel.id;
  });

  afterAll(async () => {
    await cleanAllTables(dataSource);
    await module.close();
  });

  afterEach(async () => {
    await dataSource.query('DELETE FROM "videos"');
  });

  describe('initiateUpload', () => {
    it('persists video in DB with correct channel_id and status', async () => {
      const result = await service.initiateUpload(testUserId, {
        title: 'Integration Video',
      });

      const video = await dataSource
        .getRepository(Video)
        .findOne({ where: { id: result.id } });
      expect(video).toBeDefined();
      expect(video!.channel_id).toBe(testChannelId);
      expect(video!.status).toBe(VideoStatus.PENDING_UPLOAD);
      expect(video!.slug).toHaveLength(11);
    });

    it('returns a presigned uploadUrl', async () => {
      const result = await service.initiateUpload(testUserId, { title: 'T' });
      expect(result.uploadUrl).toBeTruthy();
    });
  });

  describe('completeUpload', () => {
    it('transitions status to queued in DB', async () => {
      const { id } = await service.initiateUpload(testUserId, {
        title: 'Video to complete',
      });

      await service.completeUpload(id, testUserId);

      const video = await dataSource
        .getRepository(Video)
        .findOne({ where: { id } });
      expect(video!.status).toBe(VideoStatus.QUEUED);
    });

    it('throws ForbiddenVideoAccessException for a different user', async () => {
      const { id } = await service.initiateUpload(testUserId, {
        title: 'Private',
      });

      const otherUser = await dataSource
        .getRepository(User)
        .save(
          dataSource
            .getRepository(User)
            .create({ email: 'other2@test.com', password: 'hashed' }),
        );
      await dataSource.getRepository(Channel).save(
        dataSource.getRepository(Channel).create({
          name: 'other',
          nickname: 'other2int',
          user_id: otherUser.id,
        }),
      );

      await expect(service.completeUpload(id, otherUser.id)).rejects.toThrow(
        ForbiddenVideoAccessException,
      );
    });

    it('throws VideoStatusConflictException when video is already queued', async () => {
      const { id } = await service.initiateUpload(testUserId, {
        title: 'Double complete',
      });
      await service.completeUpload(id, testUserId);

      await expect(service.completeUpload(id, testUserId)).rejects.toThrow(
        VideoStatusConflictException,
      );
    });
  });
});
