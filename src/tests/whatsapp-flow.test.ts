/**
 * The WhatsApp chat behaves like a reliable assistant: messages are handled in the order they were sent, the chat stays
 * responsive while a meme is made, progress is told as it happens, a restart or failure never leaves the chat stuck,
 * nothing is published by a casual "ok", and a finished meme has Publish / Change punchline / Discard.
 * Meta's API, the pipeline and the database are replaced by fakes.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WhatsAppService } from '../services/whatsapp.service';
import { loadConfig, setConfigForTests } from '../config/app-config';

const PHONE = '911234567890';
const wait = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms));

interface Held { release: (meme?: any) => void; fail: (e: Error) => void }

function harness() {
  const sent: string[] = [];
  const buttonMessages: { body: string; buttons: string[]; image: boolean }[] = [];
  const typing: (string | undefined)[] = [];
  const published: { id: string; caption: string }[] = [];
  const punchlineChanges: { id: string; text: string }[] = [];
  let doc: any = null;
  let failNextLookup = false;
  let failNextClaim = false;
  const make = (phoneNumber: string) => ({
    phoneNumber, state: 'IDLE', mode: 'viral', manualSubjects: [] as any[], punchline: null as any, reactionImagePath: null as any, referenceImagePath: null as any,
    viralOverrides: [] as any[], viralSlots: [] as any[], viralMissing: [] as any[], async save() { return this; }
  });
  const model: any = {
    findOne: async () => { if (failNextLookup) { failNextLookup = false; throw new Error('database unavailable'); } return doc; },
    create: async (d: any) => ((doc = Object.assign(make(d.phoneNumber), d)), doc),
    findOneAndUpdate: async (_q: any, upd: any) => { doc.manualSubjects.push(upd.$push.manualSubjects); return doc; },
    // "record this message id unless it is already there" (the way MongoDB does it with $ne + $push/$slice)
    updateOne: async (q: any, upd: any) => {
      if (failNextClaim) { failNextClaim = false; throw new Error('database unavailable'); }
      const id = q.recentMessageIds?.$ne;
      if (!doc || (doc.recentMessageIds || []).includes(id)) return { modifiedCount: 0 };
      const push = upd.$push.recentMessageIds;
      doc.recentMessageIds = [...(doc.recentMessageIds || []), ...push.$each].slice(push.$slice);
      return { modifiedCount: 1 };
    }
  };

  // a pipeline that stays "busy" until the test lets it finish, reporting progress the way the real one does
  let held: Held | null = null;
  let adaptCalls = 0;
  const analyses: any[] = [];
  const adaptInputs: any[] = [];
  const viral: any = {
    analyzeDraft: async (_ref: any, opts: any) => (analyses.push(opts), { draftId: 'draft1', slots: [{ slot: 1, subject: 'Mahesh Babu' }, { slot: 2, subject: 'Allu Arjun' }] }),
    adapt: (input: any) => {
      adaptCalls++;
      adaptInputs.push(input);
      const say = input.onProgress;
      say?.({ type: 'stage', stage: 'analysis', state: 'skipped' });
      say?.({ type: 'stage', stage: 'identity', state: 'done', note: 'Mahesh Babu · Allu Arjun' });
      say?.({ type: 'slots', slots: [{ slotId: 's1', index: 0, subject: 'Mahesh Babu' }, { slotId: 's2', index: 1, subject: 'Allu Arjun' }] });
      say?.({ type: 'slot', slotId: 's1', state: 'found' });
      say?.({ type: 'slot', slotId: 's2', state: 'found' });
      say?.({ type: 'stage', stage: 'discovery', state: 'done', note: '2 verified' });
      return new Promise((resolve, reject) => {
        held = { release: (meme?: any) => resolve({ meme: meme || { memeId: `m${adaptCalls}`, outputUrls: { jpeg: '/output/m.jpeg' }, content: { headline: 'HEAD', punchline: input.punchline } } }), fail: reject };
      });
    }
  };
  const reactionSwaps: { id: string; file: any; opts: any }[] = [];
  const engine: any = {
    changePunchline: async (id: string, text: string) => (punchlineChanges.push({ id, text }), { memeId: id, outputUrls: { jpeg: '/output/m.jpeg' }, content: { headline: 'HEAD', punchline: text.trim() } }),
    applyReactionFile: async (id: string, file: any, opts: any) => (reactionSwaps.push({ id, file, opts }), { memeId: id, outputUrls: { jpeg: '/output/m.jpeg' }, content: { headline: 'HEAD', punchline: 'Old line' } })
  };
  const publisher: any = { publishMeme: async (id: string, _v: any, caption: string) => (published.push({ id, caption }), { username: 'kanyaraasi_memes', permalink: 'https://instagram.test/p/1' }) };
  const selection: any = { stageUpload: async () => ({ token: 't' }), discard: () => {} };
  const svc: any = new WhatsAppService(model, viral, publisher, engine, selection, { list: async () => [], get: async () => null, getByPosition: async () => null, markUsed: async () => {} } as any);

  svc.sendTextMessage = async (_to: string, t: string) => (sent.push(t), true);
  svc.sendImageMessage = async (_to: string, _u: string, c?: string) => (sent.push('[image] ' + c), true);
  svc.sendPicture = async (_to: string, _p: any, c?: string) => (sent.push('[image] ' + c), true);
  svc.sendButtonsMessage = async (_to: string, body: string, buttons: any[]) => (buttonMessages.push({ body, buttons: buttons.map(b => b.id), image: false }), true);
  svc.sendImageWithButtons = async (_to: string, _p: any, body: string, buttons: any[]) => (buttonMessages.push({ body, buttons: buttons.map(b => b.id), image: true }), true);
  svc.markReadTyping = async (id?: string) => void typing.push(id);
  const delays = new Map<string, number>();
  svc.downloadMedia = async (id: string) => {
    await wait(delays.get(id) ?? 0);
    return { filePath: `/x/uploads/whatsapp/wa_${id}.jpg`, filename: `wa_${id}.jpg`, mimeType: 'image/jpeg', width: 600, height: 800 };
  };

  let n = 0;
  const msg = (m: any) => ({ id: `wamid.${++n}`, from: PHONE, ...m });
  const hook = (...messages: any[]) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { messages: messages.map(msg) } }] }] });
  const text = (body: string) => svc.processIncomingWebhook(hook({ type: 'text', text: { body } }));
  const tap = (id: string) => svc.processIncomingWebhook(hook({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title: 'x' } } }));

  /** A chat that has everything a viral meme needs, waiting for the punchline. */
  const ready = () => {
    doc = Object.assign(make(PHONE), { state: 'AWAITING_PUNCHLINE', referenceImagePath: '/x/ref.jpg', reactionImagePath: '/x/rx.jpg' });
  };
  /** A chat with a finished meme waiting for approval. */
  const reviewing = (over: any = {}) => {
    doc = Object.assign(make(PHONE), { state: 'AWAITING_APPROVAL', lastGeneratedMemeId: 'm1', lastGeneratedCaption: 'The caption', punchline: 'Old line', ...over });
  };

  /** Everything the person was told: plain texts and the words above buttons. */
  const said = () => [...sent, ...buttonMessages.map(b => b.body)];

  return {
    svc, sent, buttonMessages, typing, published, punchlineChanges, reactionSwaps, analyses, adaptInputs, delays, hook, text, tap, ready, reviewing, said,
    get doc() { return doc; }, set doc(d) { doc = d; },
    get held() { return held as Held; }, get adaptCalls() { return adaptCalls; },
    failNextLookup: () => (failNextLookup = true),
    failNextClaim: () => (failNextClaim = true)
  };
}

