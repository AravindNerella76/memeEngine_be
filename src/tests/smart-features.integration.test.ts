/**
 * INTEGRATION (scratch MongoDB only; skipped unless MONGO_TEST_URI is set): smart reactions and Instagram insights
 * against a real database, with a fake AI and a fake Instagram.
 *   MONGO_TEST_URI=mongodb://127.0.0.1:27999/meme_test npm run test:integration
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { ServiceUnavailableException } from '@nestjs/common';
import { ReactionImage, ReactionImageSchema } from '../schemas/reaction-image.schema';
import { Meme, MemeSchema } from '../schemas/meme.schema';
import { MediaInsight, MediaInsightSchema } from '../schemas/media-insight.schema';
import { ReactionLibraryService } from '../services/reaction-library.service';
import { ReactionIntelligenceService } from '../services/reaction-intelligence.service';
import { InsightsService } from '../services/insights.service';
import { VisionOutputError } from '../vision/vision-cli.runner';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { TEST_ASSETS_ROOT } from '../security/path-guard';

const URI = process.env.MONGO_TEST_URI;
const skip = URI ? false : 'set MONGO_TEST_URI to a scratch database to run integration tests';
const TAG = 'smarttest';
const photo = (f: string) => fs.readFileSync(path.join(TEST_ASSETS_ROOT, f));

/** A vision runner that answers from a script instead of a model. */
function fakeRunner() {
  const r: any = {
    configured: true,
    answer: (_task: any): unknown => ({}),
    calls: [] as any[],
    isConfigured: () => r.configured,
    runJsonTask: async (task: any) => {
      r.calls.push(task.purpose);
      const json = r.answer(task);
      if (json instanceof Error) throw json;
      return { value: task.validate(json, JSON.stringify(json)), calls: [] };
    }
  };
  return r;
}

