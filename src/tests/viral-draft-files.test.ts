/**
 * An analysis draft deletes its reference file when it expires or is pushed out, but only a file it owns. The WhatsApp
 * chat keeps its screenshot for Retry and for a picture sent for a missing slot: a draft made from it (keepFile) must
 * leave that file alone, or the chat could never finish the meme after 30 minutes. The analyzer is a fake.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { ViralAdaptationService } from '../services/viral-adaptation.service';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { UPLOADS_ROOT } from '../security/path-guard';

const DIR = path.join(UPLOADS_ROOT, `test-drafts-${randomUUID()}`);

function analysis() {
  return { header: { text: '' }, overlayText: { statement: '', attribution: '', bulletPoints: [] }, slots: [], summary: '', memeFormat: 'single_panel' };
}

function build() {
  const analyzer: any = { analyzeReference: async () => ({ analysis: analysis() }) };
  return new ViralAdaptationService(analyzer, {} as any, {} as any, {} as any, {} as any, {} as any) as any;
}

function file(): { path: string; filename: string; originalName: string; mimeType: string } {
  const p = path.join(DIR, `ref_${randomUUID()}.jpg`);
  fs.writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return { path: p, filename: path.basename(p), originalName: 'ref.jpg', mimeType: 'image/jpeg' };
}

/** Ages every draft past its 30 minutes and lets the service tidy up. */
function expireAll(svc: any) {
  for (const d of svc.drafts.values()) d.createdAt -= 31 * 60 * 1000;
  svc.purgeDrafts();
}

describe('analysis drafts and their reference files', () => {
  before(() => {
    setConfigForTests(loadConfig({}));
    fs.mkdirSync(DIR, { recursive: true });
  });
  after(() => {
    setConfigForTests(null);
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  it('an expired draft deletes a reference it owns (the studio upload), as before', async () => {
    const svc = build();
    const ref = file();
    const d = await svc.analyzeDraft(ref);
    assert.ok(svc.drafts.has(d.draftId));
    expireAll(svc);
    assert.equal(svc.drafts.size, 0);
    assert.equal(fs.existsSync(ref.path), false);
  });

  it('an expired draft leaves a kept reference (the WhatsApp chat\'s screenshot) on disk', async () => {
    const svc = build();
    const ref = file();
    await svc.analyzeDraft(ref, { keepFile: true });
    expireAll(svc);
    assert.equal(svc.drafts.size, 0, 'the draft itself is gone');
    assert.equal(fs.existsSync(ref.path), true, 'the chat can analyse it again on Retry');
  });

  it('a kept reference also survives being pushed out by newer drafts', async () => {
    const svc = build();
    const kept = file();
    const owned = file();
    const k = await svc.analyzeDraft(kept, { keepFile: true });
    const o = await svc.analyzeDraft(owned);
    for (let i = 0; i < 5; i++) await svc.analyzeDraft(file());
    assert.equal(svc.drafts.has(k.draftId), false, 'the oldest drafts were pushed out');
    assert.equal(svc.drafts.has(o.draftId), false);
    assert.equal(fs.existsSync(kept.path), true, 'the kept screenshot is still there');
    assert.equal(fs.existsSync(owned.path), false, 'an owned upload is tidied as before');
  });
});
