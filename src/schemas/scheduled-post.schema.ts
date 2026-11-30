import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type ScheduledPostDocument = ScheduledPost & Document;

/** What a planned post goes out as: the meme picture (feed post) or its video (Reel). */
export const POST_KINDS = ['image', 'reel'] as const;
export type PostKind = (typeof POST_KINDS)[number];

/**
 *  scheduled   waiting for its time (also after a temporary failure, with the retry time as scheduledFor)
 *  publishing  being sent to Instagram right now
 *  published   on Instagram (permalink recorded)
 *  failed      gave up: the reason is in lastError; the owner can try again or change it
 *  cancelled   the owner cancelled it (or the meme was deleted)
 */
export const POST_STATUSES = ['scheduled', 'publishing', 'published', 'failed', 'cancelled'] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

/** One line of a post's story, newest last (kept short). */
export interface PostEvent {
  at: Date;
  event: string;
  detail?: string;
}

/** A meme version the owner wants on Instagram at a set time. The server posts it then, even with every app closed. */
@Schema({ timestamps: true, collection: 'scheduled_posts' })
export class ScheduledPost {
  @Prop({ required: true, unique: true, index: true })
  postId: string;

  @Prop({ required: true, index: true })
  memeId: string;

  /** Pinned when scheduled: later edits of the meme do not change what goes out. */
  @Prop({ required: true })
  versionNumber: number;

  @Prop({ type: String, enum: POST_KINDS, default: 'image' })
  kind: PostKind;

  @Prop({ required: true })
  caption: string;

  /** When it goes out (or, after a temporary failure, when it is tried again). */
  @Prop({ type: Date, required: true, index: true })
  scheduledFor: Date;

  /** The time the owner chose (scheduledFor moves on a retry, this does not). */
  @Prop({ type: Date, required: true })
  originalFor: Date;

  @Prop({ type: String, enum: POST_STATUSES, default: 'scheduled', index: true })
  status: PostStatus;

  /** Post it even though this version is already on Instagram (the owner said so when scheduling). */
  @Prop({ default: false })
  force: boolean;

  @Prop({ default: 0 })
  attempts: number;

  @Prop({ type: String, default: '' })
  lastError: string;

  /** When the current publishing attempt started (a post stuck in "publishing" is noticed by this). */
  @Prop({ type: Date, default: null })
  claimedAt: Date | null;

  @Prop({ type: Date, default: null })
  publishedAt: Date | null;

  @Prop({ type: String, default: '' })
  permalink: string;

  @Prop({ type: String, default: '' })
  mediaId: string;

  @Prop({ type: [Object], default: [] })
  history: PostEvent[];
}

export const ScheduledPostSchema = SchemaFactory.createForClass(ScheduledPost);
// the scheduler's question every tick: "what is due?"
ScheduledPostSchema.index({ status: 1, scheduledFor: 1 });
