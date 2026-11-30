import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type MediaInsightDocument = MediaInsight & Document;

/** How a published post is doing, as Instagram last reported it. null = Instagram did not give that number. */
export interface InsightMetrics {
  likes: number | null;
  comments: number | null;
  reach: number | null;
  saved: number | null;
  shares: number | null;
  views: number | null;
  totalInteractions: number | null;
}

/**
 * One meme post on Instagram (a feed picture or a Reel) with its latest numbers, plus what the meme was (type,
 * reaction folder, caption length) so the studio can say which kinds of memes and which posting times work best.
 */
@Schema({ timestamps: true, collection: 'media_insights' })
export class MediaInsight {
  @Prop({ required: true, unique: true, index: true })
  mediaId: string;

  @Prop({ required: true, index: true })
  memeId: string;

  @Prop({ required: true })
  versionNumber: number;

  @Prop({ type: String, default: 'image' })
  kind: 'image' | 'reel';

  @Prop({ type: String, default: '' })
  permalink: string;

  @Prop({ type: Date, required: true, index: true })
  publishedAt: Date;

  /** What kind of meme it was: trending_news, comparison, facts_collage... */
  @Prop({ type: String, default: '' })
  memeType: string;

  /** The reaction library folder its reaction picture came from ('' when it was not from the library). */
  @Prop({ type: String, default: '' })
  reactionCategory: string;

  @Prop({ type: String, default: '' })
  headline: string;

  @Prop({ type: String, default: '' })
  punchline: string;

  @Prop({ default: 0 })
  captionLength: number;

  @Prop({ default: 0 })
  hashtagCount: number;

  @Prop({ type: Object, default: {} })
  metrics: InsightMetrics;

  /** '' when the numbers came through; otherwise why not: 'permission' | 'not_found' | other text. */
  @Prop({ type: String, default: '' })
  insightsError: string;

  @Prop({ type: Date, default: null })
  fetchedAt: Date | null;
}

export const MediaInsightSchema = SchemaFactory.createForClass(MediaInsight);
