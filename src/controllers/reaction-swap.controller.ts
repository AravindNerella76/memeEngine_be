import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { MemeEngineService } from '../services/meme-engine.service';
import { MemeIdPipe, validateReactionChange, validateReactionPreviews } from '../security/request-validation';

/**
 * "Try other reactions": the same meme with another picture from the reaction library.
 *   POST /api/memes/:id/reaction/previews  { imageIds: [...] }       up to 6 previews side by side (nothing saved)
 *   POST /api/memes/:id/reaction           { imageId, baseVersion? }  keep one: becomes the next version
 */
@Controller('api/memes')
export class ReactionSwapController {
  constructor(private readonly engine: MemeEngineService) {}

  @Post(':id/reaction/previews')
  @HttpCode(200)
  previews(@Param('id', MemeIdPipe) id: string, @Body() body: unknown) {
    return this.engine.previewReactionChanges(id, validateReactionPreviews(body).imageIds);
  }

  @Post(':id/reaction')
  @HttpCode(200)
  apply(@Param('id', MemeIdPipe) id: string, @Body() body: unknown) {
    const v = validateReactionChange(body);
    return this.engine.applyReactionChange(id, v.imageId, v.baseVersion);
  }
}
