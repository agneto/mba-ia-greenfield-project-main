import { registerAs } from '@nestjs/config';

export default registerAs('storage', () => ({
  endpoint: process.env.STORAGE_ENDPOINT || 'http://minio:9000',
  publicUrl: process.env.STORAGE_PUBLIC_URL || 'http://localhost:9000',
  bucket: process.env.STORAGE_BUCKET || 'streamtube-videos',
  accessKey: process.env.STORAGE_ACCESS_KEY!,
  secretKey: process.env.STORAGE_SECRET_KEY!,
  usePathStyle: process.env.STORAGE_USE_PATH_STYLE !== 'false',
}));
