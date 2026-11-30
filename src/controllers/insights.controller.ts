import { Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { InsightsService } from '../services/insights.service';
import { THUMB_WIDTHS, validateInsightsQuery } from '../security/request-validation';
import { Public } from '../auth/public.decorator';

/**
 * How the meme posts are doing on Instagram.
 *   GET  /api/insights/overview?tz=Asia/Kolkata&days=90   totals, best meme types / reaction folders / hours, top posts
 *   GET  /api/insights/best-times?tz=&count=3              suggested posting moments for the planner
 *   POST /api/insights/refresh  { force? }                 fetch fresh numbers now (at most 40 posts per call)
 *   GET  /api/insights/picture/:mediaId?w=240              the post's picture (the meme's own, else Instagram's copy)
 */
@Controller('api/insights')
export class InsightsController {
  constructor(private readonly insights: InsightsService) {}

  @Get('overview')
  overview(@Query() query: unknown) {
    const q = validateInsightsQuery(query);
    return this.insights.overview(q.tz, q.days);
  }

  @Get('best-times')
  bestTimes(@Query() query: unknown) {
    const q = validateInsightsQuery(query);
    return this.insights.bestTimes(q.tz, q.count);
  }

  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() body: any) {
    return this.insights.refresh({ force: body?.force === true });
  }

  /**
   * Public like the meme thumbnails (an <img> on the phone carries no sign-in): it only answers for posts already in
   * Insights, which are public on Instagram anyway, and Instagram's copy is fetched at most once per post.
   */
  @Public()
  @Get('picture/:mediaId')
  async picture(@Param('mediaId') mediaId: string, @Query('w') w: string | undefined, @Res() res: Response) {
    if (!/^\d{5,30}$/.test(mediaId)) throw new NotFoundException('That post is not in Insights.');
    const width = (THUMB_WIDTHS as readonly number[]).includes(Number(w)) ? Number(w) : 240;
    const file = await this.insights.picture(mediaId, width);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', 'inline');
    res.sendFile(file);
  }
}
