import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BrandLogoDocument = BrandLogo & Document;

/**
 * The page logo uploaded in Settings (one record, key "logo"). Kept in the database, not on disk, so it survives
 * redeploys on hosts whose disk is wiped (Render). Without a record the built-in be/brand/watermark.png is used.
 */
@Schema({ timestamps: true, collection: 'brand_assets' })
export class BrandLogo {
  @Prop({ required: true, unique: true })
  key: string;

  /** Always PNG (the logo's transparency is kept). */
  @Prop({ type: Buffer, required: true, select: false })
  data: Buffer;

  @Prop({ required: true })
  width: number;

  @Prop({ required: true })
  height: number;

  @Prop({ required: true })
  bytes: number;

  updatedAt?: Date;
}

export const BrandLogoSchema = SchemaFactory.createForClass(BrandLogo);
