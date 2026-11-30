import { Body, Controller, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { VideoService } from '../services/video.service';
import { InstagramPublisherService } from '../services/instagram-publisher.service';
import { MemeIdPipe, validateCaption, validateVideoRequest, Errors } from '../security/request-validation';

/**
 * Videos of memes (Reels, WhatsApp Status).
 *   GET  /api/memes/:id/video?version=        the video made for a version (404 when there is none yet)
 *   POST /api/memes/:id/video                  { version?, style?: reveal|zoom, seconds? }  make (or remake) it
 *   POST /api/memes/:id/video/publish          { version?, caption, force? }  post it as a Reel now
 *   GET  /api/video/status                     can this server make videos (ffmpeg)?  ?recheck=1 looks again
 */
@Controller()
export class VideoController {
  constructor(
    private readonly videos: VideoService,
    private readonly publisher: InstagramPublisherService
  ) {}

  @Get('api/video/status')
  status(@Query('recheck') recheck?: string) {
    if (recheck === '1') this.videos.recheck();
    return this.videos.describe();
  }

  @Get('api/memes/:id/video')
  async get(@Param('id', MemeIdPipe) id: string, @Query('version') version?: string) {
    const v = version && /^\d{1,6}$/.test(version) ? Number(version) : undefined;
    const rec = await this.videos.existing(id, v);
    if (!rec) throw new NotFoundException({ statusCode: 404, code: 'no_video', message: 'No video has been made for this version yet.' });
    return { url: rec.url, style: rec.style, seconds: rec.seconds, bytes: rec.bytes, width: rec.width, height: rec.height, createdAt: rec.createdAt };
  }

  @Post('api/memes/:id/video')
  async make(@Param('id', MemeIdPipe) id: string, @Body() body: unknown) {
    const rec = await this.videos.make(id, validateVideoRequest(body));
    return { url: rec.url, style: rec.style, seconds: rec.seconds, bytes: rec.bytes, width: rec.width, height: rec.height, createdAt: rec.createdAt };
  }

  @Post('api/memes/:id/video/publish')
  async publish(@Param('id', MemeIdPipe) id: string, @Body() body: any) {
    const e = new Errors();
    const caption = validateCaption(body?.caption, e);
    e.throwIfAny();
    const v = validateVideoRequest({ version: body?.version });
    const rec = await this.videos.existing(id, v.version);
    if (!rec) throw new NotFoundException({ statusCode: 404, code: 'no_video', message: 'Make the video for this version first.' });
    const version = Number(/_v(\d+)_reel\.mp4$/.exec(rec.url)?.[1]);
    return this.publisher.publishReel(id, version, caption as string, rec.url, body?.force === true);
  }
}
