import { BadRequestException, Body, Controller, HttpCode, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { InstagramLinkService } from '../services/instagram-link.service';

/** The pasted link from a JSON body: one string, nothing else (it is parsed strictly before anything is fetched). */
export function linkOf(body: unknown): string {
  const v = body && typeof body === 'object' ? (body as Record<string, unknown>).url : undefined;
  if (typeof v !== 'string' || !v.trim()) throw new BadRequestException('Paste the link of an Instagram post ("url").');
  if (v.length > 2000) throw new BadRequestException('That link is too long.');
  return v.trim();
}

/**
 * "Use this Instagram post" for every place that takes a picture.
 *   POST /api/links/instagram/picture  { url }  ->  the post's picture (image bytes), like a file you picked yourself.
 *     X-Picture-Source  your account | business discovery | public preview
 *     X-Picture-Quality full | preview (a smaller, possibly cropped preview: a screenshot is better then)
 *     X-Picture-Note    something to tell the person (URI-encoded), e.g. "a video's cover is used"
 * The studio's forms turn the answer into a File and carry on exactly as with an upload.
 */
@Controller('api/links')
export class LinkController {
  constructor(private readonly links: InstagramLinkService) {}

  @Post('instagram/picture')
  @HttpCode(200)
  async instagramPicture(@Body() body: unknown, @Res() res: Response) {
    const pic = await this.links.fetchPicture(linkOf(body));
    res.setHeader('Content-Type', pic.mime);
    res.setHeader('Content-Disposition', `inline; filename="instagram_${pic.shortcode}.${pic.ext}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Picture-Source', pic.source);
    res.setHeader('X-Picture-Quality', pic.quality);
    if (pic.username) res.setHeader('X-Picture-Account', pic.username);
    if (pic.note) res.setHeader('X-Picture-Note', encodeURIComponent(pic.note));
    // a studio served from another address (VITE_API_BASE) may read these too
    res.setHeader('Access-Control-Expose-Headers', 'X-Picture-Source, X-Picture-Quality, X-Picture-Account, X-Picture-Note, Content-Disposition');
    res.send(pic.buffer);
  }
}
