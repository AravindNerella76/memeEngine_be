/** Owner or friend: rights of each allowed number, daily limits, and what the bot refuses a friend. No database, no Meta. */
import { describe, it, before, after } from 'node:test';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { dayIn, DEFAULT_FRIEND_DAILY_LIMIT, resolveMembers } from '../config/whatsapp-members';
import { WhatsAppMembersService } from '../services/whatsapp-members.service';
import { WhatsAppService } from '../services/whatsapp.service';
import { loadConfig, setConfigForTests } from '../config/app-config';

const OWNER = '919347708120';
const FRIEND = '918885550123';
const LIST = `${OWNER},${FRIEND}`;

/** Enough of a Mongoose model for the service. */
function fakeModel() {
  const rows: any[] = [];
  const match = (r: any, q: any) => Object.entries(q).every(([k, v]: any) => (v?.$nin ? !v.$nin.includes(r[k]) : r[k] === v));
  const chain = (value: () => any) => {
    const c: any = { lean: () => c, sort: () => c, limit: () => c, exec: async () => value() };
    return c;
  };
  return {
    rows,
    find: (q: any) => chain(() => rows.filter(r => match(r, q)).map(r => ({ ...r }))),
    countDocuments: (q: any) => chain(() => rows.filter(r => match(r, q)).length),
    create: async (doc: any) => void rows.push({ ...doc }),
    updateOne: (q: any, u: any) =>
      chain(() => {
        const r = rows.find(x => match(x, q));
        if (r) Object.assign(r, u.$set);
        else rows.push({ ...q, ...u.$set });
      }),
    deleteMany: (q: any) =>
      chain(() => {
        for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i], q)) rows.splice(i, 1);
      })
  };
}

function service(list = LIST) {
  const members = fakeModel();
  const activity = fakeModel();
  const svc = new WhatsAppMembersService(members as any, activity as any, { getEffective: async () => ({ allowedPhone: list }) } as any);
  return { svc, members, activity };
}

describe('WhatsApp owners and friends', () => {
  before(() => setConfigForTests(loadConfig({ WHATSAPP_ALLOWED_PHONE: LIST } as any)));
  after(() => setConfigForTests(null));

  it('makes the first number the owner and everyone else a friend who cannot post', () => {
    const [a, b] = resolveMembers(LIST);
    assert.deepEqual([a.role, a.canPost, a.dailyLimit], ['owner', true, 0]);
    assert.deepEqual([b.role, b.canPost, b.dailyLimit], ['friend', false, DEFAULT_FRIEND_DAILY_LIMIT]);
  });

  it('never pauses or limits an owner, and keeps an explicit owner', () => {
    const [a, b] = resolveMembers(LIST, [{ phone: FRIEND, role: 'owner', paused: true, dailyLimit: 3 }]);
    assert.equal(a.role, 'friend');
    assert.deepEqual([b.role, b.paused, b.dailyLimit], ['owner', false, 0]);
  });

  it('keeps the first owner when a second one is added, and refuses to remove the last', async () => {
    const { svc } = service();
    await assert.rejects(svc.update(OWNER, { role: 'friend' }), /at least one number/i);
    const both = await svc.update(FRIEND, { role: 'owner' });
    assert.deepEqual(both.map(m => m.role), ['owner', 'owner']);
    const demoted = await svc.update(OWNER, { role: 'friend' });
    assert.deepEqual([demoted[0].role, demoted[0].canPost, demoted[0].dailyLimit], ['friend', false, DEFAULT_FRIEND_DAILY_LIMIT]);
  });

  it('rejects bad input and unknown numbers', async () => {
    const { svc } = service();
    await assert.rejects(svc.update(FRIEND, { dailyLimit: -1 }), /daily limit/i);
    await assert.rejects(svc.update(FRIEND, { canPost: 'yes' }), /true or false/i);
    await assert.rejects(svc.update('447700900123', { name: 'x' }), /not on the allowed list/i);
  });

  it('counts memes being made towards the daily limit and frees a failed one', async () => {
    const { svc } = service();
    const member = { ...resolveMembers(LIST)[1], dailyLimit: 2 };
    const one = await svc.reserve(member);
    const two = await svc.reserve(member);
    assert.ok(one && two);
    assert.equal(await svc.reserve(member), null);
    two.release();
    two.release();
    await one.done('m1', 'hello');
    const three = await svc.reserve(member);
    assert.ok(three);
    await three.done('m2', 'again');
    assert.equal(await svc.reserve(member), null);
  });

  it('lists the activity of one person on its own', async () => {
    const { svc } = service();
    await svc.record(OWNER, 'made', 'm1', 'one');
    await svc.record(FRIEND, 'made', 'm2', 'two');
    assert.deepEqual((await svc.recent(FRIEND)).map(a => a.memeId), ['m2']);
    assert.equal((await svc.recent()).length, 2);
  });

  it('starts a new day at midnight of the bot time zone', () => {
    assert.equal(dayIn('Asia/Kolkata', new Date('2026-12-05T18:29:00Z')), '2026-12-05');
    assert.equal(dayIn('Asia/Kolkata', new Date('2026-12-05T18:30:00Z')), '2026-12-06');
  });

  it('will not let a friend publish, sign in, or touch planned posts', async () => {
    const { svc } = service();
    const sent: string[] = [];
    let published = 0;
    const loginCalls: boolean[] = [];
    const login: any = { challenges: { knows: () => false }, onWhatsAppText: async (_p: string, _t: string, allowed: boolean) => (loginCalls.push(allowed), null) };
    const creds: any = { getEffective: async () => ({ allowedPhone: LIST }) };
    const wa: any = new WhatsAppService({} as any, {} as any, { publishMeme: async () => (published++, {}) } as any, {} as any, {} as any, {} as any, creds, undefined, login, undefined, undefined, undefined, svc);
    wa.sendTextMessage = async (_to: string, text: string) => (sent.push(text), true);

    await wa.publishCurrent({ lastGeneratedMemeId: 'm1' }, FRIEND);
    assert.equal(published, 0);
    assert.match(sent[sent.length - 1], /not switched on/);

    await wa.listPlannedPosts({}, FRIEND);
    assert.match(sent[sent.length - 1], /only the owner/i);

    assert.equal(await wa.answerSignIn(FRIEND, { type: 'text', text: { body: 'Login 482915' } }, true, true), true);
    assert.deepEqual(loginCalls, [false], 'the code is never approved');
    assert.match(sent[sent.length - 1], /only the owner can sign in/i);
    assert.equal(await wa.answerSignIn(FRIEND, { type: 'text', text: { body: 'help' } }, true, true), false);
  });

  it('answers a paused friend with nothing but that', async () => {
    const { svc } = service();
    await svc.update(FRIEND, { paused: true });
    const sent: string[] = [];
    const creds: any = { getEffective: async () => ({ allowedPhone: LIST }) };
    const wa: any = new WhatsAppService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, creds, undefined, undefined, undefined, undefined, undefined, svc);
    wa.sendTextMessage = async (_to: string, text: string) => (sent.push(text), true);
    await wa.handleUserMessage(FRIEND, { type: 'text', text: { body: 'help' } });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /paused/);
  });
});
