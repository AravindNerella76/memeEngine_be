/**
 * Ready-made page layouts (2026-11-29): the statement in its own band, one tall picture beside two stacked ones, two
 * reaction pictures side by side, one caption across each row of pairs, and the WhatsApp manual flow that offers them.
 */
import { describe, it, before, after } from 'node:test';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { LayoutEngineService } from '../services/layout-engine.service';
import { CanvasRendererService } from '../services/canvas-renderer.service';
import { layoutAndRender } from '../services/render-pipeline';
import { defaultSettings } from '../design/settings';
import { designFromSettings, layoutStyleFromDesign } from '../design/render-style';
import { PAGE_LAYOUTS, pageLayout, pageLayoutSummary, pairRows } from '../design/page-layouts';
import { MemeController } from '../controllers/meme.controller';
import { WhatsAppService } from '../services/whatsapp.service';
import { FormatLibraryService } from '../services/format-library.service';
import { loadConfig, setConfigForTests } from '../config/app-config';

const engine = new LayoutEngineService();
const style = () => layoutStyleFromDesign(designFromSettings(defaultSettings()));

describe('page layouts: geometry', () => {
  it('puts the statement in its own band between the pictures and the reaction', () => {
    const l = engine.calculateLayout({ memeType: 'trending_news', subjectCount: 3, hasStatement: true, statementBand: true, arrangementPreference: 'columns_3', reactionHeightRatio: 0.3, style: style() });
    const band = l.statementBandBox!;
    assert.ok(band, 'a band');
    assert.equal(band.y + band.height, l.reactionBox!.y, 'band sits right on the reaction');
    for (const s of l.subjectSlots) assert.ok(s.box.y + s.box.height <= band.y, 'pictures end above the band');
    assert.ok(l.statementOverlayBox!.y >= band.y && l.statementOverlayBox!.y + l.statementOverlayBox!.height <= band.y + band.height, 'text inside the band');
    const none = engine.calculateLayout({ memeType: 'trending_news', subjectCount: 3, hasStatement: false, statementBand: true, style: style() });
    assert.equal(none.statementBandBox, undefined, 'no statement, no band');
  });

  it('lays out one tall picture beside two stacked ones', () => {
    const grid = pageLayout('feature_band')!.layout(3).grid!;
    const l = engine.calculateLayout({ memeType: 'trending_news', subjectCount: 3, arrangementPreference: 'custom_grid', grid, hasHeader: false, style: style() });
    const [a, b, c] = l.subjectSlots.map(s => s.box);
    const sec = l.subjectSectionBox;
    assert.equal(a.x, 0);
    assert.equal(a.y, sec.y);
    assert.equal(a.height, sec.height, 'the tall one takes the whole height');
    assert.ok(a.width > sec.width / 2, 'and a little more than half the width');
    assert.equal(b.x, a.width);
    assert.equal(c.x, a.width);
    assert.equal(b.y + b.height, c.y, 'the two stack');
    assert.equal(c.y + c.height, sec.y + sec.height);
    assert.equal(b.x + b.width, sec.width);
    assert.ok(b.height > c.height, 'top one a little taller');
  });

  it('gives each row of pairs one caption across the row', () => {
    const l = engine.calculateLayout({ memeType: 'comparison', subjectCount: 5, arrangementPreference: 'custom_grid', grid: pairRows(5), rowCaptions: true, hasHeader: false, style: style() });
    const withCaption = l.subjectSlots.filter(s => s.labelBox);
    assert.deepEqual(withCaption.map(s => s.index), [0, 2, 4]);
    assert.deepEqual(withCaption.map(s => s.captionFrom), [[0, 1], [2, 3], [4]]);
    assert.ok(withCaption[0].labelBox!.width > 1000, 'across the row');
    assert.equal(withCaption[0].shadeBox!.width, 1080);
  });

  it('leaves room for two big caption lines on two pictures side by side (new memes only)', () => {
    const now = engine.calculateLayout({ memeType: 'trending_news', subjectCount: 2, arrangementPreference: 'side_by_side', hasHeader: false, style: style() });
    assert.ok(now.subjectSlots[0].labelBox!.height >= 120, `${now.subjectSlots[0].labelBox!.height}`);
    const old = engine.calculateLayout({ memeType: 'trending_news', subjectCount: 2, arrangementPreference: 'side_by_side', hasHeader: false, style: { ...style(), rev: 3 } });
    assert.equal(old.subjectSlots[0].labelBox!.height, 70, 'older memes keep their caption box');
  });

  it('every page layout is complete', () => {
    assert.equal(new Set(PAGE_LAYOUTS.map(p => p.id)).size, PAGE_LAYOUTS.length);
    for (const p of PAGE_LAYOUTS) {
      assert.ok(p.name && p.description);
      assert.ok(p.minSlots <= p.maxSlots && p.maxSlots <= 8);
      if (p.slots) assert.equal(p.slots, p.minSlots);
      assert.equal(p.layout(p.minSlots).preset, p.id);
    }
  });
});

