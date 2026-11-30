import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { PostSchedulerService } from '../services/post-scheduler.service';
import { isUuid, validateScheduleCreate, validateScheduleQuery, validateScheduleUpdate } from '../security/request-validation';

const postId = (id: string): string => {
  if (!isUuid(id)) throw new BadRequestException('Invalid post id');
  return id;
};

/**
 * Planned Instagram posts (the content calendar).
 *   GET    /api/schedule?from=&to=&status=&memeId=   posts in a time range, with counts per status and warnings
 *   POST   /api/schedule                              { memeId, versionNumber?, caption, scheduledFor, kind?, force? }
 *   GET    /api/schedule/:postId
 *   PUT    /api/schedule/:postId                      { caption?, scheduledFor? }
 *   DELETE /api/schedule/:postId                      cancel (a post on its way cannot be stopped)
 *   POST   /api/schedule/:postId/publish-now          post it now (also "try again" after a failure)
 */
@Controller('api/schedule')
export class ScheduleController {
  constructor(private readonly scheduler: PostSchedulerService) {}

  @Get()
  list(@Query() query: unknown) {
    return this.scheduler.list(validateScheduleQuery(query));
  }

  @Post()
  create(@Body() body: unknown) {
    return this.scheduler.create(validateScheduleCreate(body));
  }

  @Get(':postId')
  get(@Param('postId') id: string) {
    return this.scheduler.get(postId(id));
  }

  @Put(':postId')
  update(@Param('postId') id: string, @Body() body: unknown) {
    return this.scheduler.update(postId(id), validateScheduleUpdate(body));
  }

  @Delete(':postId')
  cancel(@Param('postId') id: string) {
    return this.scheduler.cancel(postId(id));
  }

  @Post(':postId/publish-now')
  @HttpCode(200)
  publishNow(@Param('postId') id: string) {
    return this.scheduler.publishNow(postId(id));
  }
}
