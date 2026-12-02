import { BadRequestException, Controller, Delete, Get, HttpCode, NotFoundException, Post, Res, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { BrandLogoService, LogoInfo } from '../services/brand-logo.service';

const MAX_BYTES = 10 * 1024 * 1024;

/**
 * The page logo stamped on memes (Settings > Logo).
 *   GET    /api/brand/logo        the logo in use (PNG)
 *   GET    /api/brand/logo/info   where it comes from and its size
 *   POST   /api/brand/logo        upload a new one (multipart "image")
 *   DELETE /api/brand/logo        back to the built-in logo
 */
@Controller('api/brand/logo')
export class BrandLogoController {
  constructor(private readonly logos: BrandLogoService) {}

  @Get()
  async get(@Res() res: Response) {
    const bytes = await this.logos.bytes();
    if (!bytes) throw new NotFoundException('There is no logo.');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.end(bytes);
  }

  @Get('info')
  info(): Promise<LogoInfo> {
    return this.logos.info();
  }

  @Post()
  @HttpCode(200)
  @UseInterceptors(FileFieldsInterceptor([{ name: 'image', maxCount: 1 }], { storage: memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 0, parts: 1 } }))
  upload(@UploadedFiles() files: { image?: { buffer: Buffer }[] }): Promise<LogoInfo> {
    const file = files?.image?.[0];
    if (!file?.buffer?.length) throw new BadRequestException('Choose a logo picture (field "image").');
    return this.logos.save(file.buffer);
  }

  @Delete()
  reset(): Promise<LogoInfo> {
    return this.logos.reset();
  }
}
