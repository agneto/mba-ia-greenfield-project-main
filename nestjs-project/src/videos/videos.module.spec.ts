import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { createTestDataSource } from '../test/create-test-data-source';
import { Video } from './entities/video.entity';
import { VideosModule } from './videos.module';

describe('VideosModule', () => {
  it('compiles with TypeOrmModule.forFeature', async () => {
    const module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot(
          createTestDataSource([User, Channel, Video]).options,
        ),
        StorageModule,
        VideosModule,
      ],
    })
      .overrideProvider(StorageService)
      .useValue({})
      .compile();

    expect(module).toBeDefined();
    await module.close();
  }, 30000);
});
