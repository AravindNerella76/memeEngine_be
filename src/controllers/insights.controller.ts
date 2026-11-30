import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { InsightsService } from '../services/insights.service';
import { validateInsightsQuery } from '../security/request-validation';

/**
 * How the meme posts are doing on Instagram.
 *   GET  /api/insights/overview?tz=Asia/Kolkata&days=90   totals, best meme types / reaction folders / hours, top posts
 *   GET  /api/insights/best-times?tz=&count=3              suggested posting moments for the planner
 *   POST /api/insights/refresh  { force? }                 fetch fresh numbers now (at most 40 posts per call)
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
}
