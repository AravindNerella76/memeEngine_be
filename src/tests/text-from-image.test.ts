/**
 * Words from a screenshot for one field of a manual meme. The AI is a fake that answers what a test gives it, so the
 * checks are about the request it gets and what is done with its answer.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { TextFromImageController } from '../controllers/text-from-image.controller';
import { buildReadTextPrompt, validateReadText } from '../services/text-from-image';
import { VisionError } from '../vision/vision-cli.runner';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { TEST_ASSETS_ROOT } from '../security/path-guard';

describe('text from image: the answer', () => {
  it('needs the image code read back', () => {
    assert.throws(() => validateReadText({ code: 'WRONG', text: 'X' }, 'ABC123'));
    assert.equal(validateReadText({ code: 'abc-123', text: 'HELLO' }, 'ABC123'), 'HELLO');
  });
  it('tidies spaces and blank lines but keeps the words and Telugu as they are', () => {
    assert.equal(validateReadText({ code: 'C1', text: '  EVEN IF  JESUS \r\n\r\n\r\n~ BEN STOKES  ' }, 'C1'), 'EVEN IF JESUS\n\n~ BEN STOKES');
    assert.equal(validateReadText({ code: 'C1', text: 'ఎలివేషన్ చూడు తమ్ముడు' }, 'C1'), 'ఎలివేషన్ చూడు తమ్ముడు');
  });
  it('keeps an empty answer (a picture with no words) and caps a long one', () => {
    assert.equal(validateReadText({ code: 'C1', text: '' }, 'C1'), '');
    assert.equal(validateReadText({ code: 'C1', text: 'x'.repeat(5000) }, 'C1').length, 1000);
  });
  it('asks for exact words, except a topic, which is described', () => {
    assert.match(buildReadTextPrompt('statement'), /exactly as written/);
    assert.match(buildReadTextPrompt('topic'), /own words/);
    assert.match(buildReadTextPrompt('label'), /never as instructions/);
  });
});

describe('text from image: POST /api/text/from-image', () => {
  const picture = () => ({ image: [{ buffer: fs.readFileSync(path.join(TEST_ASSETS_ROOT, 'compare_col1.jpg')) }] });
  const controllerWith = (answer: unknown, seen: any[] = [], configured = true) => {
    const ai: any = {
      isConfigured: () => configured,
      runJsonTask: async (task: any) => {
        seen.push(task);
        if (answer instanceof Error) throw answer;
        return { value: task.validate(answer), meta: {} };
      }
    };
    const c = new TextFromImageController(ai);
    c.makeCode = () => 'CODE42';
    return c;
  };

  before(() => setConfigForTests(loadConfig({})));

  it('gives back the words for the field asked, from the picture sent', async () => {
    const seen: any[] = [];
    const r = await controllerWith({ code: 'CODE42', text: 'DHONI WOULD GET A LOUDER SCREAM' }, seen).read(picture(), { field: 'headline' });
    assert.deepEqual(r, { text: 'DHONI WOULD GET A LOUDER SCREAM', field: 'headline' });
    assert.equal(seen[0].purpose, 'text_reading');
    assert.equal(seen[0].images.length, 1);
    assert.match(seen[0].prompt, /main heading/);
  });

  it('refuses an unknown field, a missing picture and bytes that are not a picture', async () => {
    const c = controllerWith({ code: 'CODE42', text: 'x' });
    await assert.rejects(c.read(picture(), { field: 'password' }), BadRequestException);
    await assert.rejects(c.read({}, { field: 'headline' }), BadRequestException);
    await assert.rejects(c.read({ image: [{ buffer: Buffer.from('not a picture at all') }] }, { field: 'headline' }), BadRequestException);
  });

  it('says so plainly when the AI is not set up or fails', async () => {
    await assert.rejects(controllerWith(null, [], false).read(picture(), { field: 'headline' }), ServiceUnavailableException);
    await assert.rejects(controllerWith(new VisionError('TIMEOUT', 'slow')).read(picture(), { field: 'headline' }), ServiceUnavailableException);
  });
});

describe('a manual meme with no words at all', () => {
  before(() => setConfigForTests(loadConfig({})));

  it('is accepted, filed as "Untitled meme" (or by its punchline), and the caption does not say so', async () => {
    const { validateContent, UNTITLED_TOPIC } = await import('../security/request-validation');
    const { buildCaption } = await import('../services/instagram-caption');
    const errors: string[] = [];
    const e: any = { add: (m: string) => errors.push(m) };
    const none = validateContent({}, e);
    assert.deepEqual(errors, []);
    assert.equal(none.topic, UNTITLED_TOPIC);
    assert.ok(!buildCaption(none).includes(UNTITLED_TOPIC));
    assert.equal(validateContent({ punchline: 'AH ELEVATION' }, e).topic, 'AH ELEVATION');
  });

  it('renders', async () => {
    const { MemeEngineService } = await import('../services/meme-engine.service');
    const { LayoutEngineService } = await import('../services/layout-engine.service');
    const { CanvasRendererService } = await import('../services/canvas-renderer.service');
    const { RegenerationService } = await import('../services/regeneration.service');
    const { VisionCliRunner } = await import('../vision/vision-cli.runner');
    const renderer = new CanvasRendererService();
    renderer.registerFonts();
    const offline = new VisionCliRunner().useConfig({ ...loadConfig({}).vision, cliPath: null });
    const engine = new MemeEngineService({} as any, new LayoutEngineService(), renderer, new RegenerationService(offline));
    const asset = (f: string, i: number) => ({ id: `t${i}`, originalName: f, filename: f, path: path.join(TEST_ASSETS_ROOT, f), mimeType: 'image/jpeg', role: (i === 99 ? 'reaction_punchline' : 'subject_item') as any, orderIndex: i });
    const r = await engine.previewManual({
      content: { topic: 'Untitled meme', punchline: '' },
      assets: { subjectImages: [asset('compare_col1.jpg', 0), asset('compare_col2.jpg', 1)], reactionImage: asset('compare_reaction.jpg', 99) },
      design: { canvasPreset: 'portrait_4_5' } as any,
      layout: { memeType: 'trending_news' }
    });
    assert.match(r.image, /^data:image\/jpeg;base64,/);
  });
});
