/**
 * Instagram insights without a database or network: grouping in the owner's time zone, "best hours" that one lucky post
 * cannot fake, suggested posting moments in a half-hour time zone, and reading Meta's answers (including the missing
 * insights permission and an expired connection).
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { NotFoundException } from '@nestjs/common';
import { bestHours, buildOverview, DEFAULT_HOURS, interactionsOf, InsightsService, isInstagramImageUrl, localParts, MIN_POSTS_FOR_OWN_TIMES, nextSlots, smoothed } from '../services/insights.service';
import { THUMB_DIR, ThumbnailService } from '../services/thumbnail.service';
import { OUTPUT_ROOT, TEST_ASSETS_ROOT } from '../security/path-guard';

const TZ = 'Asia/Kolkata';
/** A post published at a given India time on 2026-11-(day). */
const at = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 10, day, hour, minute) - 330 * 60_000);
const row = (publishedAt: Date, likes: number, extra: object = {}) => ({
  mediaId: `1790${publishedAt.getTime()}`,
  memeId: `m${publishedAt.getTime()}`,
  versionNumber: 1,
  kind: 'image',
  permalink: '',
  publishedAt,
  memeType: 'trending_news',
  reactionCategory: 'shocking',
  headline: 'H',
  punchline: 'P',
  metrics: { likes, comments: 0, reach: likes * 10, saved: 0, shares: 0, views: null, totalInteractions: null },
  insightsError: '',
  ...extra
});

describe('time zones', () => {
  it('weekday and hour are the owner\'s, not the server\'s', () => {
    const p = localParts(new Date('2026-11-30T14:00:00Z'), TZ); // Monday 19:30 in India
    assert.deepEqual(p, { weekday: 0, hour: 19, minute: 30 });
    assert.equal(localParts(new Date('2026-11-30T18:45:00Z'), TZ).weekday, 1, 'past midnight in India it is already Tuesday');
    assert.equal(localParts(new Date('2026-11-30T00:00:00Z'), 'UTC').hour, 0, 'midnight is 0, not 24');
  });

  it('the next posting moments fall on the hour in India (UTC+5:30), soonest first, at least 10 minutes away', () => {
    const now = new Date('2026-11-30T13:25:00Z'); // 18:55 in India
    const slots = nextSlots([19, 21], TZ, 4, now);
    assert.deepEqual(slots.map(s => s.toISOString()), ['2026-11-30T15:30:00.000Z', '2026-12-01T13:30:00.000Z', '2026-12-01T15:30:00.000Z', '2026-12-02T13:30:00.000Z']);
    for (const s of slots) assert.equal(localParts(s, TZ).minute, 0);
  });
});

describe('best posting hours', () => {
  it('with few posts the general evening defaults are used, and said so', () => {
    const r = bestHours([row(at(1, 9), 500)], TZ);
    assert.equal(r.basis, 'default');
    assert.deepEqual(r.hours.map(h => h.hour), DEFAULT_HOURS);
  });

  it('with enough posts: the hours that did well, at least two hours apart', () => {
    const rows = [
      ...[1, 2, 3, 4].map(d => row(at(d, 21), 300)),
      ...[1, 2, 3].map(d => row(at(d, 22), 280)),
      ...[1, 2, 3].map(d => row(at(d, 13), 200)),
      ...[5, 6].map(d => row(at(d, 9), 20))
    ];
    assert.ok(rows.length >= MIN_POSTS_FOR_OWN_TIMES);
    const r = bestHours(rows, TZ, 3);
    assert.equal(r.basis, 'your posts');
    assert.equal(r.hours[0].hour, 21);
    assert.ok(!r.hours.some(h => h.hour === 22), '22:00 is too close to 21:00 to be a separate suggestion');
    assert.equal(r.hours[1].hour, 13);
  });

  it('one viral post does not make its hour the best (an hour needs two posts; averages are smoothed)', () => {
    const rows = [...[1, 2, 3, 4, 5, 6].map(d => row(at(d, 20), 150)), row(at(7, 7), 1000), ...[8, 9].map(d => row(at(d, 12), 100))];
    const r = bestHours(rows, TZ, 3);
    assert.equal(r.hours[0].hour, 20, 'six good posts beat one lucky one');
    assert.ok(!r.hours.some(h => h.hour === 7 && h.posts > 0), 'the 7:00 post alone is not a pattern');
    // smoothing pulls a small group towards the overall average
    assert.ok(smoothed(300, 2, 100) < 150 && smoothed(300, 2, 100) > 100);
  });

  it('posts Instagram gave no numbers for do not count as flops', () => {
    const rows = [...Array.from({ length: 8 }, (_, i) => row(at(i + 1, 18), 100)), ...Array.from({ length: 5 }, (_, i) => row(at(i + 1, 10), 0, { metrics: {}, insightsError: 'not_found' }))];
    const r = bestHours(rows as any, TZ, 1);
    assert.equal(r.hours[0].posts, 8);
  });
});

