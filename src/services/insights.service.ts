import { Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Meme, MemeDocument } from '../schemas/meme.schema';
import { InsightMetrics, MediaInsight, MediaInsightDocument } from '../schemas/media-insight.schema';
import { ReactionImage, ReactionImageDocument } from '../schemas/reaction-image.schema';
import { InstagramOAuthService } from './instagram-oauth.service';
import { MemeEngineService } from './meme-engine.service';
import { THUMB_DIR, ThumbnailService } from './thumbnail.service';
import { UPLOADS_ROOT, resolveApprovedFile } from '../security/path-guard';
import { safeFetch } from '../security/safe-fetch';
import { verifyImageBuffer } from '../security/image-verify';

/** Instagram serves post pictures from its own CDN: only those addresses are downloaded (https, no credentials). */
export function isInstagramImageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 4000) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

const GRAPH = 'https://graph.facebook.com/v21.0';
/** Numbers younger than this are not asked for again (Instagram updates them slowly; calls are rate limited). */
const STALE_MS = 6 * 3600_000;
const AUTO_REFRESH_MS = 6 * 3600_000;
/** Posts per refresh: two Graph calls each, well inside Instagram's 200 calls per hour. */
export const MAX_PER_REFRESH = 40;
const PRIMARY_METRICS = 'reach,saved,shares,total_interactions,views';
const FALLBACK_METRICS = 'reach,saved';
/** Fewer posts with numbers than this and "best times" are the general defaults, not the owner's own. */
export const MIN_POSTS_FOR_OWN_TIMES = 8;
/** Smoothing: a slot needs several good posts to beat the average (one viral post is luck, not a pattern). */
const PRIOR_WEIGHT = 3;
/** Posts an hour needs before it can be suggested as a best time. */
export const MIN_POSTS_PER_HOUR = 2;
/** Evening slots that suit a Telugu audience, used until the owner's own posts say otherwise. */
export const DEFAULT_HOURS = [13, 19, 21];

export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const emptyMetrics = (): InsightMetrics => ({ likes: null, comments: null, reach: null, saved: null, shares: null, views: null, totalInteractions: null });

/** One number to compare posts by: Instagram's total interactions, or likes + comments + saves + shares. */
export function interactionsOf(m: Partial<InsightMetrics> | undefined): number {
  if (!m) return 0;
  if (typeof m.totalInteractions === 'number') return m.totalInteractions;
  return (m.likes || 0) + (m.comments || 0) + (m.saved || 0) + (m.shares || 0);
}

/** Weekday (0 = Monday), hour and minute of an instant in a time zone. */
export function localParts(d: Date, tz: string): { weekday: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return { weekday: WEEKDAYS.indexOf(get('weekday')), hour: Number(get('hour')) % 24, minute: Number(get('minute')) };
}

export interface Bucket {
  key: string;
  label: string;
  posts: number;
  avgInteractions: number;
  avgReach: number | null;
}

interface PostRow {
  publishedAt: Date;
  memeType: string;
  reactionCategory: string;
  kind: string;
  metrics: InsightMetrics;
  insightsError?: string;
}

function group(rows: PostRow[], keyOf: (r: PostRow) => string, labelOf: (k: string) => string = k => k): Bucket[] {
  const map = new Map<string, { n: number; sum: number; reachN: number; reachSum: number }>();
  for (const r of rows) {
    const k = keyOf(r);
    if (!k) continue;
    const g = map.get(k) || { n: 0, sum: 0, reachN: 0, reachSum: 0 };
    g.n++;
    g.sum += interactionsOf(r.metrics);
    if (typeof r.metrics?.reach === 'number') {
      g.reachN++;
      g.reachSum += r.metrics.reach;
    }
    map.set(k, g);
  }
  return [...map.entries()]
    .map(([key, g]) => ({ key, label: labelOf(key), posts: g.n, avgInteractions: Math.round((g.sum / g.n) * 10) / 10, avgReach: g.reachN ? Math.round(g.reachSum / g.reachN) : null }))
    .sort((a, b) => b.avgInteractions - a.avgInteractions || b.posts - a.posts);
}

/** Average with a pull towards the overall average, so a slot with one lucky post does not top the list. */
export function smoothed(sum: number, n: number, globalAvg: number, weight = PRIOR_WEIGHT): number {
  return (sum + weight * globalAvg) / (n + weight);
}

