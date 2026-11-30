/**
 * INTEGRATION (scratch MongoDB only; skipped unless MONGO_TEST_URI is set): the post planner against a real database,
 * with a fake Instagram. What matters: a due post is posted exactly once (even by two servers at once), temporary
 * failures are retried and then given up, a post interrupted mid-publish is never retried by itself.
 *   MONGO_TEST_URI=mongodb://127.0.0.1:27999/meme_test npm run test:integration
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Meme, MemeSchema } from '../schemas/meme.schema';
import { ScheduledPost, ScheduledPostSchema } from '../schemas/scheduled-post.schema';
import { MAX_ATTEMPTS, PostSchedulerService, STUCK_AFTER_MS } from '../services/post-scheduler.service';
import { InstagramApiError } from '../services/instagram-publisher.service';

const URI = process.env.MONGO_TEST_URI;
const skip = URI ? false : 'set MONGO_TEST_URI to a scratch database to run integration tests';

describe('post planner (integration)', { skip }, () => {
  let posts: mongoose.Model<any>;
  let memes: mongoose.Model<any>;
  let calls: Array<{ memeId: string; version: number; caption: string }>;
  let behaviour: (memeId: string) => Promise<any>;
  const publisher: any = {
    publishMeme: async (memeId: string, version: number, caption: string) => {
      calls.push({ memeId, version, caption });
      return behaviour(memeId);
    }
  };
  const pushes: any[] = [];
  const push: any = { send: async (kind: string, msg: any) => (pushes.push({ kind, msg }), { sent: 1, removed: 0, failed: 0 }) };
  const ok = async () => ({ success: true, mediaId: '17900000000000001', permalink: 'https://instagram.test/p/abc', publishedAt: new Date(), username: 'u', instagramUserId: '1', versionNumber: 1 });
  const service = () => new PostSchedulerService(posts as any, memes as any, publisher, undefined, push, undefined);
  const memeIds: string[] = [];

  async function makeMeme(): Promise<string> {
    const memeId = randomUUID();
    memeIds.push(memeId);
    await memes.create({
      memeId,
      currentVersion: 2,
      content: { topic: 'Planner test', headline: 'HEAD', punchline: 'Plan it' },
      assets: { subjectImages: [] },
      design: {},
      layout: { memeType: 'trending_news' },
      outputPaths: { png: '/nowhere.png', jpeg: '/nowhere.jpeg' },
      outputUrls: { png: '/output/x.png', jpeg: '/output/x.jpeg' },
      versions: [1, 2].map(n => ({ versionNumber: n, design: {}, layout: { memeType: 'trending_news' }, content: { topic: 't', punchline: `v${n}` }, outputPaths: { png: '/nowhere.png', jpeg: '/nowhere.jpeg' }, outputUrls: { png: '/o.png', jpeg: '/o.jpeg' } }))
    });
    return memeId;
  }
  const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);

  before(async () => {
    await mongoose.connect(URI as string);
    posts = mongoose.models[ScheduledPost.name] || mongoose.model(ScheduledPost.name, ScheduledPostSchema);
    memes = mongoose.models[Meme.name] || mongoose.model(Meme.name, MemeSchema);
    await posts.syncIndexes();
  });

  beforeEach(async () => {
    calls = [];
    pushes.length = 0;
    behaviour = ok;
    await posts.deleteMany({});
  });

  after(async () => {
    await posts.deleteMany({});
    await memes.deleteMany({ memeId: { $in: memeIds } });
    await mongoose.disconnect();
  });

  it('plans the current version by default, and refuses planning the same version twice', async () => {
    const memeId = await makeMeme();
    const svc = service();
    const { post } = await svc.create({ memeId, caption: 'First', scheduledFor: inMinutes(60), kind: 'image', force: false });
    assert.equal(post.versionNumber, 2, 'the version current when it was planned');
    assert.equal(post.status, 'scheduled');
    assert.equal(post.meme?.punchline, 'Plan it');
    assert.match(post.meme!.thumbUrl, new RegExp(`/api/memes/${memeId}/thumb\\?v=2`));
    await assert.rejects(svc.create({ memeId, caption: 'Again', scheduledFor: inMinutes(90), kind: 'image', force: false }), ConflictException);
    // another version of the same meme is a different post
    const other = await svc.create({ memeId, versionNumber: 1, caption: 'Older', scheduledFor: inMinutes(90), kind: 'image', force: false });
    assert.equal(other.post.versionNumber, 1);
    await assert.rejects(svc.create({ memeId, versionNumber: 7, caption: 'x', scheduledFor: inMinutes(90), kind: 'image', force: false }), NotFoundException);
    await assert.rejects(svc.create({ memeId: randomUUID(), caption: 'x', scheduledFor: inMinutes(90), kind: 'image', force: false }), NotFoundException);
  });

  it('a Reel can only be planned once its video exists', async () => {
    const memeId = await makeMeme();
    await assert.rejects(service().create({ memeId, caption: 'Reel', scheduledFor: inMinutes(60), kind: 'reel', force: false }), BadRequestException);
  });

  it('posts what is due, leaves the rest, and tells the devices', async () => {
    const memeId = await makeMeme();
    const svc = service();
    const due = (await svc.create({ memeId, caption: 'Due now', scheduledFor: inMinutes(5), kind: 'image', force: false })).post;
    const later = (await svc.create({ memeId, versionNumber: 1, caption: 'Later', scheduledFor: inMinutes(120), kind: 'image', force: false })).post;
    assert.equal(await svc.tick(inMinutes(10)), 1);
    const after1 = await svc.get(due.postId);
    assert.equal(after1.status, 'published');
    assert.equal(after1.permalink, 'https://instagram.test/p/abc');
    assert.ok(after1.history.some(h => h.event === 'published'));
    assert.equal((await svc.get(later.postId)).status, 'scheduled');
    assert.deepEqual(calls, [{ memeId, version: 2, caption: 'Due now' }]);
    assert.equal(pushes[0].msg.title, 'Your planned post is on Instagram');
    assert.equal(pushes[0].msg.url, `/meme/${memeId}`);
  });

  it('two servers ticking at the same moment still post each due post exactly once', async () => {
    const memeId = await makeMeme();
    const a = service();
    const b = service();
    await a.create({ memeId, caption: 'One', scheduledFor: inMinutes(2), kind: 'image', force: false });
    await a.create({ memeId, versionNumber: 1, caption: 'Two', scheduledFor: inMinutes(3), kind: 'image', force: false });
    behaviour = async () => (await new Promise(r => setTimeout(r, 30)), ok());
    await Promise.all([a.tick(inMinutes(10)), b.tick(inMinutes(10)), a.tick(inMinutes(10))]);
    assert.equal(calls.length, 2, `published ${calls.length} times`);
    assert.deepEqual(calls.map(c => c.caption).sort(), ['One', 'Two']);
  });

  it('a temporary failure is tried again later, then given up after the last try', async () => {
    const memeId = await makeMeme();
    const svc = service();
    const { post } = await svc.create({ memeId, caption: 'Flaky', scheduledFor: inMinutes(2), kind: 'image', force: false });
    behaviour = async () => {
      throw new InstagramApiError('Meta Graph API error: Please retry your request later.', true, 2);
    };
    await svc.tick(inMinutes(5));
    let p = await svc.get(post.postId);
    assert.equal(p.status, 'scheduled', 'back in the queue');
    assert.equal(p.attempts, 1);
    assert.match(p.lastError, /retry/);
    assert.ok(new Date(p.scheduledFor).getTime() > Date.now() + 4 * 60_000, 'with a later time');
    assert.equal(p.originalFor, post.originalFor, 'the chosen time is remembered');
    for (let i = 1; i < MAX_ATTEMPTS; i++) await svc.tick(inMinutes(60 * (i + 1)));
    p = await svc.get(post.postId);
    assert.equal(p.status, 'failed');
    assert.equal(p.attempts, MAX_ATTEMPTS);
    assert.equal(calls.length, MAX_ATTEMPTS);
    const last = pushes[pushes.length - 1];
    assert.equal(last.msg.title, 'A planned post could not be posted');
    assert.equal(last.msg.requireInteraction, true);
  });

  it('a permanent failure stops at once with the reason', async () => {
    const memeId = await makeMeme();
    const svc = service();
    const { post } = await svc.create({ memeId, caption: 'Bad', scheduledFor: inMinutes(2), kind: 'image', force: false });
    behaviour = async () => {
      throw new BadRequestException('No connected Instagram account found. Please connect your account in Settings first.');
    };
    await svc.tick(inMinutes(5));
    const p = await svc.get(post.postId);
    assert.equal(p.status, 'failed');
    assert.equal(p.attempts, 1);
    assert.match(p.lastError, /No connected Instagram account/);
  });

  it('a post whose meme was deleted is cancelled, not failed', async () => {
    const memeId = await makeMeme();
    const svc = service();
    const { post } = await svc.create({ memeId, caption: 'Gone', scheduledFor: inMinutes(2), kind: 'image', force: false });
    behaviour = async () => {
      throw new NotFoundException(`Meme ${memeId} not found.`);
    };
    await svc.tick(inMinutes(5));
    assert.equal((await svc.get(post.postId)).status, 'cancelled');
  });

  it('a post left "publishing" by a stopped server is reported, never retried by itself', async () => {
    const memeId = await makeMeme();
    const svc = service();
    const { post } = await svc.create({ memeId, caption: 'Interrupted', scheduledFor: inMinutes(2), kind: 'image', force: false });
    await posts.updateOne({ postId: post.postId }, { $set: { status: 'publishing', claimedAt: new Date(Date.now() - STUCK_AFTER_MS - 60_000), attempts: 1 } });
    await svc.tick(new Date());
    const p = await svc.get(post.postId);
    assert.equal(p.status, 'failed');
    assert.match(p.lastError, /server stopped/);
    assert.equal(calls.length, 0, 'not posted again: Instagram may already have it');
    // the owner checked Instagram and says try again
    await svc.publishNow(post.postId);
    await svc.tick(inMinutes(1));
    assert.equal((await svc.get(post.postId)).status, 'published');
  });

  it('changes and cancellation follow the post\'s state', async () => {
    const memeId = await makeMeme();
    const svc = service();
    const { post } = await svc.create({ memeId, caption: 'Edit me', scheduledFor: inMinutes(60), kind: 'image', force: false });
    const edited = await svc.update(post.postId, { caption: 'Edited', scheduledFor: inMinutes(90) });
    assert.equal(edited.caption, 'Edited');
    assert.equal(edited.originalFor, edited.scheduledFor);
    assert.equal((await svc.cancel(post.postId)).cancelled, true);
    await assert.rejects(svc.cancel(post.postId), /cancelled/);
    await assert.rejects(svc.update(post.postId, { caption: 'x' }), ConflictException);
    // a new time plans a cancelled post again
    assert.equal((await svc.update(post.postId, { scheduledFor: inMinutes(30) })).status, 'scheduled');
    await svc.publishNow(post.postId);
    await svc.tick(inMinutes(1));
    await assert.rejects(svc.update(post.postId, { caption: 'too late' }), /already on Instagram/);
    await assert.rejects(svc.cancel(randomUUID()), NotFoundException);
  });

  it('lists a time range with counts per status', async () => {
    const memeId = await makeMeme();
    const svc = service();
    await svc.create({ memeId, caption: 'A', scheduledFor: inMinutes(60), kind: 'image', force: false });
    await svc.create({ memeId, versionNumber: 1, caption: 'B', scheduledFor: inMinutes(60 * 24 * 10), kind: 'image', force: false });
    const r = await svc.list({ from: new Date(), to: inMinutes(60 * 24), limit: 200 });
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].caption, 'A');
    assert.equal(r.counts.scheduled, 2);
    assert.deepEqual(r.warnings, [], 'no account service in this test: nothing to warn about');
    const d = await svc.describe();
    assert.equal(d.scheduled, 2);
    assert.ok(d.next);
  });
});