describe('page layouts: a reaction size the owner chose', () => {
  const controller: any = new MemeController({} as any, {} as any, {} as any, {} as any, undefined);
  const resolve = (layout: any, n: number) => controller.resolveLayout(layout, n, true);

  it('wins over the layout\'s own size; without one the layout\'s size is used', async () => {
    const own = await resolve({ preset: 'three_band' }, 3);
    assert.equal(own.reactionHeightRatio, 0.3);
    const chosen = await resolve({ preset: 'three_band', reactionHeightRatio: 0.45 }, 3);
    assert.equal(chosen.reactionHeightRatio, 0.45);
    assert.equal(chosen.statementBand, true, 'everything else of the layout stays');
    const free = await resolve({ arrangement: 'auto', reactionHeightRatio: 0.28 }, 2);
    assert.equal(free.reactionHeightRatio, 0.28);
  });

  it('is told to the studio with each ready-made layout', () => {
    for (const p of PAGE_LAYOUTS) {
      const summary = pageLayoutSummary(p);
      assert.equal(summary.reactionHeightRatio, p.layout(p.slots || p.minSlots).reactionHeightRatio ?? null, p.id);
      assert.ok(!('layout' in summary), 'the layout function stays on the server');
    }
  });

  it('gives the reaction panel that share of the canvas', () => {
    for (const ratio of [0.25, 0.55]) {
      const l = engine.calculateLayout({ memeType: 'trending_news', subjectCount: 2, reactionHeightRatio: ratio, style: style() });
      assert.equal(l.reactionBox!.height, Math.round(l.canvasHeight * ratio));
      assert.ok(l.subjectSlots.every(s => s.box.y + s.box.height <= l.reactionBox!.y), 'pictures end above the reaction');
    }
  });
});

