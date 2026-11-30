import { BadRequestException, HttpException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InstagramOAuthService } from './instagram-oauth.service';
import { isInstagramImageUrl } from '../security/instagram-cdn';
import { safeFetch } from '../security/safe-fetch';
import { verifyImageBuffer } from '../security/image-verify';
import { getConfig } from '../config/app-config';

const GRAPH = 'https://graph.facebook.com/v21.0';
const IG_HOST = /^(www\.|m\.)?(instagram\.com|instagr\.am)$/i;
const SHORTCODE = /^[A-Za-z0-9_-]{5,40}$/;
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;
const CACHE_MS = 60 * 60_000;
const CACHE_MAX = 30;
/** Lookups per minute (each can be several calls to Instagram): plenty for a person, a stop for a runaway loop. */
export const LINKS_PER_MINUTE = 20;
/** Own posts and business-discovery posts searched for the link (pages of 50). */
const PAGES = 4;
const PAGE_UA = 'MemeEngine/1.0 (link preview of a post the owner pasted)';

/** A link to one Instagram post. `index` is the picture of a carousel (0-based; from ?img_index=N). */
export interface InstagramLink {
  shortcode: string;
  index: number;
  username: string | null;
  reel: boolean;
  /** The post's address in its plain form (what is recorded as the picture's page). */
  canonical: string;
}

/**
 * Reads a pasted Instagram post link: instagram.com/p/CODE, /reel/CODE, /reels/CODE, /tv/CODE, the newer
 * instagram.com/USER/p/CODE, instagr.am and m.instagram.com, with or without https:// and share parameters. Null for
 * anything else (a profile, a story, another site): nothing that is not an Instagram post is ever fetched.
 */
export function parseInstagramLink(raw: unknown): InstagramLink | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > 2000 || /\s/.test(s)) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!IG_HOST.test(u.hostname) || u.username || u.password) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  const at = parts.findIndex(p => ['p', 'reel', 'reels', 'tv'].includes(p.toLowerCase()));
  if (at < 0 || at > 1 || !parts[at + 1] || !SHORTCODE.test(parts[at + 1])) return null;
  const username = at === 1 && USERNAME.test(parts[0]) ? parts[0].toLowerCase() : null;
  const n = Number(u.searchParams.get('img_index'));
  const index = Number.isInteger(n) && n >= 1 && n <= 20 ? n - 1 : 0;
  const code = parts[at + 1];
  return { shortcode: code, index, username, reel: parts[at].toLowerCase() !== 'p', canonical: `https://www.instagram.com/p/${code}/` };
}

/** The picture of a post, ready to use like an upload. */
export interface InstagramPicture {
  buffer: Buffer;
  mime: string;
  ext: string;
  width: number;
  height: number;
  shortcode: string;
  canonical: string;
  username: string | null;
  /** Where it came from: your own account and business discovery are the full picture; the preview may be cropped. */
  source: 'your account' | 'business discovery' | 'public preview';
  quality: 'full' | 'preview';
  isVideo: boolean;
  /** Something the owner should know (a preview, a video's cover, one picture of several), in plain words. */
  note: string | null;
}

interface Found {
  url: string;
  source: InstagramPicture['source'];
  isVideo: boolean;
  of?: number;
}

interface GraphMedia {
  shortcode?: string;
  permalink?: string;
  media_type?: string;
  media_url?: string;
  thumbnail_url?: string;
  children?: { data?: GraphMedia[] };
}

const decodeEntities = (s: string): string =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));

