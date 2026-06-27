import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { User } from '../../users/entities/user.entity';
import { createTestDataSource } from '../../test/create-test-data-source';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepo: Repository<Video>;
  let channelRepo: Repository<Channel>;
  let userRepo: Repository<User>;
  let testChannel: Channel;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    videoRepo = dataSource.getRepository(Video);
    channelRepo = dataSource.getRepository(Channel);
    userRepo = dataSource.getRepository(User);

    await dataSource.query('DELETE FROM "refresh_tokens"');
    await dataSource.query('DELETE FROM "verification_tokens"');
    await dataSource.query('DELETE FROM "videos"');
    await dataSource.query('DELETE FROM "channels"');
    await dataSource.query('DELETE FROM "users"');

    const user = userRepo.create({
      email: 'video-test@example.com',
      password: 'hashed',
    });
    await userRepo.save(user);
    testChannel = channelRepo.create({
      name: 'videotest',
      nickname: 'videotest',
      user_id: user.id,
    });
    await channelRepo.save(testChannel);
  });

  afterAll(async () => {
    await dataSource.query('DELETE FROM "refresh_tokens"');
    await dataSource.query('DELETE FROM "verification_tokens"');
    await dataSource.query('DELETE FROM "videos"');
    await dataSource.query('DELETE FROM "channels"');
    await dataSource.query('DELETE FROM "users"');
    await dataSource.destroy();
  });

  afterEach(async () => {
    await dataSource.query('DELETE FROM "videos"');
  });

  it('creates a video with default pending_upload status', async () => {
    const video = videoRepo.create({
      channel_id: testChannel.id,
      title: 'Test Video',
      slug: 'testslug123',
      storage_key: 'videos/testslug123',
    });
    const saved = await videoRepo.save(video);

    expect(saved.status).toBe(VideoStatus.PENDING_UPLOAD);
    expect(saved.id).toBeDefined();
    expect(saved.created_at).toBeInstanceOf(Date);
  });

  it('enforces unique slug constraint', async () => {
    await videoRepo.save(
      videoRepo.create({
        channel_id: testChannel.id,
        title: 'A',
        slug: 'dupslug1234',
      }),
    );
    await expect(
      videoRepo.save(
        videoRepo.create({
          channel_id: testChannel.id,
          title: 'B',
          slug: 'dupslug1234',
        }),
      ),
    ).rejects.toThrow();
  });

  it('nullable fields are null by default', async () => {
    const video = await videoRepo.save(
      videoRepo.create({
        channel_id: testChannel.id,
        title: 'T',
        slug: 'nulltest123',
      }),
    );
    expect(video.storage_key).toBeNull();
    expect(video.thumbnail_key).toBeNull();
    expect(video.duration_seconds).toBeNull();
    expect(video.metadata).toBeNull();
    expect(video.error_message).toBeNull();
  });

  it('accepts all valid status enum values', async () => {
    for (const status of Object.values(VideoStatus)) {
      const slug = `slug${status.replace(/_/g, '')}`.slice(0, 11);
      const video = await videoRepo.save(
        videoRepo.create({
          channel_id: testChannel.id,
          title: 'T',
          slug,
          status,
        }),
      );
      expect(video.status).toBe(status);
    }
  });

  it('enforces FK to channels', async () => {
    const video = videoRepo.create({
      channel_id: '00000000-0000-0000-0000-000000000000',
      title: 'Orphan',
      slug: 'orphanslug1',
    });
    await expect(videoRepo.save(video)).rejects.toThrow();
  });
});