export interface HourScore {
  hour: number;
  posts: number;
  /** Ranking value (smoothed, on a log scale so one viral post cannot dominate). Only for ordering. */
  score: number;
  /** Plain average interactions of the posts at this hour (what to show people). */
  avgInteractions: number;
}

/** The posting hours (in the owner's zone) whose posts did best, at least 2 hours apart. */
export function bestHours(rows: PostRow[], tz: string, count = 3): { hours: HourScore[]; basis: 'your posts' | 'default' } {
  // only posts Instagram actually gave numbers for (a deleted post or a failed fetch would count as a flop)
  const measured = rows.filter(r => typeof r.metrics?.likes === 'number' || typeof r.metrics?.totalInteractions === 'number');
  const fallback = (hour: number): HourScore => ({ hour, posts: 0, score: 0, avgInteractions: 0 });
  if (measured.length < MIN_POSTS_FOR_OWN_TIMES) return { hours: DEFAULT_HOURS.slice(0, count).map(fallback), basis: 'default' };
  // log scale: a post with 10x the interactions counts a little more, not 10x more
  const value = (r: PostRow) => Math.log1p(interactionsOf(r.metrics));
  const globalAvg = measured.reduce((s, r) => s + value(r), 0) / measured.length;
  const perHour = Array.from({ length: 24 }, () => ({ n: 0, sum: 0, raw: 0 }));
  for (const r of measured) {
    const h = localParts(new Date(r.publishedAt), tz).hour;
    perHour[h].n++;
    perHour[h].sum += value(r);
    perHour[h].raw += interactionsOf(r.metrics);
  }
  const ranked = perHour
    .map((g, hour) => ({ hour, posts: g.n, score: g.n ? smoothed(g.sum, g.n, globalAvg) : -1, avgInteractions: g.n ? Math.round((g.raw / g.n) * 10) / 10 : 0 }))
    // one post at an hour is luck, not a pattern: an hour needs MIN_POSTS_PER_HOUR posts to be suggested
    .filter(h => h.posts >= MIN_POSTS_PER_HOUR)
    .sort((a, b) => b.score - a.score || b.posts - a.posts);
  const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 24 - Math.abs(a - b)) >= 2;
  const picked: HourScore[] = [];
  for (const h of ranked) {
    if (picked.every(p => apart(p.hour, h.hour))) picked.push({ ...h, score: Math.round(h.score * 1000) / 1000 });
    if (picked.length >= count) break;
  }
  // not enough distinct good hours yet: fill with the defaults
  for (const hour of DEFAULT_HOURS) {
    if (picked.length >= count) break;
    if (picked.every(p => apart(p.hour, hour))) picked.push(fallback(hour));
  }
  return { hours: picked, basis: 'your posts' };
}

/**
 * The next `count` moments, within a week, that fall on the best hours (minute 0 in the owner's zone), soonest first.
 * Works for zones with half-hour offsets (India is UTC+5:30) because it walks in 15-minute steps.
 */
export function nextSlots(hours: number[], tz: string, count: number, now = new Date()): Date[] {
  const want = new Set(hours);
  const out: Date[] = [];
  const step = 15 * 60_000;
  let t = Math.ceil((now.getTime() + 10 * 60_000) / step) * step; // at least 10 minutes from now
  const end = now.getTime() + 8 * 86_400_000;
  for (; t <= end && out.length < count; t += step) {
    const p = localParts(new Date(t), tz);
    if (p.minute === 0 && want.has(p.hour)) out.push(new Date(t));
  }
  return out;
}

export interface InsightsOverview {
  days: number;
  tz: string;
  totals: { posts: number; withNumbers: number; likes: number; comments: number; reach: number; saved: number; shares: number; views: number; interactions: number };
  byMemeType: Bucket[];
  byReactionCategory: Bucket[];
  byKind: Bucket[];
  byHour: Bucket[];
  byWeekday: Bucket[];
  bestHours: { hours: HourScore[]; basis: 'your posts' | 'default' };
  top: Array<Record<string, unknown>>;
  recent: Array<Record<string, unknown>>;
  /** Reach/saves/shares need the instagram_manage_insights permission; likes and comments do not. */
  needsInsightsPermission: boolean;
  lastRefreshedAt: string | null;
  refreshing: boolean;
  problem: string | null;
}

