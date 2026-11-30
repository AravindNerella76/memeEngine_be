/**
 * "Try other reactions", tested offline with a fake meme store and a fake reaction library: previews are rendered in
 * memory (nothing saved), keeping one makes the next version with only the reaction picture changed, and every refusal
 * leaves nothing behind.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { loadImage } from '@napi-rs/canvas';
import { MemeEngineService } from '../services/meme-engine.service';
import { LayoutEngineService } from '../services/layout-engine.service';
import { CanvasRendererService } from '../services/canvas-renderer.service';
import { RegenerationService } from '../services/regeneration.service';
import { VisionCliRunner } from '../vision/vision-cli.runner';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { OUTPUT_ROOT, TEST_ASSETS_ROOT, UPLOADS_ROOT, isPathInside } from '../security/path-guard';

const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PIC_A = '11111111-1111-4111-8111-111111111111';
const PIC_B = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';

describe('engine: swap the reaction picture', () => {
  const asset = (f: string, i: number) => ({ id: `t${i}`, originalName: f, filename: f, path: path.join(TEST_ASSETS_ROOT, f), mimeType: 'image/jpeg', role: (i === 99 ? 'reaction_punchline' : 'subject_item') as any, orderIndex: i, label: i === 99 ? undefined : `LABEL ${i + 1}` });
  let engine: MemeEngineService;
  let doc: any;
  const materialized: string[] = [];
  const used: string[] = [];
  const library: any = {
    bytes: async (id: string) => {
      const file = id === PIC_A ? 'movie_reaction.jpg' : id === PIC_B ? 'news_reaction.jpg' : null;
      if (!file) throw new NotFoundException('That picture is no longer in the library.');
      return { data: fs.readFileSync(path.join(TEST_ASSETS_ROOT, file)), mime: 'image/jpeg', name: '' };
    },
    materialize: async (id: string, dir: string) => {
      const { data } = await library.bytes(id);
      const filename = `lib_${randomUUID()}.jpg`;
      const filePath = path.join(dir, filename);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(filePath, data);
      materialized.push(filePath);
      return { filePath, filename, mimeType: 'image/jpeg', category: id === PIC_A ? 'shocking' : 'sad' };
    },
    markUsed: async (id: string) => void used.push(id)
  };

  before(() => {
    setConfigForTests(loadConfig({}));
    const offline = new VisionCliRunner().useConfig({ ...loadConfig({}).vision, cliPath: null });
    const renderer = new CanvasRendererService();
    renderer.registerFonts();
    const model: any = { findOne: (q: { memeId: string }) => ({ exec: async () => (doc && doc.memeId === q.memeId ? doc : null) }) };
    engine = new MemeEngineService(model, new LayoutEngineService(), renderer, new RegenerationService(offline), undefined, undefined, undefined, undefined, library);
    doc = {
      memeId: ID,
      currentVersion: 1,
      content: { topic: 't', headline: 'NET WORTH OF CHIEF MINISTERS', punchline: 'Reaction swap', reactionContext: '* TELUGU PEOPLE' },
      design: { reactionFraming: { split: 'top' } },
      layout: { memeType: 'comparison' },
      assets: { subjectImages: [0, 1, 2].map(i => asset(['compare_col1.jpg', 'compare_col2.jpg', 'compare_col3.jpg'][i], i)), reactionImage: asset('compare_reaction.jpg', 99) },
      outputPaths: {},
      outputUrls: {},
      versions: [{ versionNumber: 1, instruction: 'Initial Generation', content: { punchline: 'Reaction swap' } }],
      toObject() {
        return JSON.parse(JSON.stringify({ ...this, toObject: undefined, save: undefined }));
      },
      async save() {
        return this;
      }
    };
  });

  after(() => {
    setConfigForTests(null);
    for (const f of fs.readdirSync(OUTPUT_ROOT)) if (f.startsWith(`meme_${ID}_`)) fs.rmSync(path.join(OUTPUT_ROOT, f), { force: true });
    for (const f of materialized) fs.rmSync(f, { force: true });
  });

  // other test files run at the same time and write their own outputs: only this meme's files are ours to count
  const ours = () => fs.readdirSync(OUTPUT_ROOT).filter(f => f.includes(ID)).length;

  it('previews several pictures side by side, small, in memory (nothing written, nothing saved)', async () => {
    const before = ours();
    const r = await engine.previewReactionChanges(ID, [PIC_A, PIC_B, GONE]);
    assert.equal(r.previews.length, 3);
    for (const p of r.previews.slice(0, 2)) {
      assert.match(String(p.image), /^data:image\/jpeg;base64,/);
      const img = await loadImage(Buffer.from(String(p.image).split(',')[1], 'base64'));
      assert.equal(img.width, 540, 'shrunk for choosing');
    }
    assert.equal(r.previews[2].image, null);
    assert.match(String(r.previews[2].error), /no longer in the library/);
    assert.notEqual(r.previews[0].image, r.previews[1].image, 'different pictures, different previews');
    assert.equal(ours(), before, 'no file written');
    assert.equal(materialized.length, 0, 'no library picture copied for a preview');
    assert.equal(doc.currentVersion, 1);
  });

  it('keeping one makes the next version: only the reaction changes, framing goes back to automatic', async () => {
    const v1 = JSON.parse(JSON.stringify(doc.versions[0]));
    const subjectsBefore = JSON.parse(JSON.stringify(doc.assets.subjectImages));
    const updated: any = await engine.applyReactionChange(ID, PIC_A, 1);
    assert.equal(updated.currentVersion, 2);
    assert.equal(updated.versions.length, 2);
    assert.deepEqual(updated.versions[0], v1, 'version 1 is untouched');
    const v2 = updated.versions[1];
    assert.equal(v2.interpreter, 'reaction_swap');
    assert.match(v2.appliedChanges[0], /"shocking" folder/);
    assert.equal(v2.imageChanges[0].slot, 0, 'slot 0 = the reaction panel');
    assert.equal(updated.content.punchline, 'Reaction swap', 'the punchline is never touched');
    assert.deepEqual(updated.assets.subjectImages.map((a: any) => a.filename), subjectsBefore.map((a: any) => a.filename));
    assert.ok(isPathInside(UPLOADS_ROOT, updated.assets.reactionImage.path), 'the picture is a file in the uploads folder');
    assert.equal(updated.assets.reactionImage.role, 'reaction_punchline');
    assert.equal(updated.design.reactionFraming, undefined, 'the old framing was for the old picture');
    assert.ok(fs.existsSync(updated.outputPaths.jpeg) && /_v2\.jpeg$/.test(updated.outputPaths.jpeg));
    assert.deepEqual(used, [PIC_A], 'the library counts the use');
  });

  it('refusals leave nothing behind: same picture again, an outdated page, a picture that is gone', async () => {
    const before = materialized.filter(f => fs.existsSync(f)).length;
    await assert.rejects(engine.applyReactionChange(ID, PIC_A, 2), UnprocessableEntityException);
    await assert.rejects(engine.applyReactionChange(ID, PIC_B, 1), ConflictException, 'the page showed version 1; the meme is at 2 now');
    await assert.rejects(engine.applyReactionChange(ID, GONE, 2), NotFoundException);
    assert.equal(materialized.filter(f => fs.existsSync(f)).length, before, 'the copied pictures of refused changes were removed');
    assert.equal(doc.currentVersion, 2);
  });

  it('two changes at once: one wins, the other is told to wait', async () => {
    const results = await Promise.allSettled([engine.applyReactionChange(ID, PIC_B), engine.applyReactionChange(ID, PIC_B)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.ok((results.find(r => r.status === 'rejected') as PromiseRejectedResult).reason instanceof ConflictException);
  });

  it('a picture sent in the chat goes in the same way, with the owner\'s frame choice; a refusal never deletes it', async () => {
    const file = path.join(UPLOADS_ROOT, `wa_swaptest_${randomUUID()}.jpg`);
    fs.copyFileSync(path.join(TEST_ASSETS_ROOT, 'movie_reaction.jpg'), file);
    materialized.push(file); // removed in after()
    const from = doc.currentVersion;
    const subjectsBefore = JSON.parse(JSON.stringify(doc.assets.subjectImages));
    const updated: any = await engine.applyReactionFile(ID, { filePath: file, mimeType: 'image/jpeg' }, { framing: { fit: 'whole' } });
    assert.equal(updated.currentVersion, from + 1);
    // (the engine stores the canonical path: on Windows the drive letter's case can differ, so compare the unique name)
    assert.equal(path.basename(updated.assets.reactionImage.path), path.basename(file), 'the chat\'s own file is used, not a copy');
    assert.deepEqual(updated.design.reactionFraming, { fit: 'whole' }, 'the frame the owner chose');
    assert.deepEqual(updated.assets.subjectImages.map((a: any) => a.filename), subjectsBefore.map((a: any) => a.filename), 'the subject pictures stay');
    assert.equal(updated.content.punchline, 'Reaction swap');
    const v = updated.versions[updated.versions.length - 1];
    assert.equal(v.interpreter, 'reaction_swap');
    assert.match(v.appliedChanges[0], /one you sent/);

    await assert.rejects(engine.applyReactionFile(ID, { filePath: file, mimeType: 'image/jpeg' }), UnprocessableEntityException, 'the same picture again');
    assert.ok(fs.existsSync(file), 'a refusal leaves the chat\'s file alone');
    assert.equal(doc.currentVersion, from + 1);
  });
});