/** The content of a <meta property|name="key" content="..."> tag, whichever order its attributes are in. */
export function metaContent(html: string, key: string): string | null {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${k}["'][^>]*content=["']([^"']*)["']`, 'i').exec(html);
  const b = a ? null : new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${k}["']`, 'i').exec(html);
  const v = (a || b)?.[1];
  return v ? decodeEntities(v) : null;
}

/** The account name a post's public page (or its embed code) names: "(@user)", "- user on <date>:", instagram.com/user/. */
export function usernameFrom(text: string | null | undefined): string | null {
  if (!text) return null;
  const tries = [/\(@([A-Za-z0-9._]{1,30})\)/, /(?:^|\s)-\s([A-Za-z0-9._]{1,30}) on [A-Z][a-z]+ \d{1,2}, \d{4}/, /@([A-Za-z0-9._]{1,30}) on Instagram/i, /instagram\.com\/([A-Za-z0-9._]{1,30})\/?["'?]/i];
  for (const re of tries) {
    const m = re.exec(text);
    const u = m?.[1]?.toLowerCase();
    if (u && USERNAME.test(u) && !['p', 'reel', 'reels', 'tv', 'explore', 'accounts', 'stories'].includes(u)) return u;
  }
  return null;
}

/** The picture to use from one media item: a carousel's N-th picture, a video's cover, or the picture itself. */
export function pictureOf(item: GraphMedia, index: number): { url: string | null; isVideo: boolean; of?: number } {
  if (item.media_type === 'CAROUSEL_ALBUM' && item.children?.data?.length) {
    const kids = item.children.data;
    const child = kids[Math.min(index, kids.length - 1)];
    const isVideo = child.media_type === 'VIDEO';
    return { url: (isVideo ? child.thumbnail_url || child.media_url : child.media_url || child.thumbnail_url) || null, isVideo, of: kids.length };
  }
  const isVideo = item.media_type === 'VIDEO' || item.media_type === 'REELS';
  // a video's picture is its cover; media_url is left out by Instagram for some copyrighted content
  return { url: (isVideo ? item.thumbnail_url || item.media_url : item.media_url || item.thumbnail_url) || null, isVideo };
}

type JsonFetcher = (url: string) => Promise<{ status: number; body: any }>;

const defaultJson: JsonFetcher = async url => {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/**
 * "Use this Instagram post": turns a post link into its picture, everywhere the studio takes a picture (the viral
 * reference, reaction pictures, subject pictures, the reaction library, Replace Image, the WhatsApp bot).
 *
 * Only Meta's documented routes are used, in this order:
 *  1. your own posts, through the connected account (Graph API: the full picture);
 *  2. posts of other business / creator accounts, through Business Discovery (the full picture), with the account
 *     name taken from the link, Instagram's embed code (oEmbed) or the post's public page metadata;
 *  3. otherwise the preview picture in the post's public page metadata (what Meta recommends for thumbnails since
 *     oEmbed stopped returning them): smaller and possibly cropped, and said so.
 * Pictures are downloaded only from Instagram's own image servers and kept only when they are real images.
 */
@Injectable()
export class InstagramLinkService {
  private readonly logger = new Logger(InstagramLinkService.name);
  private readonly cache = new Map<string, { at: number; pic: InstagramPicture }>();
  private readonly recent: number[] = [];
  /** Test hooks: Graph API JSON, the post's public page, and picture bytes. */
  fetcher: JsonFetcher = defaultJson;
  pageFetcher: (url: string) => Promise<string> = async url => (await safeFetch(url, { timeoutMs: 15_000, maxBytes: 3 * 1024 * 1024, userAgent: PAGE_UA, headers: { Accept: 'text/html', 'Accept-Language': 'en' } })).body.toString('utf8');
  downloader: (url: string) => Promise<Buffer> = async url => (await safeFetch(url, { timeoutMs: 20_000, maxBytes: 15 * 1024 * 1024 })).body;

  constructor(@Optional() private readonly oauth?: InstagramOAuthService) {}

  async fetchPicture(raw: string): Promise<InstagramPicture> {
    const link = parseInstagramLink(raw);
    if (!link) throw new BadRequestException('That is not a link to an Instagram post. It should look like instagram.com/p/… or instagram.com/reel/….');
    const key = `${link.shortcode}#${link.index}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.pic;
    this.takeTurn();

    const account = this.oauth ? await this.oauth.getDecryptedTokenForPublishing().catch(() => null) : null;
    let found: Found | null = null;
    let username = link.username;
    let page: string | null | undefined;
    const readPage = async () => {
      if (page === undefined) page = await this.pageFetcher(link.canonical).catch(() => null);
      return page;
    };

    if (account) {
      found = await this.fromOwnAccount(account.instagramUserId, account.accessToken, link).catch(() => null);
      if (found) username = account.username;
      if (!found) {
        username = username || (await this.usernameFromEmbed(link).catch(() => null)) || usernameFrom(metaContent((await readPage()) || '', 'og:description')) || usernameFrom(metaContent(page || '', 'og:title')) || usernameFrom(page);
        if (username) found = await this.fromBusinessDiscovery(account.instagramUserId, account.accessToken, username, link).catch(() => null);
      }
    }
    if (!found) {
      const html = await readPage();
      const og = html ? metaContent(html, 'og:image') : null;
      if (og && isInstagramImageUrl(og)) found = { url: og, source: 'public preview', isVideo: link.reel };
      username = username || usernameFrom(metaContent(html || '', 'og:description')) || null;
    }
    if (!found || !isInstagramImageUrl(found.url)) {
      throw new NotFoundException(
        `Instagram did not share the picture of this post. ${account ? 'If the account is private, or the post was deleted, ' : 'Connect Instagram in Settings to get full pictures of your own posts and of business and creator accounts. Otherwise, '}take a screenshot of the post and send that instead.`
      );
    }

    let buffer: Buffer;
    let v: Awaited<ReturnType<typeof verifyImageBuffer>>;
    try {
      buffer = await this.downloader(found.url);
      v = await verifyImageBuffer(buffer);
    } catch {
      throw new NotFoundException('The picture of this post could not be downloaded from Instagram. Try again in a moment, or send a screenshot.');
    }

    const notes: string[] = [];
    if (found.source === 'public preview') notes.push('Instagram only shared a smaller preview of this post (it may be cropped). For the whole picture, send a screenshot of the post.');
    if (found.isVideo) notes.push('This is a video post, so its cover picture is used.');
    if (found.of && found.of > 1) notes.push(`Picture ${Math.min(link.index, found.of - 1) + 1} of ${found.of} in this post (a link copied while another picture is showing picks that one).`);
    const pic: InstagramPicture = {
      buffer,
      mime: v.mime,
      ext: v.type === 'png' ? 'png' : v.type === 'webp' ? 'webp' : 'jpg',
      width: v.width,
      height: v.height,
      shortcode: link.shortcode,
      canonical: link.canonical,
      username,
      source: found.source,
      quality: found.source === 'public preview' ? 'preview' : 'full',
      isVideo: found.isVideo,
      note: notes.length ? notes.join(' ') : null
    };
    this.cache.set(key, { at: Date.now(), pic });
    while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
    this.logger.log(`Instagram post ${link.shortcode}: ${pic.width}x${pic.height} from ${pic.source}${username ? ` (@${username})` : ''}`);
    return pic;
  }

  /** At most LINKS_PER_MINUTE lookups a minute. */
  private takeTurn(): void {
    const now = Date.now();
    while (this.recent.length && now - this.recent[0] > 60_000) this.recent.shift();
    if (this.recent.length >= LINKS_PER_MINUTE) throw new HttpException({ statusCode: 429, message: 'Too many Instagram links in a minute. Wait a moment and try again.' }, 429);
    this.recent.push(now);
  }

  private matches(item: GraphMedia, code: string): boolean {
    return item.shortcode === code || (typeof item.permalink === 'string' && item.permalink.includes(`/${code}/`));
  }

  private async fromOwnAccount(igUserId: string, token: string, link: InstagramLink): Promise<Found | null> {
    if (!/^\d{1,40}$/.test(igUserId)) return null;
    const fields = 'id,permalink,media_type,media_url,thumbnail_url,children{media_type,media_url,thumbnail_url}';
    let url: string | null = `${GRAPH}/${igUserId}/media?fields=${encodeURIComponent(fields)}&limit=50&access_token=${encodeURIComponent(token)}`;
    for (let i = 0; i < PAGES && url; i++) {
      const r = await this.fetcher(url);
      if (r.body?.error || !Array.isArray(r.body?.data)) return null;
      const item = (r.body.data as GraphMedia[]).find(m => this.matches(m, link.shortcode));
      if (item) {
        const p = pictureOf(item, link.index);
        return p.url ? { url: p.url, source: 'your account', isVideo: p.isVideo, of: p.of } : null;
      }
      const next: unknown = r.body?.paging?.next;
      url = typeof next === 'string' && next.startsWith(`${GRAPH}/`) ? next : null;
    }
    return null;
  }

  private async fromBusinessDiscovery(igUserId: string, token: string, username: string, link: InstagramLink): Promise<Found | null> {
    if (!/^\d{1,40}$/.test(igUserId) || !USERNAME.test(username)) return null;
    let after = '';
    for (let i = 0; i < PAGES; i++) {
      const media = `media${after ? `.after(${after})` : ''}.limit(50){shortcode,permalink,media_type,media_url,thumbnail_url,children{media_type,media_url,thumbnail_url}}`;
      const fields = `business_discovery.username(${username}){username,${media}}`;
      const r = await this.fetcher(`${GRAPH}/${igUserId}?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(token)}`);
      const page = r.body?.business_discovery?.media;
      if (r.body?.error || !Array.isArray(page?.data)) return null;
      const item = (page.data as GraphMedia[]).find(m => this.matches(m, link.shortcode));
      if (item) {
        const p = pictureOf(item, link.index);
        return p.url ? { url: p.url, source: 'business discovery', isVideo: p.isVideo, of: p.of } : null;
      }
      const cursor: unknown = page?.paging?.cursors?.after;
      if (typeof cursor !== 'string' || !/^[A-Za-z0-9_=-]{1,400}$/.test(cursor)) return null;
      after = cursor;
    }
    return null;
  }

  /** The account name from Instagram's embed code (oEmbed: no access token needed since June 2026; the app's is sent when set). */
  private async usernameFromEmbed(link: InstagramLink): Promise<string | null> {
    const c = getConfig().instagram;
    const token = c.metaAppId && c.metaAppSecret ? `&access_token=${encodeURIComponent(`${c.metaAppId}|${c.metaAppSecret}`)}` : '';
    const r = await this.fetcher(`${GRAPH}/instagram_oembed?url=${encodeURIComponent(link.canonical)}&omitscript=true${token}`);
    if (r.body?.error) return null;
    return usernameFrom(typeof r.body?.html === 'string' ? r.body.html : null) || usernameFrom(typeof r.body?.author_name === 'string' ? `(@${r.body.author_name})` : null);
  }
}