/** The overview the Insights page shows (pure: works on stored rows). */
export function buildOverview(rows: any[], tz: string, days: number): Omit<InsightsOverview, 'lastRefreshedAt' | 'refreshing' | 'problem'> {
  const totals = { posts: rows.length, withNumbers: 0, likes: 0, comments: 0, reach: 0, saved: 0, shares: 0, views: 0, interactions: 0 };
  for (const r of rows) {
    const m = r.metrics || {};
    if (m.likes !== null && m.likes !== undefined) totals.withNumbers++;
    totals.likes += m.likes || 0;
    totals.comments += m.comments || 0;
    totals.reach += m.reach || 0;
    totals.saved += m.saved || 0;
    totals.shares += m.shares || 0;
    totals.views += m.views || 0;
    totals.interactions += interactionsOf(m);
  }
  const view = (r: any) => ({
    memeId: r.memeId,
    versionNumber: r.versionNumber,
    kind: r.kind,
    permalink: r.permalink,
    publishedAt: new Date(r.publishedAt).toISOString(),
    memeType: r.memeType,
    reactionCategory: r.reactionCategory,
    headline: r.headline,
    punchline: r.punchline,
    metrics: r.metrics,
    interactions: interactionsOf(r.metrics),
    // the post's picture: the meme's own when this server has it, Instagram's copy otherwise (see picture())
    thumbUrl: `/api/insights/picture/${encodeURIComponent(r.mediaId)}?w=240`
  });
  const hourLabel = (k: string) => `${String(k).padStart(2, '0')}:00`;
  return {
    days,
    tz,
    totals,
    byMemeType: group(rows, r => r.memeType || 'unknown', k => k.replace(/_/g, ' ')),
    byReactionCategory: group(rows, r => r.reactionCategory),
    byKind: group(rows, r => r.kind || 'image', k => (k === 'reel' ? 'Reels' : 'Pictures')),
    byHour: group(rows, r => String(localParts(new Date(r.publishedAt), tz).hour), hourLabel).sort((a, b) => Number(a.key) - Number(b.key)),
    byWeekday: group(rows, r => String(localParts(new Date(r.publishedAt), tz).weekday), k => WEEKDAYS[Number(k)] || k).sort((a, b) => Number(a.key) - Number(b.key)),
    bestHours: bestHours(rows, tz),
    top: [...rows].sort((a, b) => interactionsOf(b.metrics) - interactionsOf(a.metrics)).slice(0, 6).map(view),
    recent: [...rows].sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()).slice(0, 60).map(view),
    needsInsightsPermission: rows.some(r => r.insightsError === 'permission')
  };
}

/** One published post found on a meme. */
interface PublishedEntry {
  mediaId: string;
  memeId: string;
  versionNumber: number;
  kind: 'image' | 'reel';
  permalink: string;
  publishedAt: Date;
  caption: string;
  meme: any;
}

export interface RefreshResult {
  checked: number;
  updated: number;
  failed: number;
  remaining: number;
  problem: string | null;
}

type Fetcher = (url: string) => Promise<{ status: number; body: any }>;