describe('overview', () => {
  it('totals, groups and the top posts', () => {
    const rows = [
      row(at(1, 21), 100, { memeType: 'comparison', reactionCategory: 'bramhi laughing' }),
      row(at(2, 21), 300, { memeType: 'comparison', reactionCategory: 'bramhi laughing', kind: 'reel' }),
      row(at(3, 13), 50, { memeType: 'trending_news', reactionCategory: '' })
    ];
    const o = buildOverview(rows, TZ, 90);
    assert.equal(o.totals.posts, 3);
    assert.equal(o.totals.likes, 450);
    assert.equal(o.totals.reach, 4500);
    assert.equal(o.byMemeType[0].key, 'comparison');
    assert.equal(o.byMemeType[0].label, 'comparison');
    assert.equal(o.byMemeType[0].avgInteractions, 200);
    assert.deepEqual(o.byReactionCategory.map(b => b.key), ['bramhi laughing'], 'memes without a library reaction are left out of that list');
    assert.deepEqual(o.byKind.map(b => b.label).sort(), ['Pictures', 'Reels']);
    assert.deepEqual(o.byHour.map(b => b.label), ['13:00', '21:00']);
    assert.equal(o.top[0].interactions, 300);
    assert.match(String(o.top[0].thumbUrl), /^\/api\/insights\/picture\/\d+\?w=240$/, 'the picture comes from Insights (the meme\'s own, else Instagram\'s copy)');
    assert.equal(o.needsInsightsPermission, false);
    assert.equal(interactionsOf({ totalInteractions: 7, likes: 100 }), 7, 'Instagram\'s own total wins');
  });
});