describe('page layouts: rendering', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const renderer = new CanvasRendererService();
  /** A noisy picture of one colour family (so it is a photo, not a flat card). */
  const photo = (name: string, rgb: [number, number, number]) => {
    const c = createCanvas(800, 600);
    const g = c.getContext('2d');
    for (let y = 0; y < 600; y += 20) for (let x = 0; x < 800; x += 20) {
      const d = ((x * 7 + y * 13) % 40) - 20;
      g.fillStyle = `rgb(${rgb.map(v => Math.max(0, Math.min(255, v + d))).join(',')})`;
      g.fillRect(x, y, 20, 20);
    }
    const p = path.join(tmp, name);
    fs.writeFileSync(p, c.toBuffer('image/png'));
    return p;
  };
  const asset = (p: string, i: number, label?: string): any => ({ id: `a${i}`, originalName: path.basename(p), filename: path.basename(p), path: p, mimeType: 'image/png', role: 'subject_item', orderIndex: i, label });
  let red: string, blue: string, green: string;
  before(() => {
    red = photo('red.png', [200, 40, 40]);
    blue = photo('blue.png', [40, 40, 200]);
    green = photo('green.png', [40, 170, 60]);
  });
  const pixel = async (buf: Buffer, x: number, y: number) => {
    const img = await loadImage(buf);
    const c = createCanvas(img.width, img.height);
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    return Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3));
  };
  const design = () => {
    const s = defaultSettings();
    s.canvas.watermark.enabled = false;
    return designFromSettings(s);
  };

  it('draws two reaction pictures side by side, and the statement on a solid band', async () => {
    const p = pageLayout('two_reactions')!;
    const { render, computed } = await layoutAndRender(
      engine, renderer, design(),
      { memeType: p.memeType, ...p.layout(2), statementBand: true },
      { topic: 't', statement: 'A STATEMENT', punchline: 'X' },
      { subjectImages: [asset(green, 0), asset(green, 1)], reactionImage: asset(red, 98), reactionImage2: asset(blue, 99) },
      { subjectAspectRatios: [0.75, 0.75], reactionAspectRatio: 4 / 3 },
      { formats: ['png'] }
    );
    const rb = computed.reactionBox!;
    const y = rb.y + 40;
    const [lr, , lb] = await pixel(render.pngBuffer, 100, y);
    const [rr, , rbl] = await pixel(render.pngBuffer, 980, y);
    assert.ok(lr > lb + 80, 'left is the first reaction');
    assert.ok(rbl > rr + 80, 'right is the second reaction');
    const band = computed.statementBandBox!;
    assert.deepEqual(await pixel(render.pngBuffer, 6, band.y + 4), [0, 0, 0], 'the band is the header colour');
  });

  it('a row caption uses the caption given in its row', async () => {
    const p = pageLayout('pair_rows')!;
    const { render } = await layoutAndRender(
      engine, renderer, design(),
      { memeType: p.memeType, ...p.layout(4) },
      { topic: 't', punchline: 'X' },
      { subjectImages: [asset(green, 0), asset(green, 1, 'ROW ONE'), asset(green, 2, 'ROW TWO'), asset(green, 3)], reactionImage: asset(red, 98) },
      { subjectAspectRatios: [1, 1, 1, 1], reactionAspectRatio: 4 / 3 },
      { formats: ['png'] }
    );
    assert.deepEqual(Object.keys(render.textFit).filter(k => k.startsWith('label')).sort(), ['label1', 'label3']);
  });
});