const defaultFetcher: Fetcher = async url => {
  const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(15_000) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/**
 * How the owner's meme posts are doing on Instagram, and what that says: which meme types and reaction folders get the
 * most interactions, and which posting hours work best (used to suggest times in the post planner).
 * Numbers are fetched from the Graph API (at most MAX_PER_REFRESH posts per run, each at most every 6 hours) and kept.
 */
@Injectable()
export class InsightsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InsightsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<RefreshResult> | null = null;
  private lastProblem: string | null = null;
  /** Test hook: replaces the network. */
  fetcher: Fetcher = defaultFetcher;
  /** Test hook: no pause between Graph calls. */
  pauseMs = 200;

  constructor(
    @InjectModel(MediaInsight.name) private readonly model: Model<MediaInsightDocument>,
    @InjectModel(Meme.name) private readonly memes: Model<MemeDocument>,
    @Optional() private readonly oauth?: InstagramOAuthService,
    @Optional() @InjectModel(ReactionImage.name) private readonly reactions?: Model<ReactionImageDocument>,
    /** The meme's own picture for a post (absent in unit tests that do not need it). */
    @Optional() private readonly engine?: MemeEngineService,
    @Optional() private readonly thumbnails?: ThumbnailService
  ) {}

  onModuleInit(): void {
    // quietly keep the numbers fresh; the first run waits until the server has settled
    const run = () => void this.refresh().catch(err => this.logger.warn(`Insights refresh failed: ${err?.message || err}`));
    this.timer = setInterval(run, AUTO_REFRESH_MS);
    this.timer.unref?.();
    setTimeout(run, 2 * 60_000).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  isRefreshing(): boolean {
    return Boolean(this.running);
  }

  /** Fetches fresh numbers for posts whose numbers are missing or older than 6 hours (all of them with force). */
  refresh(opts: { force?: boolean; limit?: number } = {}): Promise<RefreshResult> {
    if (this.running) return this.running;
    this.running = this.doRefresh(opts.force === true, Math.min(MAX_PER_REFRESH, opts.limit ?? MAX_PER_REFRESH)).finally(() => (this.running = null));
    return this.running;
  }

  private async doRefresh(force: boolean, limit: number): Promise<RefreshResult> {
    const account = this.oauth ? await this.oauth.getDecryptedTokenForPublishing().catch(() => null) : null;
    if (!account) {
      this.lastProblem = 'No Instagram account is connected, so the numbers cannot be refreshed. Connect it in Settings > Instagram.';
      return { checked: 0, updated: 0, failed: 0, remaining: 0, problem: this.lastProblem };
    }
    const published = await this.collectPublished();
    const known = new Map(
      (await this.model.find({ mediaId: { $in: published.map(p => p.mediaId) } }).select('mediaId fetchedAt reactionCategory').lean().exec()).map((d: any) => [d.mediaId, d])
    );
    const now = Date.now();
    const due = published
      .filter(p => force || !known.get(p.mediaId)?.fetchedAt || now - new Date(known.get(p.mediaId).fetchedAt).getTime() > STALE_MS)
      .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
    const batch = due.slice(0, limit);
    const out: RefreshResult = { checked: batch.length, updated: 0, failed: 0, remaining: due.length - batch.length, problem: null };

    for (const p of batch) {
      const r = await this.fetchMetrics(p.mediaId, account.accessToken);
      if (r.tokenProblem) {
        out.problem = 'Instagram refused the saved connection (it may have expired). Reconnect Instagram in Settings.';
        break;
      }
      if (r.error && r.error !== 'permission') out.failed++;
      else out.updated++;
      const reactionCategory = known.get(p.mediaId)?.reactionCategory || (await this.reactionCategoryOf(p.meme));
      const caption = p.caption || '';
      await this.model.updateOne(
        { mediaId: p.mediaId },
        {
          $set: {
            memeId: p.memeId,
            versionNumber: p.versionNumber,
            kind: p.kind,
            permalink: r.permalink || p.permalink,
            publishedAt: r.publishedAt || p.publishedAt,
            memeType: String(p.meme?.layout?.memeType || ''),
            reactionCategory,
            headline: String(p.meme?.content?.headline || p.meme?.content?.topic || '').slice(0, 160),
            punchline: String(p.meme?.content?.punchline || '').slice(0, 160),
            captionLength: caption.length,
            hashtagCount: (caption.match(/(^|\s)#[^\s#]+/gu) || []).length,
            ...(r.metrics ? { metrics: r.metrics } : {}),
            insightsError: r.error || '',
            fetchedAt: new Date()
          }
        },
        { upsert: true }
      );
      if (this.pauseMs) await new Promise(res => setTimeout(res, this.pauseMs));
    }
    this.lastProblem = out.problem;
    if (batch.length) this.logger.log(`Insights: ${out.updated} post(s) updated, ${out.failed} failed, ${out.remaining} left for the next run${out.problem ? ` (${out.problem})` : ''}`);
    return out;
  }

  /** Every Instagram post the studio made: picture posts and Reels, of every version. */
  async collectPublished(): Promise<PublishedEntry[]> {
    const rows: any[] = await this.memes
      .find({ $or: [{ 'versions.instagramPublish.status': 'published' }, { 'versions.instagramReel.status': 'published' }, { 'instagramPublish.status': 'published' }] })
      .select('memeId content layout.memeType assets.reactionImage versions.versionNumber versions.instagramPublish versions.instagramReel instagramPublish currentVersion')
      .lean()
      .exec();
    const out: PublishedEntry[] = [];
    const seen = new Set<string>();
    const add = (meme: any, rec: any, kind: 'image' | 'reel', versionNumber: number) => {
      const mediaId = String(rec?.instagramMediaId || '');
      if (rec?.status !== 'published' || !/^\d{5,30}$/.test(mediaId) || seen.has(mediaId)) return;
      seen.add(mediaId);
      out.push({ mediaId, memeId: meme.memeId, versionNumber, kind, permalink: String(rec.permalink || ''), publishedAt: new Date(rec.publishedAt || Date.now()), caption: String(rec.caption || ''), meme });
    };
    for (const m of rows) {
      for (const v of m.versions || []) {
        add(m, v.instagramPublish, 'image', v.versionNumber);
        add(m, v.instagramReel, 'reel', v.versionNumber);
      }
      add(m, m.instagramPublish, 'image', Number(m.instagramPublish?.versionNumber) || m.currentVersion || 1);
    }
    return out;
  }

  /** Likes and comments (basic permission) plus reach, saves, shares and views (insights permission) of one post. */
  async fetchMetrics(mediaId: string, token: string): Promise<{ metrics?: InsightMetrics; permalink?: string; publishedAt?: Date; error?: string; tokenProblem?: boolean }> {
    const t = encodeURIComponent(token);
    let base: { status: number; body: any };
    try {
      base = await this.fetcher(`${GRAPH}/${mediaId}?fields=like_count,comments_count,permalink,timestamp&access_token=${t}`);
    } catch (err: any) {
      return { error: `network: ${String(err?.message || err).slice(0, 120)}` };
    }
    const be = base.body?.error;
    if (be) {
      if (Number(be.code) === 190) return { tokenProblem: true, error: 'token' };
      if (Number(be.code) === 100 && /does not exist|unsupported get request/i.test(String(be.message))) return { error: 'not_found' };
      return { error: String(be.message || `HTTP ${base.status}`).slice(0, 160) };
    }
    const metrics = emptyMetrics();
    metrics.likes = typeof base.body.like_count === 'number' ? base.body.like_count : null;
    metrics.comments = typeof base.body.comments_count === 'number' ? base.body.comments_count : null;

    let insights: { status: number; body: any } | null = null;
    try {
      insights = await this.fetcher(`${GRAPH}/${mediaId}/insights?metric=${PRIMARY_METRICS}&access_token=${t}`);
      // an older post or another media type may not support every metric: ask for the basic ones instead
      if (insights.body?.error && Number(insights.body.error.code) === 100) insights = await this.fetcher(`${GRAPH}/${mediaId}/insights?metric=${FALLBACK_METRICS}&access_token=${t}`);
    } catch {
      insights = null;
    }
    let error: string | undefined;
    const ie = insights?.body?.error;
    if (ie) {
      error = [10, 200].includes(Number(ie.code)) || /permission/i.test(String(ie.message)) ? 'permission' : String(ie.message || 'insights unavailable').slice(0, 160);
    } else if (insights) {
      for (const item of insights.body?.data || []) {
        const value = item?.total_value?.value ?? item?.values?.[0]?.value;
        if (typeof value !== 'number') continue;
        if (item.name === 'reach') metrics.reach = value;
        else if (item.name === 'saved') metrics.saved = value;
        else if (item.name === 'shares') metrics.shares = value;
        else if (item.name === 'views') metrics.views = value;
        else if (item.name === 'total_interactions') metrics.totalInteractions = value;
      }
    }
    const ts = base.body.timestamp ? new Date(base.body.timestamp) : undefined;
    return { metrics, permalink: base.body.permalink, publishedAt: ts && !Number.isNaN(ts.getTime()) ? ts : undefined, ...(error ? { error } : {}) };
  }

  /**
   * The reaction library folder a meme's reaction picture came from, recognised by the file's fingerprint (the library
   * hands the exact stored bytes to the meme). '' when it was not a library picture.
   */
  private async reactionCategoryOf(meme: any): Promise<string> {
    if (!this.reactions) return '';
    const asset = meme?.assets?.reactionImage;
    let sha = typeof asset?.sha256 === 'string' ? asset.sha256 : '';
    if (!sha) {
      const real = resolveApprovedFile(asset?.path, [UPLOADS_ROOT]);
      if (!real) return '';
      try {
        sha = createHash('sha256').update(await fs.promises.readFile(real)).digest('hex');
      } catch {
        return '';
      }
    }
    const hit: any = await this.reactions.findOne({ $or: [{ sha256: sha }, { fileSha256: sha }] }).select('category').lean().exec().catch(() => null);
    return hit?.category || '';
  }

  // ---- pictures of posts ------------------------------------------------------------------------

  private readonly pictureJobs = new Map<string, Promise<void>>();

  /**
   * The picture of a post for the Insights page: the meme's own thumbnail when this server has the meme's picture, and
   * otherwise the copy Instagram shows (a meme made on another server, deleted, or whose file is gone). Instagram's copy
   * is fetched once and kept. Returns a JPEG path inside the output folder.
   */
  async picture(mediaId: string, width: number): Promise<string> {
    const row: any = await this.model.findOne({ mediaId }).select('memeId versionNumber').lean().exec();
    if (!row) throw new NotFoundException('That post is not in Insights.');
    if (this.engine && this.thumbnails) {
      const out = await this.engine.resolveOutputFile(row.memeId, row.versionNumber).catch(() => null);
      if (out) {
        try {
          return await this.thumbnails.ensure(out.path, `${row.memeId}_v${out.version}`, width);
        } catch {
          /* the file vanished between the two steps: use Instagram's copy */
        }
      }
    }
    if (!this.thumbnails) throw new NotFoundException('Pictures are not available.');
    const key = `ig_${mediaId}`;
    const original = path.join(THUMB_DIR, `${key}_src.jpg`);
    if (!fs.existsSync(original)) {
      let job = this.pictureJobs.get(mediaId);
      if (!job) {
        job = this.downloadInstagramPicture(mediaId, original).finally(() => this.pictureJobs.delete(mediaId));
        this.pictureJobs.set(mediaId, job);
      }
      await job;
    }
    return this.thumbnails.ensure(original, key, width);
  }

  /** Test hook: replaces the picture download (the Graph call still goes through `fetcher`). */
  downloader: (url: string) => Promise<Buffer> = async url => (await safeFetch(url, { timeoutMs: 20_000, maxBytes: 15 * 1024 * 1024 })).body;

  private async downloadInstagramPicture(mediaId: string, dest: string): Promise<void> {
    const account = this.oauth ? await this.oauth.getDecryptedTokenForPublishing().catch(() => null) : null;
    if (!account) throw new NotFoundException('No Instagram account is connected, so the picture of this post cannot be fetched.');
    let r: { status: number; body: any };
    try {
      r = await this.fetcher(`${GRAPH}/${mediaId}?fields=media_type,media_url,thumbnail_url&access_token=${encodeURIComponent(account.accessToken)}`);
    } catch {
      throw new NotFoundException('Instagram could not be reached for the picture of this post.');
    }
    const b = r.body || {};
    // a video's cover is its thumbnail; a picture's own address is media_url
    const url = b.media_type === 'VIDEO' ? b.thumbnail_url || b.media_url : b.media_url || b.thumbnail_url;
    if (b.error || !isInstagramImageUrl(url)) throw new NotFoundException('Instagram did not give the picture of this post.');
    let data: Buffer;
    try {
      data = await this.downloader(url);
      await verifyImageBuffer(data); // a real JPEG / PNG / WebP of sane size, nothing else is kept
    } catch {
      throw new NotFoundException('The picture of this post could not be downloaded from Instagram.');
    }
    await fs.promises.mkdir(THUMB_DIR, { recursive: true });
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, data);
    await fs.promises.rename(tmp, dest);
  }

  async overview(tz: string, days: number): Promise<InsightsOverview> {
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await this.model.find({ publishedAt: { $gte: since } }).lean().exec();
    const last: any = await this.model.findOne({}).sort({ fetchedAt: -1 }).select('fetchedAt').lean().exec();
    return { ...buildOverview(rows, tz, days), lastRefreshedAt: last?.fetchedAt ? new Date(last.fetchedAt).toISOString() : null, refreshing: this.isRefreshing(), problem: this.lastProblem };
  }

  /** Suggested posting times for the planner: the next moments on the best hours. */
  async bestTimes(tz: string, count: number): Promise<{ basis: 'your posts' | 'default'; slots: Array<{ at: string; hour: number; posts: number; avgInteractions: number }> }> {
    const rows = await this.model.find({ publishedAt: { $gte: new Date(Date.now() - 180 * 86_400_000) } }).select('publishedAt metrics insightsError memeType reactionCategory kind').lean().exec();
    const best = bestHours(rows as any, tz, 3);
    const byHour = new Map(best.hours.map(h => [h.hour, h]));
    const slots = nextSlots(best.hours.map(h => h.hour), tz, count).map(at => {
      const h = byHour.get(localParts(at, tz).hour)!;
      return { at: at.toISOString(), hour: h.hour, posts: h.posts, avgInteractions: h.avgInteractions };
    });
    return { basis: best.basis, slots };
  }
}
