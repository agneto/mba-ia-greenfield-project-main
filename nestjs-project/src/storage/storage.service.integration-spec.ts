import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { StorageService } from './storage.service';

async function buildModule(): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        load: [storageConfig],
        validationOptions: { allowUnknown: true, abortEarly: false },
      }),
    ],
    providers: [StorageService],
  }).compile();
}

describe('StorageService (integration)', () => {
  let service: StorageService;
  let module: TestingModule;

  beforeAll(async () => {
    module = await buildModule();
    service = module.get(StorageService);
  });

  afterAll(async () => {
    await module.close();
  });

  it('objectExists returns false for a non-existent key', async () => {
    const exists = await service.objectExists(
      'test/definitely-does-not-exist-xyz',
    );
    expect(exists).toBe(false);
  });

  it('putObject uploads a buffer and objectExists returns true', async () => {
    const key = `test/integration-${Date.now()}`;
    await service.putObject(
      key,
      Buffer.from('hello from integration test'),
      'text/plain',
    );
    const exists = await service.objectExists(key);
    expect(exists).toBe(true);
  });

  it('generateStreamPresignedUrl returns a URL with the public host', async () => {
    const key = `test/stream-${Date.now()}`;
    await service.putObject(key, Buffer.from('stream test'), 'text/plain');
    const url = await service.generateStreamPresignedUrl(key);
    expect(url).toContain('localhost:9000');
    expect(url).toContain('X-Amz-Signature');
  });

  it('generateUploadPresignedUrl returns a URL with the public host', async () => {
    const url = await service.generateUploadPresignedUrl(
      'test/upload-presigned',
    );
    expect(url).toContain('localhost:9000');
    expect(url).toContain('X-Amz-Signature');
  });
});
