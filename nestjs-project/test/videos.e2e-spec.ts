import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import { cleanAllTables } from '../src/test/create-test-data-source';

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(StorageService)
      .useValue({
        generateUploadPresignedUrl: jest
          .fn()
          .mockResolvedValue(
            'http://localhost:9000/upload?X-Amz-Signature=sig',
          ),
        generateStreamPresignedUrl: jest
          .fn()
          .mockResolvedValue(
            'http://localhost:9000/stream?X-Amz-Signature=sig',
          ),
        generateDownloadPresignedUrl: jest
          .fn()
          .mockResolvedValue(
            'http://localhost:9000/download?X-Amz-Signature=sig&response-content-disposition=attachment',
          ),
        objectExists: jest.fn().mockResolvedValue(true),
        generateInternalPresignedUrl: jest
          .fn()
          .mockResolvedValue('http://minio:9000/internal?sig=x'),
        putObject: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function registerAndLogin(
    email = 'video-e2e@test.com',
    password = 'password123',
  ): Promise<string> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (authService as any).mailService;
    let token = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce(async (_e: string, _n: string, t: string) => {
        token = t;
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token });
    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password });
    return loginRes.body.access_token;
  }

  describe('POST /videos', () => {
    it('returns 201 with { id, slug, uploadUrl } for authenticated user', async () => {
      const token = await registerAndLogin();
      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'My Test Video' });

      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body.slug).toHaveLength(11);
      expect(res.body.uploadUrl).toContain('X-Amz-Signature');
    });

    it('returns 401 without JWT', async () => {
      const res = await request(app.getHttpServer())
        .post('/videos')
        .send({ title: 'T' });
      expect(res.status).toBe(401);
    });

    it('returns 400 with empty title', async () => {
      const token = await registerAndLogin('empty-title@test.com');
      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: '' });
      expect(res.status).toBe(400);
    });

    it('returns 400 with missing title', async () => {
      const token = await registerAndLogin('missing-title@test.com');
      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(res.status).toBe(400);
    });
  });

  describe('POST /videos/:id/complete-upload', () => {
    it('returns 204 when owner completes upload (file in storage)', async () => {
      const token = await registerAndLogin('complete@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'To complete' });

      const videoId = initRes.body.id;
      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/complete-upload`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(204);
    });

    it('returns 401 without JWT', async () => {
      const res = await request(app.getHttpServer()).post(
        '/videos/some-id/complete-upload',
      );
      expect(res.status).toBe(401);
    });

    it('returns 404 for unknown video id', async () => {
      const token = await registerAndLogin('notfound@test.com');
      const res = await request(app.getHttpServer())
        .post('/videos/00000000-0000-0000-0000-000000000000/complete-upload')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(404);
    });

    it('returns 403 when different user tries to complete upload', async () => {
      const ownerToken = await registerAndLogin('owner@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ title: 'Protected' });
      const videoId = initRes.body.id;

      const otherToken = await registerAndLogin('notowner@test.com');
      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/complete-upload`)
        .set('Authorization', `Bearer ${otherToken}`);
      expect(res.status).toBe(403);
    });

    it('returns 409 when object not in storage', async () => {
      const storageService = app.get(StorageService);
      (storageService.objectExists as jest.Mock).mockResolvedValueOnce(false);

      const token = await registerAndLogin('nostorage@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Not uploaded' });

      const res = await request(app.getHttpServer())
        .post(`/videos/${initRes.body.id}/complete-upload`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(409);
    });

    it('returns 422 when video already queued', async () => {
      const token = await registerAndLogin('alreadyqueued@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Already queued' });
      const videoId = initRes.body.id;

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/complete-upload`)
        .set('Authorization', `Bearer ${token}`);

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/complete-upload`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(422);
    });
  });

  describe('GET /videos/:slug', () => {
    it('returns 200 with video info for any user (anonymous)', async () => {
      const token = await registerAndLogin('getinfo@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Viewable Video' });

      const slug = initRes.body.slug;
      const res = await request(app.getHttpServer()).get(`/videos/${slug}`);

      expect(res.status).toBe(200);
      expect(res.body.slug).toBe(slug);
      expect(res.body.title).toBe('Viewable Video');
      expect(res.body.status).toBe(VideoStatus.PENDING_UPLOAD);
    });

    it('returns 404 for unknown slug', async () => {
      const res = await request(app.getHttpServer()).get(
        '/videos/unknownslug1',
      );
      expect(res.status).toBe(404);
    });
  });

  describe('GET /videos/:slug/stream', () => {
    it('returns 422 for non-ready video', async () => {
      const token = await registerAndLogin('streamnotready@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Not Ready' });

      const res = await request(app.getHttpServer()).get(
        `/videos/${initRes.body.slug}/stream`,
      );
      expect(res.status).toBe(422);
    });

    it('returns 404 for unknown slug', async () => {
      const res = await request(app.getHttpServer()).get(
        '/videos/unknownslug1/stream',
      );
      expect(res.status).toBe(404);
    });

    it('returns 302 for ready video (no JWT required)', async () => {
      const token = await registerAndLogin('streamready@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Ready Video' });

      await dataSource
        .getRepository(Video)
        .update(
          { id: initRes.body.id },
          { status: VideoStatus.READY, storage_key: 'videos/test-key' },
        );

      const res = await request(app.getHttpServer())
        .get(`/videos/${initRes.body.slug}/stream`)
        .redirects(0);
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('X-Amz-Signature');
    });
  });

  describe('GET /videos/:slug/download', () => {
    it('returns 422 for non-ready video', async () => {
      const token = await registerAndLogin('dlnotready@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'DL Not Ready' });

      const res = await request(app.getHttpServer()).get(
        `/videos/${initRes.body.slug}/download`,
      );
      expect(res.status).toBe(422);
    });

    it('returns 302 for ready video with Content-Disposition in URL', async () => {
      const token = await registerAndLogin('dlready@test.com');
      const initRes = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Download Ready' });

      await dataSource
        .getRepository(Video)
        .update(
          { id: initRes.body.id },
          { status: VideoStatus.READY, storage_key: 'videos/test-key' },
        );

      const res = await request(app.getHttpServer())
        .get(`/videos/${initRes.body.slug}/download`)
        .redirects(0);
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('attachment');
    });

    it('returns 404 for unknown slug', async () => {
      const res = await request(app.getHttpServer()).get(
        '/videos/unknownslug1/download',
      );
      expect(res.status).toBe(404);
    });
  });
});
