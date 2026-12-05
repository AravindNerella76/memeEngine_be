import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type WhatsAppMemberDocument = WhatsAppMember & Document;

/** What the owner set for one allowed number (Settings > WhatsApp > People). See config/whatsapp-members.ts. */
@Schema({ timestamps: true, collection: 'whatsapp_members' })
export class WhatsAppMember {
  @Prop({ required: true, unique: true })
  phone: string;

  @Prop({ type: String, default: '' })
  name: string;

  @Prop({ type: String, enum: ['owner', 'friend'], default: 'friend' })
  role: 'owner' | 'friend';

  @Prop({ type: Boolean, default: false })
  paused: boolean;

  @Prop({ type: Number, default: null })
  dailyLimit: number | null;

  @Prop({ type: Boolean, default: false })
  canPost: boolean;
}

export const WhatsAppMemberSchema = SchemaFactory.createForClass(WhatsAppMember);

export type WhatsAppActivityDocument = WhatsAppActivity & Document;
export type ActivityKind = 'made' | 'published' | 'scheduled';

/** Who did what through the bot. Kept for 90 days. */
@Schema({ collection: 'whatsapp_activity' })
export class WhatsAppActivity {
  @Prop({ required: true })
  phone: string;

  @Prop({ required: true, enum: ['made', 'published', 'scheduled'] })
  kind: ActivityKind;

  @Prop({ type: String, default: null })
  memeId: string | null;

  @Prop({ type: String, default: '' })
  summary: string;

  /** YYYY-MM-DD in the bot's time zone, for the daily limit. */
  @Prop({ required: true })
  day: string;

  @Prop({ type: Date, default: () => new Date(), expires: 90 * 24 * 3600 })
  at: Date;
}

export const WhatsAppActivitySchema = SchemaFactory.createForClass(WhatsAppActivity);
WhatsAppActivitySchema.index({ phone: 1, day: 1, kind: 1 });
