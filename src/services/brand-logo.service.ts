import { BadRequestException, Injectable, Logger, OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as fs from 'fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { BrandLogo, BrandLogoDocument } from '../schemas/brand-logo.schema';
import { CanvasRendererService } from './canvas-renderer.service';
import { ImageValidationError, verifyImageBuffer } from '../security/image-verify';
import { toNodeBuffer } from './stored-bytes';

const KEY = 'logo';
/** Longest side kept: a logo is drawn at most 60% of a 1080 px meme wide, so more is only weight. */
const MAX_SIDE = 1600;
const MIN_SIDE = 48;

export interface LogoInfo {
  /** 'uploaded': from Settings; 'built-in': be/brand/watermark.png; 'none': neither. */
  source: 'uploaded' | 'built-in' | 'none';
  width: number | null;
  height: number | null;
  updatedAt: string | null;
}

/**
 * The page logo stamped on memes: upload a new one in Settings, or go back to the built-in file. The renderer is told
 * at start-up and on every change, so the next meme drawn uses it. Memes already made keep their pictures; a meme drawn
 * again later (an edit, a new version) gets the logo of that moment.
 */
@Injectable()
export class BrandLogoService implements OnModuleInit {
  private readonly logger = new Logger(BrandLogoService.name);

  constructor(@Optional() @InjectModel(BrandLogo.name) private readonly model?: Model<BrandLogoDocument>) {}

  async onModuleInit() {
    try {
      const doc = await this.model?.findOne({ key: KEY }).select('+data').exec();
      const data = toNodeBuffer(doc?.data);
      if (data) CanvasRendererService.useUploadedWatermark(data);
    } catch (err: any) {
      this.logger.warn(`The uploaded logo could not be loaded (the built-in one is used): ${err?.message || err}`);
    }
  }

  async info(): Promise<LogoInfo> {
    const doc = await this.model?.findOne({ key: KEY }).select('width height updatedAt').lean().exec();
    if (doc) return { source: 'uploaded', width: doc.width, height: doc.height, updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null };
    const builtIn = await this.builtInSize();
    return builtIn ? { source: 'built-in', ...builtIn, updatedAt: null } : { source: 'none', width: null, height: null, updatedAt: null };
  }

  /** The logo in use, as PNG bytes (for the Settings preview), or null when there is none. */
  async bytes(): Promise<Buffer | null> {
    const doc = await this.model?.findOne({ key: KEY }).select('+data').exec();
    const data = toNodeBuffer(doc?.data);
    if (data) return data;
    const p = CanvasRendererService.watermarkPath;
    return fs.existsSync(p) ? fs.readFileSync(p) : null;
  }

  /** A new logo: checked, made a PNG no larger than needed (transparency kept), saved, and used from the next meme. */
  async save(upload: Buffer): Promise<LogoInfo> {
    if (!this.model) throw new ServiceUnavailableException('No database is connected, so a logo cannot be saved.');
    try {
      await verifyImageBuffer(upload);
    } catch (err) {
      if (err instanceof ImageValidationError) throw new BadRequestException(`${err.message}. Use a PNG (best, with a transparent background), JPEG or WebP.`);
      throw err;
    }
    const img = await loadImage(upload);
    if (Math.min(img.width, img.height) < MIN_SIDE) throw new BadRequestException(`The logo is too small (${img.width}x${img.height}); use one at least ${MIN_SIDE} px on each side.`);
    const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const png = canvas.toBuffer('image/png');
    await this.model.updateOne({ key: KEY }, { $set: { key: KEY, data: png, width: w, height: h, bytes: png.length } }, { upsert: true }).exec();
    CanvasRendererService.useUploadedWatermark(png);
    this.logger.log(`New logo saved (${w}x${h}, ${png.length} bytes).`);
    return this.info();
  }

  /** Back to the built-in logo. */
  async reset(): Promise<LogoInfo> {
    await this.model?.deleteOne({ key: KEY }).exec();
    CanvasRendererService.useUploadedWatermark(null);
    return this.info();
  }

  private async builtInSize(): Promise<{ width: number; height: number } | null> {
    const p = CanvasRendererService.watermarkPath;
    if (!fs.existsSync(p)) return null;
    try {
      const img = await loadImage(p);
      return { width: img.width, height: img.height };
    } catch {
      return null;
    }
  }
}
