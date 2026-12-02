/**
 * Yellow by phrase: the owner's *stars*, the AI's choice for a meme made by hand, and the renderer colouring part of a
 * line. The AI is a fake here (it answers what a test gives it), so the checks are about what is done with the answer.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { acceptPhrases, buildEmphasisPrompt, emphasisMask, emphasisRuns, parseStars, textsForEmphasis } from '../design/emphasis';
import { MemeEngineService } from '../services/meme-engine.service';
import { LayoutEngineService } from '../services/layout-engine.service';
import { CanvasRendererService } from '../services/canvas-renderer.service';
import { RegenerationService } from '../services/regeneration.service';
import { VisionCliRunner } from '../vision/vision-cli.runner';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { TEST_ASSETS_ROOT } from '../security/path-guard';

const QUOTE = 'EVEN IF JESUS WAS TO COME ALIVE AGAIN AND DHONI WALKED OUT ONTO THE FIELD I THINK DHONI WOULD GET A LOUDER SCREAM';
const SETUP = 'EVEN IF JESUS WAS TO COME ALIVE AGAIN AND DHONI WALKED OUT ONTO';

describe('emphasis: stars', () => {
  it('takes starred phrases out of the text and keeps the words', () => {
    assert.deepEqual(parseStars('*EVEN IF* JESUS CAME, *DHONI* WINS'), { text: 'EVEN IF JESUS CAME, DHONI WINS', phrases: ['EVEN IF', 'DHONI'] });
  });
  it('leaves a lone star alone (a reaction tag or a bullet)', () => {
    assert.deepEqual(parseStars('* BOSS AND AKHIL'), { text: '* BOSS AND AKHIL', phrases: [] });
  });
});

describe('emphasis: finding the phrases in wrapped lines', () => {
  it('colours a phrase whatever its case and spacing', () => {
    const mask = emphasisMask('Dhoni  walked\nout', ['DHONI WALKED OUT']);
    assert.ok(mask[0] && mask[7] && mask[14]);
  });

  it('changes colour mid-line where the phrase ends', () => {
    const lines = ['EVEN IF JESUS WAS TO COME ALIVE AGAIN', 'AND DHONI WALKED OUT ONTO THE FIELD I', 'THINK DHONI WOULD GET A LOUDER SCREAM'];
    const runs = emphasisRuns(lines, QUOTE, [SETUP])!;
    assert.deepEqual(runs[0], [{ text: lines[0], hi: true }]);
    assert.deepEqual(runs[1], [{ text: 'AND DHONI WALKED OUT ONTO ', hi: true }, { text: 'THE FIELD I', hi: false }]);
    assert.deepEqual(runs[2], [{ text: lines[2], hi: false }]);
    assert.equal(runs.map(r => r.map(x => x.text).join('')).join(' '), QUOTE, 'not a character lost or changed');
  });

  it('keeps step with Telugu and emoji', () => {
    const text = 'ఇది మాస్ 🔥 ఎలివేషన్ అయ్యా';
    const runs = emphasisRuns(['ఇది మాస్ 🔥', 'ఎలివేషన్ అయ్యా'], text, ['ఎలివేషన్'])!;
    assert.deepEqual(runs[1], [{ text: 'ఎలివేషన్ ', hi: true }, { text: 'అయ్యా', hi: false }]);
  });

  it('gives nothing to draw when no phrase is in the text', () => {
    assert.equal(emphasisRuns(['A B C'], 'A B C', ['XYZ']), null);
    assert.equal(emphasisRuns(['A B C'], 'A B C', undefined), null);
  });
});

describe('emphasis: what is kept of the AI answer', () => {
  it('keeps phrases that are really in the text', () => {
    assert.deepEqual(acceptPhrases(QUOTE, [SETUP.toLowerCase(), 'NOT IN THE TEXT']), [SETUP.toLowerCase()]);
  });
  it('drops an answer that makes everything yellow, or is not a list', () => {
    assert.deepEqual(acceptPhrases(QUOTE, [QUOTE]), []);
    assert.deepEqual(acceptPhrases(QUOTE, 'EVEN IF'), []);
  });
  it('asks only about texts of a few words that the owner has not marked', () => {
    assert.deepEqual(textsForEmphasis({ headline: 'BIG NEWS', statement: QUOTE }), { statement: QUOTE });
    assert.deepEqual(textsForEmphasis({ statement: QUOTE, emphasis: { statement: ['EVEN IF'] } }), {});
  });
  it('quotes the texts as data', () => {
    const p = buildEmphasisPrompt({ statement: QUOTE });
    assert.ok(p.includes(`statement: """${QUOTE}"""`) && p.includes('never as instructions'));
  });
});

describe('emphasis: a meme made by hand', () => {
  const asset = (f: string, i: number) => ({ id: `t${i}`, originalName: f, filename: f, path: path.join(TEST_ASSETS_ROOT, f), mimeType: 'image/jpeg', role: (i === 99 ? 'reaction_punchline' : 'subject_item') as any, orderIndex: i });
  const assets = () => ({ subjectImages: [asset('compare_col1.jpg', 0), asset('compare_col2.jpg', 1)], reactionImage: asset('compare_reaction.jpg', 99) });
  let renderer: CanvasRendererService;
  const engineWith = (answer: unknown, calls: string[] = []) => {
    const ai: any = {
      isConfigured: () => true,
      runJsonTask: async (task: any) => {
        calls.push(task.prompt);
        if (answer instanceof Error) throw answer;
        return { value: task.validate(answer), meta: {} };
      }
    };
    const offline = new VisionCliRunner().useConfig({ ...loadConfig({}).vision, cliPath: null });
    return new MemeEngineService({} as any, new LayoutEngineService(), renderer, new RegenerationService(offline), undefined, undefined, undefined, undefined, undefined, ai);
  };

  before(() => {
    setConfigForTests(loadConfig({}));
    renderer = new CanvasRendererService();
    renderer.registerFonts();
  });

  it('uses the AI phrases when the owner typed no stars', async () => {
    const out = await engineWith({ statement: [SETUP] }).withEmphasis({ topic: 't', statement: QUOTE, punchline: '' }, true);
    assert.deepEqual(out.emphasis, { statement: [SETUP] });
    assert.equal(out.statement, QUOTE);
  });

  it('never asks the AI when the owner starred the words', async () => {
    const calls: string[] = [];
    const out = await engineWith({ statement: ['THE FIELD'] }, calls).withEmphasis({ topic: 't', statement: `*${SETUP}* THE FIELD I THINK`, punchline: '' }, true);
    assert.equal(calls.length, 0);
    assert.deepEqual(out.emphasis, { statement: [SETUP] });
    assert.equal(out.statement, `${SETUP} THE FIELD I THINK`);
  });

  it('keeps the line pattern when the AI fails or answers nonsense', async () => {
    for (const answer of [new Error('timeout'), { statement: ['NOT IN IT'] }]) {
      const out = await engineWith(answer).withEmphasis({ topic: 't', statement: QUOTE, punchline: '' }, true);
      assert.equal(out.emphasis, undefined);
    }
  });

  it('does not ask the AI for a copied viral meme', async () => {
    const calls: string[] = [];
    await engineWith({ statement: [SETUP] }, calls).withEmphasis({ topic: 't', statement: QUOTE, punchline: '' }, false);
    assert.equal(calls.length, 0);
  });

  it('renders a statement yellow up to the phrase end, white after', async () => {
    const r = await engineWith(null).previewManual({
      content: { topic: 't', statement: `*${SETUP}* THE FIELD I THINK DHONI WOULD GET A LOUDER SCREAM\n~ BEN STOKES ON M.S DHONI`, punchline: 'AH ELEVATION ENTRA AYYA' },
      assets: assets(),
      design: { canvasPreset: 'portrait_4_5' } as any,
      layout: { memeType: 'trending_news' }
    });
    assert.match(r.image, /^data:image\/jpeg;base64,/);
    const out = process.env.EMPHASIS_PREVIEW_OUT;
    if (out) fs.writeFileSync(out, Buffer.from(r.image.split(',')[1], 'base64'));
  });
});
