/**
 * Phone notifications (the mobile app, through Expo's push service), tested with fake devices and a fake Expo:
 * who gets told, what is sent, and how phones that are gone or signed out are handled.
 */
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { EXPO_PUSH_URL, PushService } from '../services/push.service';
import { validateExpoRegistration } from '../security/request-validation';
import { loadConfig, setConfigForTests } from '../config/app-config';

const TOKEN_A = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const TOKEN_B = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

/** Just enough of a Mongoose model for the phone list. */
function fakeModel(rows: any[]) {
  const deleted: string[] = [];
  const updated: any[] = [];
  return {
    rows,
    deleted,
    updated,
    find: (filter: any) => {
      const out = rows.filter(r => (filter._id ? r._id === filter._id : filter.kinds ? r.kinds.includes(filter.kinds) : true));
      const q: any = Promise.resolve(out);
      q.sort = () => ({ lean: () => Promise.resolve(out) });
      return q;
    },
    deleteOne: (f: any) => (deleted.push(f._id), Promise.resolve({ deletedCount: 1 })),
    updateOne: (f: any, u: any) => (updated.push({ id: f._id, set: u.$set }), Promise.resolve({ modifiedCount: 1 }))
  };
}

describe('phone notifications (Expo)', () => {
  let svc: any;
  let phones: ReturnType<typeof fakeModel>;
  let sent: any[];

  beforeEach(() => {
    setConfigForTests(loadConfig({ AUTH_ENABLED: 'false', EXPO_ACCESS_TOKEN: 'expo-secret' }));
    sent = [];
    phones = fakeModel([
      { _id: 'p1', token: TOKEN_A, sessionHash: 's1', platform: 'android', deviceName: 'Pixel', kinds: ['meme', 'security'], failures: 0 },
      { _id: 'p2', token: TOKEN_B, sessionHash: 's2', platform: 'ios', deviceName: '', kinds: ['security'], failures: 9 }
    ]);
    svc = Object.create(PushService.prototype);
    svc.logger = new Logger('test');
    svc.devices = fakeModel([]); // no browsers
    svc.expoDevices = phones;
    svc.keyModel = { findOne: () => ({ lean: async () => null }) };
    svc.crypto = undefined; // no web push keys: browsers are skipped, phones still get told
    svc.auth = { liveSessionHashes: async (h: string[]) => new Set(h) };
  });
  after(() => setConfigForTests(null));

  it('sends to the phones that want this kind, through Expo only, with the link to open', async () => {
    svc.expoFetch = async (messages: any[], token?: string) => (sent.push({ messages, token }), { status: 200, body: { data: messages.map(() => ({ status: 'ok', id: 'x' })) } });
    const r = await svc.send('meme', { title: 'Your meme is ready', body: 'Tap to see it', url: '/meme/abc', tag: 'job-1', image: '/api/memes/abc/thumb' });
    assert.deepEqual(r, { sent: 1, removed: 0, failed: 0 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].token, 'expo-secret', 'the optional access token is sent when set');
    const m = sent[0].messages[0];
    assert.equal(m.to, TOKEN_A, 'only the phone that wants meme notifications');
    assert.deepEqual(m.data, { url: '/meme/abc', kind: 'meme', tag: 'job-1', image: '/api/memes/abc/thumb' });
    assert.equal(m.priority, 'default');
    assert.equal(EXPO_PUSH_URL, 'https://exp.host/--/api/v2/push/send');
    assert.equal(phones.updated[0].set.failures, 0);
  });

  it('security alerts are urgent and reach every phone that wants them', async () => {
    svc.expoFetch = async (messages: any[]) => (sent.push(messages), { status: 200, body: { data: messages.map(() => ({ status: 'ok' })) } });
    const r = await svc.send('security', { title: 'New sign-in', body: 'Chrome on Windows', url: '/settings', tag: 'signin', requireInteraction: true });
    assert.equal(r.sent, 2);
    assert.ok(sent[0].every((m: any) => m.priority === 'high' && m.channelId === 'security'));
  });

  it('a phone Expo says is gone is forgotten; other failures are counted, and the tenth one removes it', async () => {
    svc.expoFetch = async () => ({ status: 200, body: { data: [{ status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }, { status: 'error', message: 'Rate exceeded', details: { error: 'MessageRateExceeded' } }] } });
    const r = await svc.send('security', { title: 't', body: 'b', url: '/', tag: 't' });
    assert.deepEqual(r, { sent: 0, removed: 1, failed: 1 });
    assert.deepEqual(phones.deleted.sort(), ['p1', 'p2'], 'p1 is gone; p2 failed for the tenth time');
  });

  it('when Expo cannot be reached nothing throws: the phones are counted as failed', async () => {
    svc.expoFetch = async () => {
      throw new TypeError('fetch failed');
    };
    const r = await svc.send('security', { title: 't', body: 'b', url: '/', tag: 't' });
    assert.deepEqual(r, { sent: 0, removed: 0, failed: 2 });
  });

  it('a phone whose sign-in ended gets nothing', async () => {
    setConfigForTests(loadConfig({}));
    svc.auth = { liveSessionHashes: async () => new Set(['s2']) };
    svc.expoFetch = async (messages: any[]) => (sent.push(messages), { status: 200, body: { data: messages.map(() => ({ status: 'ok' })) } });
    await svc.send('security', { title: 't', body: 'b', url: '/', tag: 't' });
    assert.deepEqual(sent[0].map((m: any) => m.to), [TOKEN_B]);
  });

  it('phones are listed with the browsers, named so the owner recognises them', async () => {
    const list = await svc.list();
    assert.deepEqual(list.map((d: any) => [d.device, d.channel]), [['Pixel (mobile app)', 'phone'], ['iPhone (mobile app)', 'phone']]);
  });
});

describe('registering a phone', () => {
  it('only real Expo push tokens are accepted', () => {
    assert.equal(validateExpoRegistration({ token: TOKEN_A, platform: 'android', deviceName: '  Pixel   8 ' }).deviceName, 'Pixel 8');
    assert.equal(validateExpoRegistration({ token: 'ExpoPushToken[abcdefghijkl]' }).platform, 'other');
    for (const token of ['https://evil.example/push', 'ExponentPushToken[]', 'ExponentPushToken[a b]', '', 42, { $ne: null }]) {
      assert.throws(() => validateExpoRegistration({ token }), /Expo push token/, String(token));
    }
    assert.throws(() => validateExpoRegistration({ token: TOKEN_A, platform: 'windows-phone' }), /platform/);
  });
});
