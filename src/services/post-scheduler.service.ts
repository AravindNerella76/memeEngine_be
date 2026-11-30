import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomUUID } from 'crypto';
import { Meme, MemeDocument } from '../schemas/meme.schema';
import { PostEvent, PostKind, PostStatus, ScheduledPost, ScheduledPostDocument } from '../schemas/scheduled-post.schema';
import { InstagramPublisherService, PublishMemeResult, assertInstagramFeedImage, isTransientPublishError } from './instagram-publisher.service';
import { InstagramOAuthService } from './instagram-oauth.service';
import { PushService } from './push.service';
import { VideoService } from './video.service';
import type { ValidatedScheduleCreate, ValidatedScheduleQuery } from '../security/request-validation';

/** How often the server looks for posts that are due. A post goes out at most this late. */
export const SCHEDULE_TICK_MS = 30_000;
/** Posts sent per look: a backlog (the server was off) goes out gradually, not as a burst Instagram may throttle. */
const MAX_PER_TICK = 2;
/** Tries per post when the failure is temporary (network, Meta busy). The waits between tries grow. */
export const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [5 * 60_000, 20 * 60_000];
/** A post still "publishing" after this long was interrupted (server restart). Longer than the slowest Reel upload. */
export const STUCK_AFTER_MS = 15 * 60_000;
const HISTORY_MAX = 20;

export interface ScheduledPostView {
  postId: string;
  memeId: string;
  versionNumber: number;
  kind: PostKind;
  caption: string;
  scheduledFor: string;
  originalFor: string;
  status: PostStatus;
  attempts: number;
  lastError: string;
  publishedAt: string | null;
  permalink: string;
  history: Array<{ at: string; event: string; detail?: string }>;
  createdAt: string | null;
  /** What the post shows (null when the meme was deleted). thumbUrl is relative to the server. */
  meme: { headline: string; punchline: string; memeType: string; thumbUrl: string } | null;
}

const iso = (d: unknown): string | null => (d ? new Date(d as any).toISOString() : null);

function toView(p: any, meme?: any): ScheduledPostView {
  return {
    postId: p.postId,
    memeId: p.memeId,
    versionNumber: p.versionNumber,
    kind: p.kind || 'image',
    caption: p.caption,
    scheduledFor: iso(p.scheduledFor) as string,
    originalFor: iso(p.originalFor || p.scheduledFor) as string,
    status: p.status,
    attempts: p.attempts || 0,
    lastError: p.lastError || '',
    publishedAt: iso(p.publishedAt),
    permalink: p.permalink || '',
    history: (p.history || []).map((h: PostEvent) => ({ at: iso(h.at) as string, event: h.event, ...(h.detail ? { detail: h.detail } : {}) })),
    createdAt: iso(p.createdAt),
    meme: meme
      ? {
          headline: String(meme.content?.headline || meme.content?.topic || ''),
          punchline: String(meme.content?.punchline || ''),
          memeType: String(meme.layout?.memeType || ''),
          thumbUrl: `/api/memes/${encodeURIComponent(p.memeId)}/thumb?v=${p.versionNumber}&w=360`
        }
      : null
  };
}

const event = (name: string, detail?: string): PostEvent => ({ at: new Date(), event: name, ...(detail ? { detail: detail.slice(0, 300) } : {}) });

/** The reason behind an exception, as the owner should read it. */
function reasonOf(err: unknown): string {
  const e = err as any;
  const res = typeof e?.getResponse === 'function' ? e.getResponse() : null;
  const msg = (res && typeof res === 'object' ? (res as any).message : null) || e?.message || String(err);
  return String(Array.isArray(msg) ? msg.join('; ') : msg).slice(0, 500);
}

/**
 * Scheduled Instagram posts: the owner picks a meme version, a caption and a time; the server posts it then, with every
 * app closed. A temporary failure is tried again later (at most MAX_ATTEMPTS times); a permanent one (the picture breaks
 * Instagram's rules, the account is disconnected, the meme was deleted) stops at once and tells the owner why.
 *
 * Every due post is claimed with one atomic update before it is sent, so two ticks (or two servers) can never post it
 * twice. A post interrupted mid-publish is NOT retried automatically: it may already be on Instagram.
 */
