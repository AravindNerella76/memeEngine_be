/**
 * The page logo: uploaded in Settings (kept in the database), drawn in its own shape, and placed per meme when the
 * owner chooses ("none" leaves it off). The database is a small fake that keeps one record.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { createCanvas } from '@napi-rs/canvas';
import { BadRequestException } from '@nestjs/common';
import { BrandLogoService } from '../services/brand-logo.service';
import { CanvasRendererService } from '../services/canvas-renderer.service';
import { MemeEngineService } from '../services/meme-engine.service';
import { LayoutEngineService } from '../services/layout-engine.service';
import { RegenerationService } from '../services/regeneration.service';
import { VisionCliRunner } from '../vision/vision-cli.runner';
import { defaultSettings } from '../design/settings';
import { designFromSettings } from '../design/render-style';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { TEST_ASSETS_ROOT } from '../security/path-guard';
import { validateDesign } from '../security/request-validation';

/** A wide yellow sticker with a transparent background, like a page-name logo. */
function wideLogo(w = 1260, h = 470): Buffer {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#FFD600';
  ctx.fillRect(20, 20, w - 40, h - 40);
  return c.toBuffer('image/png');
}

/** One-record stand-in for the brand_assets collection. */
function fakeModel() {
  let rec: any = null;
  const q = (v: () => any) => ({ select: () => q(v), lean: () => q(v), exec: async () => v() });
  return {
    get rec() {
      return rec;
    },
    findOne: () => q(() => rec && { ...rec, updatedAt: new Date('2026-12-03T10:00:00Z') }),
    updateOne: (_f: any, u: any) => ({ exec: async () => void (rec = { ...u.$set }) }),
    deleteOne: () => ({ exec: async () => void (rec = null) })
  };
}

describe('brand logo', () => {
  let renderer: CanvasRendererService;
  let engine: MemeEngineService;
  const asset = (f: string, i: number) => ({ id: `t${i}`, originalName: f, filename: f, path: path.join(TEST_ASSETS_ROOT, f), mimeType: 'image/jpeg', role: (i === 99 ? 'reaction_punchline' : 'subject_item') as any, orderIndex: i });
  const render = (design: Record<string, unknown> = {}) =>
    engine.previewManual({
      content: { topic: 't', statement: 'EVEN IF JESUS WAS TO COME ALIVE AGAIN', punchline: 'AH ELEVATION' },
      assets: { subjectImages: [asset('compare_col1.jpg', 0), asset('compare_col2.jpg', 1)], reactionImage: asset('compare_reaction.jpg', 99) },
      design: { ...designFromSettings(defaultSettings()), ...design } as any,
      layout: { memeType: 'trending_news' }
    });

  before(() => {
    setConfigForTests(loadConfig({}));
    renderer = new CanvasRendererService();
    renderer.registerFonts();
    const offline = new VisionCliRunner().useConfig({ ...loadConfig({}).vision, cliPath: null });
    engine = new MemeEngineService({} as any, new LayoutEngineService(), renderer, new RegenerationService(offline));
  });
  after(() => CanvasRendererService.useUploadedWatermark(null));

  it('saves an upload as a PNG, uses it, and goes back to the built-in logo on reset', async () => {
    const model = fakeModel();
    const svc = new BrandLogoService(model as any);
    const info = await svc.save(wideLogo());
    assert.deepEqual([info.source, info.width, info.height], ['uploaded', 1260, 470]);
    assert.equal(model.rec.data.subarray(1, 4).toString('ascii'), 'PNG');
    assert.equal((await svc.reset()).source, fs.existsSync(CanvasRendererService.watermarkPath) ? 'built-in' : 'none');
  });

  it('shrinks a huge logo and refuses a tiny one or something that is not a picture', async () => {
    const svc = new BrandLogoService(fakeModel() as any);
    const big = await svc.save(wideLogo(3200, 1200));
    assert.equal(big.width, 1600);
    await assert.rejects(svc.save(wideLogo(40, 20)), BadRequestException);
    await assert.rejects(svc.save(Buffer.from('not a picture')), BadRequestException);
  });

  it('loads the saved logo when the server starts', async () => {
    const model = fakeModel();
    await new BrandLogoService(model as any).save(wideLogo());
    CanvasRendererService.useUploadedWatermark(null);
    await new BrandLogoService(model as any).onModuleInit();
    const a = await render({ watermarkPosition: 'top-right' });
    CanvasRendererService.useUploadedWatermark(null);
    const b = await render({ watermarkPosition: 'top-right' });
    assert.notEqual(a.image, b.image, 'the uploaded logo, not the built-in one, was drawn');
  });

  it('a meme can choose its own place, or no logo at all', async () => {
    CanvasRendererService.useUploadedWatermark(wideLogo());
    const left = await render({ watermarkPosition: 'top-left' });
    const right = await render({ watermarkPosition: 'top-right' });
    const none = await render({ watermarkPosition: 'none' });
    assert.notEqual(left.image, right.image);
    assert.notEqual(none.image, right.image);
    const out = process.env.LOGO_PREVIEW_OUT;
    if (out) fs.writeFileSync(out, Buffer.from(right.image.split(',')[1], 'base64'));
  });

  it('only known places are accepted', () => {
    const errs: string[] = [];
    const e: any = { add: (m: string) => errs.push(m) };
    assert.equal(validateDesign({ watermarkPosition: 'top-right' }, e)?.watermarkPosition, 'top-right');
    validateDesign({ watermarkPosition: 'middle' }, e);
    assert.equal(errs.length, 1);
  });
});

describe('credit line of a quote', () => {
  const r = new CanvasRendererService();
  const on = defaultSettings().canvas.credit;
  it('takes a last "~" or "-" line, or the words after " ~ ", apart from the quote', () => {
    assert.deepEqual(r.splitCredit('LOUDER SCREAM\n\n~ BEN STOKES ON M.S DHONI', on), { body: 'LOUDER SCREAM', credit: '~ BEN STOKES ON M.S DHONI' });
    assert.deepEqual(r.splitCredit('GAVE UP HIS FEE\n- PRODUCER ANIL', on), { body: 'GAVE UP HIS FEE', credit: '- PRODUCER ANIL' });
    assert.deepEqual(r.splitCredit('LOUDER SCREAM ~ BEN STOKES', on), { body: 'LOUDER SCREAM', credit: '~ BEN STOKES' });
  });
  it('leaves a quote whole without a credit, or when the styling is off', () => {
    assert.equal(r.splitCredit('JUST A QUOTE - WITH A DASH', on).credit, null);
    assert.equal(r.splitCredit('~ ONLY A CREDIT', on).credit, null);
    assert.equal(r.splitCredit('QUOTE\n~ NAME', { ...on, enabled: false }).credit, null);
  });
  it('older memes keep their credit inside the quote', async () => {
    const { resolveRenderStyle, styleSnapshotFromSettings } = await import('../design/render-style');
    const snap = styleSnapshotFromSettings(defaultSettings());
    assert.equal(snap.rev, 5);
    assert.equal(resolveRenderStyle({ style: snap } as any).credit?.align, 'right');
    const old = { ...snap, rev: 4, canvas: { ...snap.canvas, credit: undefined } } as any;
    assert.equal(resolveRenderStyle({ style: old } as any).credit, null);
  });
});