describe('WhatsApp flow', () => {
  before(() => setConfigForTests(loadConfig({ WHATSAPP_ALLOWED_PHONE: PHONE } as any)));
  after(() => setConfigForTests(null));

  describe('messages are handled in the order they were sent', () => {
    it('keeps manual subject pictures in send order even when their downloads finish out of order', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'MANUAL_SUBJECTS', mode: 'manual', manualSubjects: [], async save() { return this; } });
      // the first picture is the slowest to download: handled at the same time, it would be saved last
      h.delays.set('1', 60);
      h.delays.set('2', 30);
      h.delays.set('3', 0);
      await h.svc.processIncomingWebhook(h.hook(
        { type: 'image', image: { id: '1', caption: 'First' } },
        { type: 'image', image: { id: '2', caption: 'Second' } },
        { type: 'image', image: { id: '3', caption: 'Third' } }
      ));
      assert.deepEqual(h.doc.manualSubjects.map((s: any) => s.label), ['First', 'Second', 'Third']);
      assert.deepEqual(h.doc.manualSubjects.map((s: any) => s.path.split('wa_')[1]), ['1.jpg', '2.jpg', '3.jpg']);
    });

    it('also keeps order when the messages arrive in separate webhook calls at the same time', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'MANUAL_SUBJECTS', mode: 'manual', manualSubjects: [], async save() { return this; } });
      h.delays.set('1', 50);
      h.delays.set('2', 0);
      const a = h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '1', caption: 'A' } }));
      const b = h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '2', caption: 'B' } }));
      await Promise.all([a, b]);
      assert.deepEqual(h.doc.manualSubjects.map((s: any) => s.label), ['A', 'B']);
    });

    it('one message that fails is answered, and the next one is still handled', async () => {
      const h = harness();
      h.failNextLookup();
      await h.svc.processIncomingWebhook(h.hook({ type: 'text', text: { body: 'hello' } }, { type: 'text', text: { body: 'status' } }));
      assert.ok(h.sent.some(m => m.includes('Something went wrong')), 'the person is told');
      assert.ok(h.sent.some(m => m.includes('📊')), 'the next message was handled');
    });
  });

  describe('a meme without a punchline', () => {
    it('the punchline question offers "No punchline"; tapping it makes the meme with the reaction picture alone', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'AWAITING_REACTION', mode: 'viral', referenceImagePath: '/x/ref.jpg', punchline: null, async save() { return this; } });
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '5' } }));
      assert.equal(h.doc.state, 'AWAITING_PUNCHLINE');
      const asked = h.buttonMessages.find(b => b.body.includes('Punchline'));
      assert.ok(asked, 'the question comes with a button');
      assert.ok(asked!.buttons.includes('cmd:AWAITING_PUNCHLINE:no punchline'), asked!.buttons.join(', '));

      const making = h.tap('cmd:AWAITING_PUNCHLINE:no punchline');
      await wait();
      assert.equal(h.doc.state, 'GENERATING');
      h.held.release();
      await making;
      assert.equal(h.adaptInputs[h.adaptInputs.length - 1].punchline, '', 'made with no words, nothing invented');
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.ok(h.said().some(m => m.includes('No punchline')), 'the review says there is none');
    });

    it('typing "skip" works the same; a new meme never inherits the last one\'s "none"', async () => {
      const h = harness();
      h.ready();
      const making = h.text('skip');
      await wait();
      h.held.release();
      await making;
      assert.equal(h.adaptInputs[h.adaptInputs.length - 1].punchline, '');
      // the next reference starts fresh: the punchline is asked again
      h.doc = Object.assign(h.doc, { state: 'IDLE' });
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '6' } }));
      assert.equal(h.doc.punchline, null);
    });

    it('"No punchline" after "Change punchline" removes it from the finished meme', async () => {
      const h = harness();
      h.reviewing({ state: 'AWAITING_NEW_PUNCHLINE' });
      await h.text('No punchline');
      assert.deepEqual(h.punchlineChanges, [{ id: 'm1', text: '' }]);
      assert.ok(h.sent.some(m => m.includes('Removing the punchline')));
    });
  });

  describe('while a meme is being made', () => {
    it('answers status and other messages at once, tells progress in order, then delivers the meme', async () => {
      const h = harness();
      h.ready();
      const making = h.text('My punchline');
      await wait();
      assert.equal(h.doc.state, 'GENERATING');

      // the chat is not frozen: these are answered while the pipeline is still busy
      await h.text('status');
      assert.ok(h.sent.some(m => m.includes('Making your meme') && m.includes('📊')), 'status says what is happening, in words');
      assert.ok(!h.sent.some(m => m.includes('GENERATING')), 'never the internal state name');
      await h.text('are you there?');
      assert.ok(h.sent.some(m => m.includes('Still making your meme')), 'no silence');
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '9' } }));
      assert.ok(h.sent.some(m => m.includes('making your meme right now')), 'a picture sent meanwhile is explained, not swallowed');
      assert.equal(h.buttonMessages.length, 0, 'the meme is not here yet');

      h.held.release();
      await making;
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.buttonMessages.length, 1);
      assert.deepEqual(h.buttonMessages[0].buttons, ['pub:m1', 'pl:m1', 'no:m1']);

      // real stages, told once each and always before the meme
      const told = h.sent.filter(m => /Reading your reference|know who is who|Picture 1 of 2|All pictures found/.test(m));
      assert.equal(told.length, 4, told.join(' | '));
      assert.match(told[0], /Reading your reference/);
      assert.match(told[1], /Mahesh Babu · Allu Arjun/);
      assert.match(told[2], /Picture 1 of 2 found: Mahesh Babu/);
      assert.match(told[3], /Setting your punchline/);
      assert.ok(!h.sent.some(m => /Picture 2 of 2/.test(m)), 'the last picture is announced by "all found", not twice');
    });

    it('promises minutes, not seconds', async () => {
      const h = harness();
      h.ready();
      const making = h.text('Line');
      await wait();
      assert.ok(h.sent.some(m => /2–4 minutes/.test(m)));
      assert.ok(!h.sent.some(m => /30-60s/.test(m)));
      h.held.release();
      await making;
    });

    it('Reset stops it: the finished meme is dropped, not delivered into the fresh chat', async () => {
      const h = harness();
      h.ready();
      const making = h.text('Line');
      await wait();
      await h.text('reset');
      assert.equal(h.doc.state, 'IDLE');
      assert.ok(h.sent.some(m => m.includes('Stopped')));
      h.held.release();
      await making;
      assert.equal(h.doc.state, 'IDLE', 'the late result did not bring the old meme back');
      assert.equal(h.buttonMessages.length, 0);
      assert.ok(!h.sent.some(m => m.startsWith('[image]')));
    });

    it('a failure keeps the inputs; Retry or a new punchline runs it again', async () => {
      const h = harness();
      h.ready();
      const making = h.text('First line');
      await wait();
      h.held.fail(new Error('the AI is down'));
      await making;
      assert.equal(h.doc.state, 'AWAITING_RETRY');
      assert.ok(h.said().some(m => m.includes('the AI is down') && m.includes('Retry')));
      assert.deepEqual(h.buttonMessages[h.buttonMessages.length - 1]?.buttons, ['cmd:AWAITING_RETRY:retry', 'cmd:AWAITING_RETRY:reset'], 'Retry and Start over can be tapped');
      assert.ok(h.doc.referenceImagePath && h.doc.reactionImagePath && h.doc.punchline === 'First line');

      const again = h.text('what now'); // any other text is a new punchline
      await wait();
      assert.equal(h.doc.punchline, 'what now');
      assert.equal(h.doc.state, 'GENERATING');
      h.held.release();
      await again;
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
    });
  });

  describe('a long wait is never silent', () => {
    it('keeps the typing indicator alive, and says "still working" after a quiet stretch (but not while it is chatty)', async t => {
      try {
        (t.mock.timers.enable as any)({ apis: ['setInterval', 'Date'] });
      } catch {
        // Node 18 mock timers do not support Date mocking; skip on Node 18
        return;
      }
      const h = harness();
      h.svc.lastIncoming.set(PHONE, 'wamid.last');
      const run = h.svc.beginRun(PHONE, 'viral');
      run.stage = 'finding and checking pictures';
      const stop = h.svc.watchRun(PHONE, run);

      t.mock.timers.tick(20_000);
      await wait(0);
      assert.deepEqual(h.typing, ['wamid.last'], 'typing is refreshed while the bot is quiet for a short while');
      assert.equal(h.sent.length, 0, 'no chatter yet');

      t.mock.timers.tick(60_000); // 80 s without a word
      await wait(0);
      assert.ok(h.sent.some(m => /Still working… 1:20 so far, finding and checking pictures/.test(m)), h.sent.join(' | '));

      // having just spoken, the next tick does not repeat itself
      const spoken = h.sent.length;
      t.mock.timers.tick(20_000);
      await wait(0);
      assert.equal(h.sent.length, spoken);

      stop();
      t.mock.timers.tick(200_000);
      await wait(0);
      assert.equal(h.sent.length, spoken, 'stopped means stopped');
    });
  });

  describe('a restart never leaves the chat stuck', () => {
    it('notices a meme that was being made when the server restarted, and offers Retry', async () => {
      const h = harness();
      h.doc = Object.assign(h.doc || {}, { phoneNumber: PHONE, state: 'GENERATING', mode: 'viral', referenceImagePath: '/x/ref.jpg', reactionImagePath: '/x/rx.jpg', punchline: 'Saved line', manualSubjects: [], async save() { return this; } });
      await h.text('hello?');
      assert.equal(h.doc.state, 'AWAITING_RETRY');
      assert.ok(h.said().some(m => m.includes('lost track') && m.includes('Retry')));

      const again = h.text('retry');
      await wait();
      assert.equal(h.adaptCalls, 1);
      assert.equal(h.doc.punchline, 'Saved line');
      h.held.release();
      await again;
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
    });

    it('starts clean when there is nothing to retry', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'GENERATING', mode: 'viral', manualSubjects: [], async save() { return this; } });
      await h.text('anyone there');
      assert.equal(h.doc.state, 'IDLE');
      assert.ok(h.sent.some(m => m.includes('lost track')));
    });

    it('a message after a reset during a run does not mistake the fresh chat for a lost run', async () => {
      const h = harness();
      h.ready();
      const making = h.text('Line');
      await wait();
      await h.text('reset');
      await h.text('hello');
      assert.ok(!h.sent.some(m => m.includes('lost track')));
      h.held.release();
      await making;
    });
  });

  describe('nothing is published by accident', () => {
    it('"ok", "yes" and a thumbs-up under a finished meme do not publish', async () => {
      const h = harness();
      h.reviewing();
      for (const word of ['ok', 'Yes', '👍', 'sure']) await h.text(word);
      assert.equal(h.published.length, 0);
      assert.equal(h.sent.filter(m => /I will not post anything unless you do/.test(m)).length, 4, 'each is answered with how to publish');
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
    });

    it('"approve" and "publish" still publish, with the full Instagram caption', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedCaption: 'Punch\n\nHEAD\n\nFollow @kanyaraasi_memes for more Telugu memes & comedy! 🎯\n\n#telugumemes' });
      await h.text('Approve');
      assert.equal(h.published.length, 1);
      assert.match(h.published[0].caption, /^Punch[\s\S]*Follow @kanyaraasi_memes[\s\S]*#telugumemes$/);
      assert.equal(h.doc.state, 'IDLE');
      h.reviewing();
      await h.text('publish');
      assert.equal(h.published.length, 2);
    });

    it('"Approve" with nothing waiting says so', async () => {
      const h = harness();
      await h.text('approve');
      assert.equal(h.published.length, 0);
      assert.ok(h.sent.some(m => m.includes('No meme is currently waiting')));
    });

    it('"Caption: ..." sets the caption used when publishing', async () => {
      const h = harness();
      h.reviewing();
      await h.text('Caption: my own words #tag');
      assert.equal(h.doc.lastGeneratedCaption, 'my own words #tag');
      await h.text('approve');
      assert.equal(h.published[0].caption, 'my own words #tag');
    });
  });

  describe('the buttons under a finished meme', () => {
    it('Publish posts it', async () => {
      const h = harness();
      h.reviewing();
      await h.tap('pub:m1');
      assert.equal(h.published.length, 1);
      assert.equal(h.published[0].id, 'm1');
      assert.equal(h.published[0].caption, 'The caption');
    });

    it('a button from an older meme is ignored and explained', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedMemeId: 'm2' });
      await h.tap('pub:m1');
      assert.equal(h.published.length, 0);
      assert.ok(h.sent.some(m => m.includes('older meme')));
      assert.equal(h.buttonMessages.length, 1, 'the current buttons are shown again');
    });

    it('Change punchline asks for the words, applies them as typed, and shows the meme again', async () => {
      const h = harness();
      h.reviewing();
      await h.tap('pl:m1');
      assert.equal(h.doc.state, 'AWAITING_NEW_PUNCHLINE');
      assert.deepEqual(h.buttonMessages.map(b => b.buttons), [['cmd:AWAITING_NEW_PUNCHLINE:no punchline']], 'the question offers No punchline');
      await h.text('  సూపర్ సార్ మీరు  ');
      // only surrounding spaces are removed (as everywhere else); the words themselves are exactly as typed
      assert.deepEqual(h.punchlineChanges, [{ id: 'm1', text: 'సూపర్ సార్ మీరు' }]);
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.doc.punchline, 'సూపర్ సార్ మీరు');
      assert.equal(h.buttonMessages.length, 2, 'the question, then the meme with its buttons');
      assert.match(h.doc.lastGeneratedCaption, /సూపర్ సార్ మీరు/);
    });

    it('a punchline that is a bot word ("hello") is still taken as the punchline', async () => {
      const h = harness();
      h.reviewing();
      await h.tap('pl:m1');
      await h.text('hello');
      assert.equal(h.punchlineChanges[0].text, 'hello');
    });

    it('"Cancel" while changing the punchline goes back to the meme, it does not throw it away', async () => {
      const h = harness();
      h.reviewing();
      await h.tap('pl:m1');
      await h.text('cancel');
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.doc.lastGeneratedMemeId, 'm1');
      assert.equal(h.punchlineChanges.length, 0);
    });

    it('a change the engine refuses leaves the meme as it was', async () => {
      const h = harness();
      h.reviewing();
      h.svc.memeEngine.changePunchline = async () => { throw new Error('That already is the punchline of this meme.'); };
      await h.tap('pl:m1');
      await h.text('same');
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.ok(h.sent.some(m => m.includes('That already is the punchline')));
    });

    it('Discard clears the chat and says the meme stays in My Memes', async () => {
      const h = harness();
      h.reviewing();
      await h.tap('no:m1');
      assert.equal(h.doc.state, 'IDLE');
      assert.ok(h.sent.some(m => m.includes('My Memes')));
      assert.equal(h.published.length, 0);
    });
  });

  describe('the chat never goes quiet', () => {
    it('free text under a finished meme is answered, with the buttons again', async () => {
      const h = harness();
      h.reviewing();
      await h.text('hmm what');
      assert.ok(h.sent.some(m => m.includes('waiting')));
      assert.equal(h.buttonMessages.length, 1);
    });

    it('voice notes and videos get a reply; an emoji reaction to a message does not', async () => {
      const h = harness();
      await h.svc.processIncomingWebhook(h.hook({ type: 'audio', audio: { id: 'a' } }));
      assert.ok(h.sent.some(m => m.includes('only work with *pictures* and *text*')));
      const before = h.sent.length;
      await h.svc.processIncomingWebhook(h.hook({ type: 'reaction', reaction: { emoji: '👍', message_id: 'x' } }));
      assert.equal(h.sent.length, before);
    });

    it('a picture where none is expected is explained', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'AWAITING_RETRY', mode: 'viral', manualSubjects: [], async save() { return this; } });
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '5' } }));
      assert.ok(h.said().some(m => m.includes('Retry')));
    });

    it('a tap on a question that is closed is answered, never silently dropped', async () => {
      const h = harness();
      await h.tap('fr:whole'); // a frame choice, but no frame question is open
      assert.ok(h.sent.some(m => m.includes('earlier step') && m.includes('Ready for a new meme')), h.sent.join(' | '));
    });

    it('status uses plain words, never the internal name', async () => {
      const h = harness();
      h.reviewing();
      await h.text('status');
      assert.ok(h.sent.some(m => m.includes('Your meme is ready and waiting for you')));
      assert.ok(!h.sent.some(m => m.includes('AWAITING_APPROVAL')));
    });

    it('marks each message read with the typing indicator (only messages that have an id)', async () => {
      const h = harness();
      await h.svc.processIncomingWebhook(h.hook({ type: 'text', text: { body: 'hello' } }));
      assert.equal(h.typing.length, 1);
      assert.match(String(h.typing[0]), /^wamid\./);
    });
  });

  describe('Retry is quick and never asks twice', () => {
    it('reuses the analysis of the reference and the pictures the person sent for slots', async () => {
      const h = harness();
      h.ready();
      h.doc.viralOverrides = [{ slot: 1, path: '/x/mine.jpg' }];
      const making = h.text('First line');
      await wait();
      assert.equal(h.analyses.length, 1);
      assert.deepEqual(h.analyses[0], { keepFile: true }, 'the chat keeps its screenshot when the analysis expires');
      h.held.fail(new Error('render failed'));
      await making;
      assert.equal(h.doc.state, 'AWAITING_RETRY');
      assert.equal(h.doc.viralDraftId, 'draft1', 'the analysis is kept for the retry');
      assert.deepEqual(h.doc.viralOverrides, [{ slot: 1, path: '/x/mine.jpg' }], 'so are the pictures the person sent');

      const again = h.tap('cmd:AWAITING_RETRY:retry');
      await wait();
      assert.equal(h.doc.state, 'GENERATING');
      assert.equal(h.analyses.length, 1, 'the screenshot is not read again');
      assert.equal(h.adaptInputs[1].draftId, 'draft1');
      assert.deepEqual(h.adaptInputs[1].overrides, [{ slot: 1, token: 't' }], 'the person\'s picture is used again');
      h.held.release();
      await again;
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.doc.viralDraftId, null, 'used up once the meme is made');
    });

    it('tapping Start over clears the chat', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'AWAITING_RETRY', mode: 'viral', referenceImagePath: '/x/ref.jpg', reactionImagePath: '/x/rx.jpg', punchline: 'Line', manualSubjects: [], async save() { return this; } });
      await h.tap('cmd:AWAITING_RETRY:reset');
      assert.equal(h.doc.state, 'IDLE');
      assert.equal(h.doc.punchline, null);
    });

    it('a tap from an earlier step is never applied to the current one', async () => {
      const h = harness();
      h.ready(); // waiting for the punchline
      await h.tap('cmd:MANUAL_TYPE:3'); // an old layout list
      assert.equal(h.doc.state, 'AWAITING_PUNCHLINE');
      assert.equal(h.doc.punchline, null, '"3" did not become the punchline');
      assert.equal(h.adaptCalls, 0);
      assert.ok(h.sent.some(m => m.includes('earlier step') && m.includes('Waiting for your punchline')));
    });
  });

  describe('a message delivered twice is handled once, even across a restart', () => {
    it('a re-delivery after the in-memory list is gone (a restart) is not answered again', async () => {
      const h = harness();
      h.ready();
      h.doc._id = 'session1'; // a stored session (the record of handled messages lives on it)
      const body = h.hook({ type: 'text', text: { body: 'status' } });
      await h.svc.processIncomingWebhook(body);
      const replies = h.sent.length;
      assert.ok(replies > 0);
      h.svc.seenMessageIds.clear(); // the server restarted
      await h.svc.processIncomingWebhook(body);
      assert.equal(h.sent.length, replies, 'the second delivery is not answered again');
      assert.equal(h.doc.recentMessageIds.length, 1);
    });

    it('if the record cannot be written, the message is still handled (never dropped)', async () => {
      const h = harness();
      h.ready();
      h.doc._id = 'session1';
      h.failNextClaim();
      await h.text('status');
      assert.ok(h.sent.some(m => m.includes('📊')));
    });
  });

  describe('a draft left for a day is not mistaken for today\'s', () => {
    const DAY = 24 * 3600 * 1000;

    it('clears it, says so, and the new screenshot starts a fresh meme (not the old meme\'s reaction)', async () => {
      const h = harness();
      h.ready(); // waiting for the punchline, with an old reference and reaction
      h.doc.updatedAt = new Date(Date.now() - 2 * DAY);
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '30' } }));
      assert.ok(h.sent.some(m => m.includes('unfinished 2 days ago')), h.sent.join(' | '));
      assert.equal(h.doc.state, 'AWAITING_REACTION');
      assert.equal(h.doc.referenceImagePath, '/x/uploads/whatsapp/wa_30.jpg', 'the picture is the new reference');
      assert.equal(h.doc.reactionImagePath, null);
    });

    it('keeps a draft changed within the day', async () => {
      const h = harness();
      h.ready();
      h.doc.updatedAt = new Date(Date.now() - 2 * 3600 * 1000);
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '31' } }));
      assert.ok(!h.sent.some(m => m.includes('unfinished')));
      assert.equal(h.doc.referenceImagePath, '/x/ref.jpg');
    });

    it('Status says how old it is and clears nothing; Publish under the old meme still publishes', async () => {
      const h = harness();
      h.reviewing({ updatedAt: new Date(Date.now() - 3 * DAY) });
      await h.text('status');
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.ok(h.sent.some(m => m.includes('3 days ago')), h.sent.join(' | '));
      await h.tap('pub:m1');
      assert.equal(h.published.length, 1);
    });

    it('Retry on an old failure still retries', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'AWAITING_RETRY', mode: 'viral', referenceImagePath: '/x/ref.jpg', reactionImagePath: '/x/rx.jpg', punchline: 'Line', manualSubjects: [], viralOverrides: [], viralSlots: [], viralMissing: [], updatedAt: new Date(Date.now() - 2 * DAY), async save() { return this; } });
      const again = h.tap('cmd:AWAITING_RETRY:retry');
      await wait();
      assert.equal(h.adaptCalls, 1);
      assert.ok(!h.sent.some(m => m.includes('unfinished')));
      h.held.release();
      await again;
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
    });

    it('anything else under an old finished meme starts fresh, and says the meme is still in My Memes', async () => {
      const h = harness();
      h.reviewing({ updatedAt: new Date(Date.now() - 2 * DAY) });
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '32' } }));
      assert.ok(h.sent.some(m => m.includes('unfinished') && m.includes('My Memes')), h.sent.join(' | '));
      assert.equal(h.reactionSwaps.length, 0, 'the old meme was not changed');
      assert.equal(h.doc.referenceImagePath, '/x/uploads/whatsapp/wa_32.jpg');
    });
  });

  describe('a layout being learned when the server restarted', () => {
    it('is noticed on the next message instead of "still analysing" forever', async () => {
      const h = harness();
      h.doc = Object.assign({ phoneNumber: PHONE, state: 'LAYOUT_ANALYZING', mode: 'viral', manualSubjects: [], async save() { return this; } });
      await h.text('hello?');
      assert.equal(h.doc.state, 'LAYOUT_EXAMPLE');
      assert.ok(h.sent.some(m => m.includes('lost track of the layout')));
      assert.ok(!h.sent.some(m => m.includes('Still analysing')));
    });
  });

  describe('scheduling a finished meme from the chat', () => {
    const MEME = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'; // the planner takes real meme ids
    const last = (h: any) => h.buttonMessages[h.buttonMessages.length - 1];
    const istHour = (d: Date) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hourCycle: 'h23' }).format(d));

    /** A fake planner (and the best-times suggestions) on the harness's service. */
    function withPlanner(h: any, opts: { refuse?: string; slots?: string[] } = {}) {
      const created: any[] = [];
      const cancelled: string[] = [];
      const planned: any[] = [];
      h.svc.scheduler = {
        create: async (v: any) => {
          if (opts.refuse) throw new Error(opts.refuse);
          created.push(v);
          const post = { postId: `p${created.length}`, memeId: v.memeId, scheduledFor: v.scheduledFor.toISOString(), status: 'scheduled', caption: v.caption, meme: { punchline: 'Old line', headline: 'HEAD' } };
          planned.push(post);
          return { post, warnings: [] };
        },
        list: async () => ({ items: planned.filter(p => p.status !== 'cancelled'), counts: {}, warnings: [] }),
        cancel: async (id: string) => {
          cancelled.push(id);
          const p = planned.find(x => x.postId === id);
          if (p) p.status = 'cancelled';
          return { cancelled: true };
        }
      };
      h.svc.insights = { bestTimes: async () => ({ basis: 'your posts', slots: (opts.slots || []).map(at => ({ at, hour: 19, posts: 3, avgInteractions: 10 })) }) };
      return { created, cancelled, planned };
    }

    it('"Schedule" offers the best times as taps; a tap asks to confirm; only the confirmation plans it, and the chat is free', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedMemeId: MEME });
      const slot = new Date(Math.ceil((Date.now() + 3 * 3_600_000) / 3_600_000) * 3_600_000).toISOString();
      const p = withPlanner(h, { slots: [slot] });
      await h.text('schedule');
      assert.equal(h.doc.state, 'SCHEDULE_TIME');
      assert.match(last(h).body, /When should it go out[\s\S]*times your posts did best/);
      assert.deepEqual(last(h).buttons, [`cmd:SCHEDULE_TIME:${slot}`]);

      await h.tap(last(h).buttons[0]);
      assert.equal(h.doc.state, 'SCHEDULE_CONFIRM');
      assert.match(last(h).body, /Post this meme to Instagram \*.* IST\*/);
      assert.deepEqual(last(h).buttons, [`cmd:SCHEDULE_CONFIRM:confirm ${slot}`, 'cmd:SCHEDULE_CONFIRM:change', 'cmd:SCHEDULE_CONFIRM:cancel']);
      assert.equal(p.created.length, 0, 'nothing is planned before the confirmation');

      await h.tap(last(h).buttons[0]);
      assert.equal(p.created.length, 1);
      assert.equal(p.created[0].memeId, MEME);
      assert.equal(p.created[0].scheduledFor.toISOString(), slot);
      assert.equal(p.created[0].caption, 'The caption', 'the caption shown under the meme');
      assert.equal(p.created[0].kind, 'image');
      assert.equal(h.published.length, 0, 'nothing is posted now');
      assert.equal(h.doc.state, 'IDLE', 'the chat is free for the next meme');
      assert.ok(h.sent.some(m => m.includes('Scheduled for')), h.sent.join(' | '));
    });

    it('a typed time goes straight to the confirmation, in words with the zone; "yes" confirms it', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedMemeId: MEME });
      const p = withPlanner(h);
      await h.text('Schedule tomorrow 9am');
      assert.equal(h.doc.state, 'SCHEDULE_CONFIRM');
      assert.match(last(h).body, /tomorrow at 9:00 AM IST/);
      await h.text('yes');
      assert.equal(p.created.length, 1);
      assert.equal(istHour(p.created[0].scheduledFor), 9);
      assert.ok(p.created[0].scheduledFor.getTime() > Date.now());
    });

    it('a time that could be morning or night is asked about; Cancel goes back to the meme, keeping it', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedMemeId: MEME });
      const p = withPlanner(h);
      await h.text('schedule 9:30');
      assert.equal(h.doc.state, 'SCHEDULE_TIME');
      assert.ok(h.sent.some(m => /9:30 \*AM\* or 9:30 \*PM\*/.test(m)), h.sent.join(' | '));
      await h.text('cancel');
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.doc.lastGeneratedMemeId, MEME, '"cancel" here does not throw the meme away');
      assert.deepEqual(last(h).buttons, [`pub:${MEME}`, `pl:${MEME}`, `no:${MEME}`]);
      assert.equal(p.created.length, 0);
    });

    it('a tap on an older confirmation never schedules a different time than it showed', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedMemeId: MEME });
      const p = withPlanner(h);
      await h.text('schedule tomorrow 9am');
      const old = last(h).buttons[0];
      await h.text('other time');
      assert.equal(h.doc.state, 'SCHEDULE_TIME');
      await h.text('tomorrow 10am');
      assert.equal(h.doc.state, 'SCHEDULE_CONFIRM');
      await h.tap(old); // the 9 AM button
      assert.equal(p.created.length, 0);
      assert.ok(h.sent.some(m => m.includes('earlier time')));
      assert.equal(h.doc.state, 'SCHEDULE_TIME', 'asked again');
    });

    it('a refusal from the planner (already planned, picture rules) is told, and the meme stays', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedMemeId: MEME });
      withPlanner(h, { refuse: 'This version is already planned for 2026-12-02T13:30:00.000Z.' });
      await h.text('schedule tomorrow 7pm');
      await h.text('yes');
      assert.ok(h.sent.some(m => m.includes('could not schedule') && m.includes('already planned')), h.sent.join(' | '));
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.doc.lastGeneratedMemeId, MEME);
    });

    it('Publish under the meme still posts it now while a time is being chosen', async () => {
      const h = harness();
      h.reviewing({ lastGeneratedMemeId: MEME });
      const p = withPlanner(h);
      await h.text('schedule');
      await h.tap(`pub:${MEME}`);
      assert.equal(h.published.length, 1);
      assert.equal(p.created.length, 0);
    });

    it('"Scheduled" lists the planned posts (with a failure\'s reason); "Cancel 2" cancels the second', async () => {
      const h = harness();
      const p = withPlanner(h);
      const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
      p.planned.push(
        { postId: 'pA', scheduledFor: soon(5), status: 'scheduled', meme: { punchline: 'First line' } },
        { postId: 'pB', scheduledFor: soon(30), status: 'failed', lastError: 'The Instagram connection has expired', meme: { punchline: 'Second line' } }
      );
      await h.text('scheduled');
      const list = h.sent[h.sent.length - 1];
      assert.match(list, /Planned posts[\s\S]*1\. \*.*IST\* — “First line”[\s\S]*2\. \*.*\* — “Second line”[\s\S]*Not posted: The Instagram connection has expired/);
      await h.text('cancel 2');
      assert.deepEqual(p.cancelled, ['pB']);
      assert.ok(h.sent.some(m => m.includes('Cancelled planned post 2')));
    });
  });

  describe('a new reaction picture for a finished meme', () => {
    it('swaps only the reaction panel (no new pipeline run) and keeps the caption', async () => {
      const h = harness();
      h.reviewing({ referenceImagePath: '/x/ref.jpg', reactionImagePath: '/x/rx.jpg' });
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '7', caption: 'replace reaction' } }));
      assert.equal(h.adaptCalls, 0, 'the reference is not read again and nothing is searched again');
      assert.equal(h.reactionSwaps.length, 1);
      assert.equal(h.reactionSwaps[0].id, 'm1');
      assert.match(h.reactionSwaps[0].file.filePath, /wa_7\.jpg$/);
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.doc.reactionImagePath, '/x/uploads/whatsapp/wa_7.jpg');
      assert.equal(h.doc.lastGeneratedCaption, 'The caption', 'an own caption survives the swap');
      assert.equal(h.buttonMessages.length, 1);
      assert.deepEqual(h.buttonMessages[0].buttons, ['pub:m1', 'pl:m1', 'no:m1']);
      assert.equal(h.buttonMessages[0].image, true, 'the new version is shown');
    });

    it('a swap the engine refuses leaves the meme as it was, with its buttons', async () => {
      const h = harness();
      h.reviewing();
      h.svc.memeEngine.applyReactionFile = async () => { throw new Error('This meme already uses that reaction picture.'); };
      await h.svc.processIncomingWebhook(h.hook({ type: 'image', image: { id: '8', caption: 'reaction' } }));
      assert.ok(h.sent.some(m => m.includes('already uses that reaction picture') && m.includes('as it was')), h.sent.join(' | '));
      assert.equal(h.doc.state, 'AWAITING_APPROVAL');
      assert.equal(h.doc.lastGeneratedMemeId, 'm1');
      assert.equal(h.buttonMessages.length, 1);
    });
  });
});