@Injectable()
export class PostSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PostSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<number> | null = null;

  constructor(
    @InjectModel(ScheduledPost.name) private readonly posts: Model<ScheduledPostDocument>,
    @InjectModel(Meme.name) private readonly memes: Model<MemeDocument>,
    private readonly publisher: InstagramPublisherService,
    @Optional() private readonly oauth?: InstagramOAuthService,
    @Optional() private readonly push?: PushService,
    @Optional() private readonly video?: VideoService
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick().catch(err => this.logger.warn(`Scheduler tick failed: ${reasonOf(err)}`)), SCHEDULE_TICK_MS);
    this.timer.unref?.();
    // a first look soon after start: posts that fell due while the server was off go out now
    setTimeout(() => void this.tick().catch(() => undefined), 5_000).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- owner actions ---------------------------------------------------------------------------

  async create(v: ValidatedScheduleCreate): Promise<{ post: ScheduledPostView; warnings: string[] }> {
    const meme: any = await this.memes.findOne({ memeId: v.memeId }).select('memeId currentVersion versions.versionNumber versions.outputPaths versions.instagramPublish versions.instagramReel versions.video outputPaths content layout.memeType').lean().exec();
    if (!meme) throw new NotFoundException('That meme no longer exists.');
    const versionNumber = v.versionNumber ?? meme.currentVersion ?? 1;
    const version = (meme.versions || []).find((x: any) => x.versionNumber === versionNumber);
    if ((meme.versions || []).length && !version) throw new NotFoundException(`Version ${versionNumber} of this meme does not exist.`);

    // the rules that would make it fail at posting time are checked now, while the owner is here to fix them
    if (v.kind === 'image') {
      assertInstagramFeedImage(version?.outputPaths?.jpeg || meme.outputPaths?.jpeg);
      if (!v.force && version?.instagramPublish?.status === 'published') {
        throw new ConflictException(`This version is already on Instagram (${version.instagramPublish.permalink || 'posted earlier'}). Schedule it again only if you mean to post it twice.`);
      }
    } else {
      const made = this.video ? await this.video.existing(v.memeId, versionNumber) : null;
      if (!made) throw new BadRequestException('Make the video for this version first (Video button on the meme), then schedule the Reel.');
      if (!v.force && version?.instagramReel?.status === 'published') {
        throw new ConflictException(`This version's video is already on Instagram as a Reel (${version.instagramReel.permalink || 'posted earlier'}).`);
      }
    }

    const pending = await this.posts.findOne({ memeId: v.memeId, versionNumber, kind: v.kind, status: { $in: ['scheduled', 'publishing'] } }).lean().exec();
    if (pending) {
      throw new ConflictException(`This version is already planned for ${new Date(pending.scheduledFor).toISOString()}. Change or cancel that post instead.`);
    }

    const doc = await this.posts.create({
      postId: randomUUID(),
      memeId: v.memeId,
      versionNumber,
      kind: v.kind,
      caption: v.caption,
      scheduledFor: v.scheduledFor,
      originalFor: v.scheduledFor,
      status: 'scheduled',
      force: v.force,
      history: [event('scheduled', `for ${v.scheduledFor.toISOString()}`)]
    });
    return { post: toView(doc.toObject(), meme), warnings: await this.warnings() };
  }

  /** Things that will make posts fail unless the owner acts (shown next to the calendar). */
  async warnings(): Promise<string[]> {
    if (!this.oauth) return [];
    try {
      const status: any = await this.oauth.getSanitizedAccount();
      if (!status?.connected) return ['No Instagram account is connected, so planned posts will fail. Connect it in Settings > Instagram.'];
      if (status.account?.isExpired) return ['The Instagram connection has expired, so planned posts will fail. Reconnect it in Settings > Instagram.'];
      const days = Number(status.account?.daysUntilExpiration);
      if (Number.isFinite(days) && days < 7) return [`The Instagram connection expires in ${Math.max(0, Math.floor(days))} day(s). Reconnect it in Settings > Instagram so planned posts keep working.`];
    } catch {
      /* the account check has its own place on the Health page */
    }
    return [];
  }

  async list(q: ValidatedScheduleQuery): Promise<{ items: ScheduledPostView[]; counts: Record<PostStatus, number>; warnings: string[] }> {
    const filter: Record<string, unknown> = {};
    if (q.from || q.to) filter.scheduledFor = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
    if (q.status) filter.status = { $in: q.status };
    if (q.memeId) filter.memeId = q.memeId;
    const [rows, grouped] = await Promise.all([
      this.posts.find(filter).sort({ scheduledFor: 1 }).limit(q.limit).lean().exec(),
      this.posts.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]).exec()
    ]);
    const memes = await this.memeSummaries(rows.map(r => r.memeId));
    const counts = { scheduled: 0, publishing: 0, published: 0, failed: 0, cancelled: 0 } as Record<PostStatus, number>;
    for (const g of grouped) if (g._id in counts) counts[g._id as PostStatus] = g.n;
    return { items: rows.map(r => toView(r, memes.get(r.memeId))), counts, warnings: await this.warnings() };
  }

  async get(postId: string): Promise<ScheduledPostView> {
    const p = await this.posts.findOne({ postId }).lean().exec();
    if (!p) throw new NotFoundException('That planned post no longer exists.');
    return toView(p, (await this.memeSummaries([p.memeId])).get(p.memeId));
  }

  /** Change the caption and/or time. A failed post given a new time is planned again from scratch. */
  async update(postId: string, patch: { caption?: string; scheduledFor?: Date }): Promise<ScheduledPostView> {
    const set: Record<string, unknown> = {};
    const notes: string[] = [];
    if (patch.caption !== undefined) {
      set.caption = patch.caption;
      notes.push('caption');
    }
    if (patch.scheduledFor !== undefined) {
      set.scheduledFor = patch.scheduledFor;
      set.originalFor = patch.scheduledFor;
      set.status = 'scheduled';
      set.attempts = 0;
      set.lastError = '';
      notes.push(`time ${patch.scheduledFor.toISOString()}`);
    }
    // only a post that is not on its way (or already out) can change; failed ones need a new time to be planned again
    const allowed = patch.scheduledFor !== undefined ? ['scheduled', 'failed', 'cancelled'] : ['scheduled', 'failed'];
    const p = await this.posts
      .findOneAndUpdate({ postId, status: { $in: allowed } }, { $set: set, $push: { history: { $each: [event('changed', notes.join(', '))], $slice: -HISTORY_MAX } } }, { new: true })
      .lean()
      .exec();
    if (!p) throw await this.cannotChange(postId);
    return toView(p, (await this.memeSummaries([p.memeId])).get(p.memeId));
  }

  async cancel(postId: string): Promise<{ cancelled: boolean }> {
    const p = await this.posts
      .findOneAndUpdate({ postId, status: { $in: ['scheduled', 'failed'] } }, { $set: { status: 'cancelled' }, $push: { history: { $each: [event('cancelled')], $slice: -HISTORY_MAX } } }, { new: true })
      .lean()
      .exec();
    if (!p) throw await this.cannotChange(postId);
    return { cancelled: true };
  }

  /** Post it now (also "try again" for a failed post). Returns at once; the post goes out within seconds. */
  async publishNow(postId: string): Promise<ScheduledPostView> {
    const p = await this.posts
      .findOneAndUpdate(
        { postId, status: { $in: ['scheduled', 'failed'] } },
        { $set: { status: 'scheduled', scheduledFor: new Date(), attempts: 0, lastError: '' }, $push: { history: { $each: [event('post now')], $slice: -HISTORY_MAX } } },
        { new: true }
      )
      .lean()
      .exec();
    if (!p) throw await this.cannotChange(postId);
    setImmediate(() => void this.tick().catch(() => undefined));
    return toView(p, (await this.memeSummaries([p.memeId])).get(p.memeId));
  }

  private async cannotChange(postId: string): Promise<Error> {
    const p = await this.posts.findOne({ postId }).select('status').lean().exec();
    if (!p) return new NotFoundException('That planned post no longer exists.');
    if (p.status === 'publishing') return new ConflictException('This post is being sent to Instagram right now.');
    if (p.status === 'published') return new ConflictException('This post is already on Instagram.');
    if (p.status === 'cancelled') return new ConflictException('This post was cancelled. Give it a new time to plan it again.');
    return new ConflictException('This post cannot be changed now.');
  }

  // ---- the clock -------------------------------------------------------------------------------

  /** Sends what is due. One tick at a time; returns how many posts were handled. */
  tick(now = new Date()): Promise<number> {
    if (this.ticking) return this.ticking;
    this.ticking = this.runTick(now).finally(() => (this.ticking = null));
    return this.ticking;
  }

  private async runTick(now: Date): Promise<number> {
    await this.failStuck(now);
    let handled = 0;
    while (handled < MAX_PER_TICK) {
      const post = await this.posts
        .findOneAndUpdate(
          { status: 'scheduled', scheduledFor: { $lte: now } },
          { $set: { status: 'publishing', claimedAt: new Date() }, $inc: { attempts: 1 } },
          { sort: { scheduledFor: 1 }, new: true }
        )
        .lean()
        .exec();
      if (!post) break;
      await this.publishOne(post);
      handled++;
    }
    return handled;
  }

  /** Posts left in "publishing" by a server that stopped. Not retried: Instagram may already have them. */
  private async failStuck(now: Date): Promise<void> {
    const stuck = await this.posts.find({ status: 'publishing', claimedAt: { $lt: new Date(now.getTime() - STUCK_AFTER_MS) } }).lean().exec();
    for (const p of stuck) {
      const why = 'The server stopped while this post was being sent. Look at your Instagram profile: if the post is not there, choose "Try again".';
      const r = await this.posts.updateOne(
        { postId: p.postId, status: 'publishing' },
        { $set: { status: 'failed', lastError: why, claimedAt: null }, $push: { history: { $each: [event('interrupted', why)], $slice: -HISTORY_MAX } } }
      );
      if (r.modifiedCount) void this.notify(p, 'failed', why);
    }
  }

  private async publishOne(post: any): Promise<void> {
    try {
      let result: PublishMemeResult;
      if (post.kind === 'reel') {
        const made = this.video ? await this.video.existing(post.memeId, post.versionNumber) : null;
        if (!made) throw new BadRequestException('The video for this version no longer exists. Make it again, then try again.');
        result = await this.publisher.publishReel(post.memeId, post.versionNumber, post.caption, made.url, post.force);
      } else {
        result = await this.publisher.publishMeme(post.memeId, post.versionNumber, post.caption, post.force);
      }
      await this.posts.updateOne(
        { postId: post.postId },
        {
          $set: { status: 'published', publishedAt: result.publishedAt, permalink: result.permalink, mediaId: result.mediaId, lastError: '', claimedAt: null },
          $push: { history: { $each: [event('published', result.permalink)], $slice: -HISTORY_MAX } }
        }
      );
      this.logger.log(`Scheduled post ${post.postId} (meme ${post.memeId} v${post.versionNumber}) is on Instagram: ${result.permalink}`);
      void this.notify(post, 'published', result.permalink);
    } catch (err) {
      const why = reasonOf(err);
      if (err instanceof NotFoundException && /meme/i.test(why)) {
        await this.posts.updateOne(
          { postId: post.postId },
          { $set: { status: 'cancelled', lastError: 'The meme was deleted.', claimedAt: null }, $push: { history: { $each: [event('cancelled', 'the meme was deleted')], $slice: -HISTORY_MAX } } }
        );
        return;
      }
      if (isTransientPublishError(err) && post.attempts < MAX_ATTEMPTS) {
        const retryAt = new Date(Date.now() + RETRY_DELAYS_MS[Math.min(post.attempts - 1, RETRY_DELAYS_MS.length - 1)]);
        await this.posts.updateOne(
          { postId: post.postId },
          { $set: { status: 'scheduled', scheduledFor: retryAt, lastError: why, claimedAt: null }, $push: { history: { $each: [event('will retry', `${why} (next try ${retryAt.toISOString()})`)], $slice: -HISTORY_MAX } } }
        );
        this.logger.warn(`Scheduled post ${post.postId}: temporary failure (${why}); trying again at ${retryAt.toISOString()}`);
        return;
      }
      await this.posts.updateOne(
        { postId: post.postId },
        { $set: { status: 'failed', lastError: why, claimedAt: null }, $push: { history: { $each: [event('failed', why)], $slice: -HISTORY_MAX } } }
      );
      this.logger.warn(`Scheduled post ${post.postId} failed: ${why}`);
      void this.notify(post, 'failed', why);
    }
  }

  private async notify(post: any, outcome: 'published' | 'failed', detail: string): Promise<void> {
    if (!this.push) return;
    const what = post.kind === 'reel' ? 'Reel' : 'post';
    await this.push
      .send('meme', {
        title: outcome === 'published' ? `Your planned ${what} is on Instagram` : `A planned ${what} could not be posted`,
        body: outcome === 'published' ? String(post.caption || '').replace(/\s+/g, ' ').slice(0, 140) : detail.slice(0, 180),
        url: outcome === 'published' ? `/meme/${encodeURIComponent(post.memeId)}` : '/schedule',
        tag: `post-${post.postId}`,
        image: `/api/memes/${encodeURIComponent(post.memeId)}/thumb?v=${post.versionNumber}&w=480`,
        requireInteraction: outcome === 'failed'
      })
      .catch(() => undefined);
  }

  private async memeSummaries(ids: string[]): Promise<Map<string, any>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await this.memes.find({ memeId: { $in: unique } }).select('memeId content.headline content.topic content.punchline layout.memeType').lean().exec();
    return new Map(rows.map((m: any) => [m.memeId, m]));
  }

  /** For the Health page. */
  async describe(): Promise<{ scheduled: number; failed: number; next: string | null }> {
    const [scheduled, failed, next] = await Promise.all([
      this.posts.countDocuments({ status: 'scheduled' }).exec(),
      this.posts.countDocuments({ status: 'failed' }).exec(),
      this.posts.findOne({ status: 'scheduled' }).sort({ scheduledFor: 1 }).select('scheduledFor').lean().exec()
    ]);
    return { scheduled, failed, next: next ? new Date(next.scheduledFor).toISOString() : null };
  }
}
