/**
 * Instagram insights without a database or network: grouping in the owner's time zone, "best hours" that one lucky post
 * cannot fake, suggested posting moments in a half-hour time zone, and reading Meta's answers (including the missing
 * insights permission and an expired connection).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bestHours, buildOverview, DEFAULT_HOURS, interactionsOf, InsightsService, localParts, MIN_POSTS_FOR_OWN_TIMES, nextSlots, smoothed } from '../services/insights.service';

const TZ = 'Asia/Kolkata';
/** A post published at a given India time on 2026-11-(day). */
const at = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 10, day, hour, minute) - 330 * 60_000);
const row = (publishedAt: Date, likes: number, extra: object = {}) => ({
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
    assert.match(String(o.top[0].thumbUrl), /\/thumb\?v=1&w=240$/);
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

  it('the access token is sent URL-encoded and never as part of the path', async () => {
    let seen = '';
    svc.fetcher = async url => ((seen = url), { status: 200, body: { like_count: 1, comments_count: 0 } });
    await svc.fetchMetrics('17900000000000007', 'a&b=c');
    assert.match(seen, /access_token=a%26b%3Dc/);
  });
});
