/**
 * The WhatsApp bot and Instagram post links: a pasted post link becomes the post's picture (with a note when only a
 * preview was available), every other link is downloaded as before.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { WhatsAppService } from '../services/whatsapp.service';
import { TEST_ASSETS_ROOT } from '../security/path-guard';

describe('WhatsApp: a pasted Instagram post link', () => {
  const jpeg = fs.readFileSync(path.join(TEST_ASSETS_ROOT, 'compare_reaction.jpg'));
  const asked: string[] = [];
  const links: any = {
    fetchPicture: async (url: string) => (asked.push(url), { buffer: jpeg, note: 'Instagram only shared a smaller preview of this post (it may be cropped). For the whole picture, send a screenshot of the post.' })
  };
  const svc: any = new WhatsAppService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, undefined, undefined, links);
  const written: string[] = [];
  after(() => written.forEach(f => fs.rmSync(f, { force: true })));

  it('becomes the post\'s picture, stored like any picture the person sends, with the note for the chat', async () => {
    const got = await svc.downloadImageFromUrl('https://www.instagram.com/p/DAbc123xyz_/?igsh=abc');
    written.push(got.filePath);
    assert.deepEqual(asked, ['https://www.instagram.com/p/DAbc123xyz_/?igsh=abc']);
    assert.ok(fs.existsSync(got.filePath));
    assert.equal(got.mimeType, 'image/jpeg');
    assert.match(String(got.note), /^📸 Instagram only shared a smaller preview/);
  });

  it('a link that is not an Instagram post is downloaded as before (the link service is not asked)', async () => {
    asked.length = 0;
    await assert.rejects(svc.downloadImageFromUrl('http://127.0.0.1:9/picture.jpg'));
    assert.deepEqual(asked, []);
  });

  it('when the post\'s picture is not available, the reason reaches the person', async () => {
    const failing: any = {
      fetchPicture: async () => {
        throw new Error('Instagram did not share the picture of this post. Take a screenshot of the post and send that instead.');
      }
    };
    const sad: any = new WhatsAppService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, undefined, undefined, failing);
    await assert.rejects(sad.downloadImageFromUrl('instagram.com/reel/C9xYzab12/'), /screenshot/);
  });
});