describe('smart reactions and insights (integration)', { skip }, () => {
  let reactions: mongoose.Model<any>;
  let memes: mongoose.Model<any>;
  let insights: mongoose.Model<any>;
  let lib: ReactionLibraryService;
  let smart: ReactionIntelligenceService;
  let runner: any;
  const ids: Record<string, string> = {};
  const memeIds: string[] = [];

  before(async () => {
    setConfigForTests(loadConfig({}));
    await mongoose.connect(URI as string);
    reactions = mongoose.models[ReactionImage.name] || mongoose.model(ReactionImage.name, ReactionImageSchema);
    memes = mongoose.models[Meme.name] || mongoose.model(Meme.name, MemeSchema);
    insights = mongoose.models[MediaInsight.name] || mongoose.model(MediaInsight.name, MediaInsightSchema);
    await reactions.deleteMany({ category: new RegExp(`^${TAG}`) });
    await insights.deleteMany({});
    lib = new ReactionLibraryService(reactions as any);
    runner = fakeRunner();
    smart = new ReactionIntelligenceService(reactions as any, lib, runner);
    smart.makeCode = () => 'ACDEF3';
    const files: Array<[string, string]> = [
      ['shock1', 'movie_reaction.jpg'],
      ['shock2', 'news_reaction.jpg'],
      ['sad1', 'facts_reaction.jpg'],
      ['sad2', 'compare_reaction.jpg'],
      ['laugh1', 'stacked_reaction.jpg']
    ];
    for (const [key, file] of files) {
      const folder = key.startsWith('shock') ? 'shocking' : key.startsWith('sad') ? 'sad' : 'bramhi laughing';
      ids[key] = (await lib.add({ buffer: photo(file), originalName: file, category: `${TAG} ${folder}` })).image.imageId;
    }
  });

  after(async () => {
    setConfigForTests(null);
    await reactions.deleteMany({ category: new RegExp(`^${TAG}`) });
    await memes.deleteMany({ memeId: { $in: memeIds } });
    await insights.deleteMany({});
    await mongoose.disconnect();
  });

  it('stores the fingerprint of the stored bytes next to the one of the file as sent', async () => {
    const doc: any = await reactions.findOne({ imageId: ids.shock1 }).lean();
    assert.match(doc.fileSha256, /^[a-f0-9]{64}$/);
    assert.equal(doc.autoTags, null, 'not tagged yet');
  });

  it('auto-tagging needs the AI, and says so', async () => {
    runner.configured = false;
    await assert.rejects(smart.startTagging({ onlyUntagged: true }), ServiceUnavailableException);
    runner.configured = true;
  });

  it('tags the untagged pictures in the background, never touching the owner\'s own tags', async () => {
    await lib.update(ids.sad1, { tags: ['owner tag'] });
    runner.answer = (task: any) => (task.purpose === 'reaction_tagging' ? { code: 'ACDEF3', moods: ['shocked', 'scared'], keywords: ['phone call'], text: 'WHAT' } : {});
    const started = await smart.startTagging({ onlyUntagged: true });
    assert.equal(started.started, true);
    for (let i = 0; i < 100 && smart.status().running; i++) await new Promise(r => setTimeout(r, 20));
    const st = smart.status();
    assert.equal(st.running, false);
    assert.ok(st.tagged >= 5, `tagged ${st.tagged}`);
    const sad1: any = await reactions.findOne({ imageId: ids.sad1 }).lean();
    assert.deepEqual(sad1.tags, ['owner tag']);
    assert.deepEqual(sad1.autoTags.moods, ['shocked', 'scared']);
    // the AI's words are searchable
    const found = await lib.list({ category: undefined, search: 'phone call', sort: 'newest', limit: 48, skip: 0 });
    assert.ok(found.items.some(i => i.imageId === ids.sad1));
    assert.deepEqual(found.items.find(i => i.imageId === ids.sad1)?.autoTags, { moods: ['shocked', 'scared'], keywords: ['phone call'], text: 'WHAT' });
    // a second run finds nothing left to do
    assert.equal((await smart.startTagging({ onlyUntagged: true })).started, false);
  });

  it('a picture the model did not really look at is not tagged', async () => {
    await reactions.updateOne({ imageId: ids.laugh1 }, { $set: { autoTags: null } });
    runner.answer = () => ({ code: 'WRONG1', moods: ['laughing'] });
    await assert.rejects(smart.tagOne(ids.laugh1), VisionOutputError);
    assert.equal(((await reactions.findOne({ imageId: ids.laugh1 }).lean()) as any).autoTags, null);
  });

  it('suggests from the AI\'s choice of folders and moods, ignoring folders that do not exist', async () => {
    runner.answer = (task: any) => {
      assert.equal(task.purpose, 'reaction_suggestion');
      assert.match(task.prompt, new RegExp(`${TAG} sad \\| 2`));
      return { folders: [{ name: 'made up folder', why: 'x' }, { name: `${TAG.toUpperCase()} SAD`, why: 'it is a sad punchline' }], moods: ['sad', 'happy-ish'] };
    };
    const r = await smart.suggest({ punchline: 'Papam vadu', limit: 4, excludeIds: [] });
    assert.equal(r.interpreter, 'ai');
    assert.deepEqual(r.folders, [{ category: `${TAG} sad`, why: 'it is a sad punchline' }]);
    assert.deepEqual(r.moods, ['sad']);
    assert.equal(r.items[0].category, `${TAG} sad`);
    assert.ok(r.items[0].why.includes(`"${TAG} sad" folder`));
  });

  it('when the AI fails, the punchline\'s own words still find the right folder', async () => {
    runner.answer = () => new VisionOutputError('nonsense');
    const r = await smart.suggest({ punchline: 'అయ్యో what is this 😱', limit: 3, excludeIds: [ids.shock2] });
    assert.equal(r.interpreter, 'keyword');
    assert.match(String(r.note), /words of the punchline/);
    assert.ok(r.moods.includes('shocked'));
    assert.equal(r.folders[0].category, `${TAG} shocking`);
    assert.ok(r.items.length >= 1);
    assert.ok(!r.items.some(i => i.imageId === ids.shock2), 'a picture the owner set aside is not offered again');
  });

  it('insights: fetches numbers for published posts, recognises the reaction folder, and builds the overview', async () => {
    const libDoc: any = await reactions.findOne({ imageId: ids.shock1 }).lean();
    const mk = async (memeType: string, publishedAt: Date, mediaId: string, reel?: string) => {
      const memeId = randomUUID();
      memeIds.push(memeId);
      const pub = { status: 'published', instagramMediaId: mediaId, permalink: `https://instagram.test/p/${mediaId}`, publishedAt, caption: 'Punch #memes #telugu' };
      await memes.create({
        memeId,
        currentVersion: 1,
        content: { topic: 't', headline: 'HEAD', punchline: 'Punch' },
        assets: { subjectImages: [], reactionImage: { id: 'r', originalName: 'r', filename: 'r.jpg', path: '/nowhere/r.jpg', mimeType: 'image/jpeg', role: 'reaction_punchline', orderIndex: 99, sha256: libDoc.fileSha256 } },
        design: {},
        layout: { memeType },
        outputPaths: { png: '/x.png', jpeg: '/x.jpeg' },
        outputUrls: { png: '/o.png', jpeg: '/o.jpeg' },
        instagramPublish: pub,
        versions: [{ versionNumber: 1, design: {}, layout: { memeType }, content: { topic: 't', punchline: 'Punch' }, outputPaths: { png: '/x.png', jpeg: '/x.jpeg' }, outputUrls: { png: '/o.png', jpeg: '/o.jpeg' }, instagramPublish: pub, ...(reel ? { instagramReel: { ...pub, instagramMediaId: reel, kind: 'reel' } } : {}) }]
      });
    };
    const now = Date.now();
    await mk('comparison', new Date(now - 2 * 86_400_000), '17800000000000001', '17800000000000009');
    await mk('trending_news', new Date(now - 3 * 86_400_000), '17800000000000002');

    const svc = new InsightsService(insights as any, memes as any, { getDecryptedTokenForPublishing: async () => ({ accessToken: 'tok', instagramUserId: '1', username: 'u' }) } as any, reactions as any);
    svc.pauseMs = 0;
    const seen: string[] = [];
    svc.fetcher = async url => {
      seen.push(url);
      const id = /v21\.0\/(\d+)/.exec(url)![1];
      if (url.includes('fields=')) return { status: 200, body: { like_count: id.endsWith('1') ? 300 : id.endsWith('9') ? 900 : 100, comments_count: 5 } };
      return { status: 403, body: { error: { code: 10, message: 'permission' } } };
    };
    const r = await svc.refresh();
    assert.equal(r.checked, 3, 'two pictures and one Reel');
    assert.equal(r.updated, 3);
    assert.equal(r.problem, null);
    const stored: any = await insights.findOne({ mediaId: '17800000000000001' }).lean();
    assert.equal(stored.memeType, 'comparison');
    assert.equal(stored.reactionCategory, `${TAG} shocking`, 'recognised by the stored bytes\' fingerprint');
    assert.equal(stored.hashtagCount, 2);
    assert.equal(stored.insightsError, 'permission');
    assert.equal(((await insights.findOne({ mediaId: '17800000000000009' }).lean()) as any).kind, 'reel');

    // fresh numbers are not asked for again, unless forced
    seen.length = 0;
    assert.equal((await svc.refresh()).checked, 0);
    assert.equal(seen.length, 0);
    assert.equal((await svc.refresh({ force: true })).checked, 3);

    const o = await svc.overview('Asia/Kolkata', 30);
    assert.equal(o.totals.posts, 3);
    assert.equal(o.totals.likes, 1300);
    assert.equal(o.needsInsightsPermission, true);
    assert.equal(o.top[0].interactions, 905);
    assert.equal(o.byKind.find(b => b.key === 'reel')?.avgInteractions, 905);

    // an expired connection stops the run with a clear message
    svc.fetcher = async () => ({ status: 400, body: { error: { code: 190, message: 'expired' } } });
    const bad = await svc.refresh({ force: true });
    assert.match(String(bad.problem), /Reconnect Instagram/);
    assert.equal(bad.updated, 0);
  });
});
