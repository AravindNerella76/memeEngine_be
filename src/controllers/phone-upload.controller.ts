import { BadRequestException, CanActivate, Controller, Delete, ExecutionContext, Get, HttpCode, Injectable, NotFoundException, Param, Post, Req, Res, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import * as fs from 'fs';
import { Public } from '../auth/public.decorator';
import { PhoneUploadService } from '../services/phone-upload.service';
import { discardUploads, flattenUploads, MulterUploadedFile, uploadOptions, verifyAndNormalizeUploads } from './meme.controller';

type PhoneRequest = Request & { phoneBox?: string };

/** Runs before the upload is read, so a request without a live token never writes a file to disk. */
@Injectable()
export class PhoneTokenGuard implements CanActivate {
  constructor(private readonly boxes: PhoneUploadService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<PhoneRequest>();
    const box = this.boxes.findByToken(req.headers['x-upload-token']);
    if (!box) throw new NotFoundException('This phone link has ended. Make a new QR code on the computer.');
    req.phoneBox = box;
    return true;
  }
}

/**
 *   POST   /api/phone-upload/sessions                      (signed in) open a drop box
 *   GET    /api/phone-upload/sessions/:id                  (signed in) what has arrived
 *   GET    /api/phone-upload/sessions/:id/files/:fileId    (signed in) one picture
 *   DELETE /api/phone-upload/sessions/:id                  (signed in) close it
 *   POST   /api/phone-upload/send                          (phone, X-Upload-Token) add one picture
 */
@Controller('api/phone-upload')
export class PhoneUploadController {
  constructor(private readonly boxes: PhoneUploadService) {}

  @Post('sessions')
  @HttpCode(200)
  create(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return this.boxes.create();
  }

  @Get('sessions/:id')
  list(@Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { files: this.boxes.list(id) };
  }

  @Get('sessions/:id/files/:fileId')
  file(@Param('id') id: string, @Param('fileId') fileId: string, @Res() res: Response) {
    const f = this.boxes.file(id, fileId);
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.send(f.buf);
  }

  @Delete('sessions/:id')
  @HttpCode(200)
  close(@Param('id') id: string) {
    this.boxes.close(id);
    return { success: true };
  }

  @Public()
  @Post('send')
  @HttpCode(200)
  @UseGuards(PhoneTokenGuard)
  @UseInterceptors(FileFieldsInterceptor([{ name: 'image', maxCount: 1 }], uploadOptions))
  async send(@Req() req: PhoneRequest, @UploadedFiles() files: { image?: MulterUploadedFile[] }) {
    const uploaded = flattenUploads(files);
    try {
      if (!files?.image?.length) throw new BadRequestException('Choose a picture to send.');
      // same content check as every other upload; iPhone photos come out as JPEG
      await verifyAndNormalizeUploads(uploaded);
      const f = files.image[0];
      const name = f.originalname.replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '').replace(/\.[^.]*$/, '').slice(-60) || 'photo';
      const ext = f.mimetype === 'image/png' ? '.png' : f.mimetype === 'image/webp' ? '.webp' : '.jpg';
      return this.boxes.add(req.phoneBox!, { name: `${name}${ext}`, mime: f.mimetype, buf: await fs.promises.readFile(f.path) });
    } finally {
      discardUploads(uploaded);
    }
  }
}