describe('page layouts: WhatsApp manual flow', () => {
  const PHONE = '911234567890';
  const last = (a: string[]) => a[a.length - 1];
  before(() => setConfigForTests(loadConfig({ WHATSAPP_ALLOWED_PHONE: PHONE } as any)));
  after(() => setConfigForTests(null));

  function fakeFormats(): any {
    const docs: any[] = [];
    const none = (v: any) => ({ lean: () => ({ exec: async () => v }) });
    return { docs, find: () => ({ sort: () => none(docs) }), findOne: () => none(null) };
  }

  function build() {
    const sent: string[] = [];
    const doc: any = { phoneNumber: PHONE, state: 'IDLE', mode: 'viral', manualSubjects: [], markModified() {}, async save() { return this; } };
    const matches = (q: any) => Object.entries(q).every(([k, v]) => k === 'phoneNumber' || (v === null ? doc[k] == null : doc[k] === v));
    const model: any = {
      findOne: async () => doc,
      create: async () => doc,
      updateOne: async (_q: any, upd: any) => Object.assign(doc, upd.$set || {}),
      findOneAndUpdate: async (q: any, upd: any) => {
        if (!matches(q)) return null;
        if (upd.$push) doc.manualSubjects.push(upd.$push.manualSubjects);
        if (upd.$set) Object.assign(doc, upd.$set);
        return doc;
      }
    };
    const formats = new FormatLibraryService(fakeFormats());
    let engineInput: any = null;
    const memeEngine: any = { generateMeme: async (i: any) => ((engineInput = i), { memeId: 'm1', outputUrls: { jpeg: '/output/m1.jpeg' }, content: i.content }) };
    const svc: any = new WhatsAppService(model, {} as any, {} as any, memeEngine, {} as any, formats);
    svc.sendTextMessage = async (_t: string, m: string) => (sent.push(m), true);
    svc.sendImageMessage = async (_t: string, _u: string, c?: string) => (sent.push('[image] ' + c), true);
    let n = 0;
    svc.downloadMedia = async () => ({ filePath: `/x/wa_${++n}.jpg`, filename: `wa_${n}.jpg`, mimeType: 'image/jpeg', width: 3000, height: 2000, convertedFrom: 'none' });
    const text = (body: string) => svc.handleUserMessage(PHONE, { type: 'text', text: { body } });
    const image = (caption = '') => svc.handleUserMessage(PHONE, { type: 'document', document: { id: '1', caption } });
    return { sent, doc, text, image, get engineInput() { return engineInput; } };
  }

  it('lists the page layouts after the built-in types', async () => {
    const t = build();
    await t.text('manual');
    const menu = last(t.sent);
    assert.ok(menu.includes('Page layouts'));
    PAGE_LAYOUTS.forEach((p, i) => assert.ok(menu.includes(`${6 + i}. *${p.name}*`), p.name));
  });

  it('three across with a band: asks headline and statement, renders with the band', async () => {
    const t = build();
    await t.text('manual');
    await t.text('6');
    assert.equal(t.doc.manualPresetId, 'three_band');
    assert.equal(t.doc.state, 'MANUAL_HEADLINE');
    await t.text('HEAD');
    assert.equal(t.doc.state, 'MANUAL_STATEMENT');
    await t.text('THE STATEMENT');
    assert.equal(t.doc.state, 'MANUAL_SUBJECTS');
    await t.image();
    await t.image();
    await t.image();
    assert.equal(t.doc.state, 'MANUAL_REACTION');
    assert.ok(t.doc.manualSubjectFit == null, 'wide pictures do not switch the layout to whole pictures');
    await t.image('PUNCH');
    const i = t.engineInput;
    assert.equal(i.layout.statementBand, true);
    assert.equal(i.layout.arrangement, 'columns_3');
    assert.equal(i.layout.preset, 'three_band');
    assert.equal(i.content.statement, 'THE STATEMENT');
  });

  it('two reactions: the first picture is the left one, the second the right one', async () => {
    const t = build();
    await t.text('manual');
    await t.text('8');
    assert.equal(t.doc.state, 'MANUAL_STATEMENT', 'no headline in this layout');
    await t.text('skip');
    await t.image();
    await t.image();
    assert.ok(last(t.sent).includes('2 reaction pictures'), last(t.sent));
    await t.image();
    assert.ok(last(t.sent).includes('Left reaction picture saved'));
    assert.equal(t.engineInput, null);
    await t.image('FAN BOY MOMENT');
    const i = t.engineInput;
    assert.ok(i, 'made the meme');
    assert.equal(i.assets.reactionImage.path, '/x/wa_3.jpg');
    assert.equal(i.assets.reactionImage2.path, '/x/wa_4.jpg');
    assert.equal(i.content.punchline, 'FAN BOY MOMENT');
  });

  it('pairs in rows: needs two pictures, captions go one per row', async () => {
    const t = build();
    await t.text('manual');
    await t.text('10');
    assert.equal(t.doc.state, 'MANUAL_SUBJECTS');
    assert.ok(last(t.sent).includes('in pairs'));
    await t.image('KASI');
    await t.text('done');
    assert.ok(last(t.sent).includes('at least *2*'));
    for (let k = 0; k < 5; k++) await t.image();
    await t.text('done');
    assert.equal(t.doc.state, 'MANUAL_REACTION');
    await t.text('labels ROW A | ROW B | ROW C');
    assert.deepEqual(t.doc.manualSubjects.map((s: any) => s.label), ['ROW A', undefined, 'ROW B', undefined, 'ROW C', undefined]);
    await t.image('PUNCH');
    const i = t.engineInput;
    assert.equal(i.layout.rowCaptions, true);
    assert.deepEqual(i.layout.grid.rows.map((r: any) => r.slots.length), [2, 2, 2]);
  });
});