describe('reading Meta\'s answers', () => {
  const svc = new InsightsService({} as any, {} as any);
  const answer = (map: Record<string, any>) => async (url: string) => {
    const key = Object.keys(map).find(k => url.includes(k));
    return key ? map[key] : { status: 404, body: { error: { code: 100, message: 'Unsupported get request.' } } };
  };

  it('likes and comments, then reach / saves / shares / views from insights', async () => {
    svc.fetcher = answer({
      'fields=like_count': { status: 200, body: { like_count: 120, comments_count: 9, permalink: 'https://instagram.test/p/1', timestamp: '2026-11-20T14:00:00+0000' } },
      'metric=reach,saved,shares,total_interactions,views': {
        status: 200,
        body: { data: [{ name: 'reach', values: [{ value: 4000 }] }, { name: 'saved', values: [{ value: 33 }] }, { name: 'shares', total_value: { value: 12 } }, { name: 'total_interactions', values: [{ value: 180 }] }, { name: 'views', values: [{ value: 9000 }] }] }
      }
    });
    const r = await svc.fetchMetrics('17900000000000001', 'tok');
    assert.deepEqual(r.metrics, { likes: 120, comments: 9, reach: 4000, saved: 33, shares: 12, views: 9000, totalInteractions: 180 });
    assert.equal(r.error, undefined);
    assert.equal(r.publishedAt?.toISOString(), '2026-11-20T14:00:00.000Z');
  });

  it('a metric the post does not support: asks again for the basic ones', async () => {
    const seen: string[] = [];
    svc.fetcher = async url => {
      seen.push(url);
      if (url.includes('fields=')) return { status: 200, body: { like_count: 5, comments_count: 1 } };
      if (url.includes('views')) return { status: 400, body: { error: { code: 100, message: '(#100) metric[4] must be one of the following values' } } };
      return { status: 200, body: { data: [{ name: 'reach', values: [{ value: 77 }] }] } };
    };
    const r = await svc.fetchMetrics('17900000000000002', 'tok');
    assert.equal(r.metrics?.reach, 77);
    assert.ok(seen.some(u => u.includes('metric=reach,saved&')));
  });

  it('without the insights permission: likes and comments still come through, and the reason is recorded', async () => {
    svc.fetcher = answer({
      'fields=like_count': { status: 200, body: { like_count: 40, comments_count: 2 } },
      '/insights': { status: 403, body: { error: { code: 10, message: '(#10) Application does not have permission for this action' } } }
    });
    const r = await svc.fetchMetrics('17900000000000003', 'tok');
    assert.equal(r.metrics?.likes, 40);
    assert.equal(r.metrics?.reach, null);
    assert.equal(r.error, 'permission');
  });

  it('an expired connection stops the run; a deleted post is marked as such', async () => {
    svc.fetcher = async () => ({ status: 400, body: { error: { code: 190, message: 'Error validating access token' } } });
    assert.equal((await svc.fetchMetrics('17900000000000004', 'tok')).tokenProblem, true);
    svc.fetcher = async () => ({ status: 400, body: { error: { code: 100, message: 'Object with ID does not exist' } } });
    assert.equal((await svc.fetchMetrics('17900000000000005', 'tok')).error, 'not_found');
    svc.fetcher = async () => {
      throw new TypeError('fetch failed');
    };
    assert.match(String((await svc.fetchMetrics('17900000000000006', 'tok')).error), /^network/);
  });

  it('only Instagram\'s own picture addresses are downloaded', () => {
    assert.equal(isInstagramImageUrl('https://scontent-bom1-1.cdninstagram.com/v/t51/123.jpg?stp=x&_nc_ht=y'), true);
    assert.equal(isInstagramImageUrl('https://scontent.xx.fbcdn.net/v/t51/123.jpg'), true);
    for (const bad of ['http://scontent.cdninstagram.com/a.jpg', 'https://cdninstagram.com.evil.example/a.jpg', 'https://user:pw@scontent.cdninstagram.com/a.jpg', 'https://127.0.0.1/a.jpg', 'file:///etc/passwd', 42, undefined]) {
      assert.equal(isInstagramImageUrl(bad), false, String(bad));
    }
  });

  it('the access token is sent URL-encoded and never as part of the path', async () => {
    let seen = '';
    svc.fetcher = async url => ((seen = url), { status: 200, body: { like_count: 1, comments_count: 0 } });
    await svc.fetchMetrics('17900000000000007', 'a&b=c');
    assert.match(seen, /access_token=a%26b%3Dc/);
  });
});

