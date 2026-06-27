export class VideoInfoDto {
  id: string;
  slug: string;
  title: string;
  status: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  channelId: string;
  createdAt: Date;
}