describe('the picture of a post', () => {
  const MEDIA = '17955500000000001';
  const VIDEO = '17955500000000002';
  const rows: Record<string, any> = { [MEDIA]: { mediaId: MEDIA, memeId: 'gone-meme', versionNumber: 2 }, [VIDEO]: { mediaId: VIDEO, memeId: 'gone-meme', versionNumber: 1 } };
  const model: any = { findOne: (q: any) => ({ select: () => ({ lean: () => ({ exec: async () => rows[q.mediaId] || null }) }) }) };
  const jpeg = fs.readFileSync(path.join(TEST_ASSETS_ROOT, 'compare_reaction.jpg'));
  const memeFile = path.join(OUTPUT_ROOT, 'insights-picture-test.jpeg');
  let downloads: string[];
  let graphCalls: string[];
  const make = (memeHere: boolean) => {
    const engine: any = { resolveOutputFile: async () => (memeHere ? { path: memeFile, version: 2 } : null) };
    const oauth: any = { getDecryptedTokenForPublishing: async () => ({ accessToken: 'tok', instagramUserId: '1', username: 'u' }) };
    const svc = new InsightsService(model, {} as any, oauth, undefined, engine, new ThumbnailService());
    svc.fetcher = async url => {
      graphCalls.push(url);
      return url.includes(VIDEO)
        ? { status: 200, body: { media_type: 'VIDEO', media_url: 'https://video.cdninstagram.com/v.mp4', thumbnail_url: 'https://scontent.cdninstagram.com/cover.jpg' } }
        : { status: 200, body: { media_type: 'IMAGE', media_url: 'https://scontent-bom1-1.cdninstagram.com/p.jpg' } };
    };
    svc.downloader = async url => (downloads.push(url), jpeg);
    return svc;
  };
  const clean = () => {
    for (const f of fs.existsSync(THUMB_DIR) ? fs.readdirSync(THUMB_DIR) : []) if (f.startsWith('ig_179555') || f.startsWith('gone-meme_')) fs.rmSync(path.join(THUMB_DIR, f), { force: true });
    fs.rmSync(memeFile, { force: true });
  };
  after(clean);

  it('is the meme\'s own thumbnail when this server has the meme\'s picture (no call to Instagram)', async () => {
    clean();
    downloads = [];
    graphCalls = [];
    fs.writeFileSync(memeFile, jpeg);
    const file = await make(true).picture(MEDIA, 240);
    assert.equal(path.basename(file), 'gone-meme_v2_240.jpg');
    assert.deepEqual([downloads.length, graphCalls.length], [0, 0]);
  });

  it('otherwise Instagram\'s copy: fetched once, checked, kept, and made small', async () => {
    clean();
    downloads = [];
    graphCalls = [];
    const svc = make(false);
    const file = await svc.picture(MEDIA, 240);
    assert.equal(path.basename(file), `ig_${MEDIA}_240.jpg`);
    assert.ok(fs.statSync(file).size > 1000);
    assert.deepEqual(downloads, ['https://scontent-bom1-1.cdninstagram.com/p.jpg']);
    assert.match(graphCalls[0], new RegExp(`/${MEDIA}\\?fields=media_type,media_url,thumbnail_url&access_token=tok$`));
    await svc.picture(MEDIA, 360);
    assert.equal(downloads.length, 1, 'kept: a second size needs no new download');
  });

  it('a Reel shows its cover picture', async () => {
    downloads = [];
    graphCalls = [];
    await make(false).picture(VIDEO, 240);
    assert.deepEqual(downloads, ['https://scontent.cdninstagram.com/cover.jpg']);
  });

  it('refuses unknown posts, addresses that are not Instagram\'s, and things that are not pictures', async () => {
    clean();
    downloads = [];
    graphCalls = [];
    await assert.rejects(make(false).picture('17955599999999999', 240), NotFoundException);
    const evil = make(false);
    evil.fetcher = async () => ({ status: 200, body: { media_type: 'IMAGE', media_url: 'https://evil.example/p.jpg' } });
    await assert.rejects(evil.picture(MEDIA, 240), NotFoundException);
    assert.equal(downloads.length, 0, 'nothing downloaded from elsewhere');
    const html = make(false);
    html.downloader = async () => Buffer.from('<html>not a picture</html>');
    await assert.rejects(html.picture(MEDIA, 240), NotFoundException);
    assert.equal(fs.existsSync(path.join(THUMB_DIR, `ig_${MEDIA}_src.jpg`)), false, 'nothing kept');
  });
});
