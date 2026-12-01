/**
 * Offline tests for the Claude API engine used for the helper tasks. Anthropic's API is faked with a
 * replacement for fetch; nothing leaves the machine and no real key is used.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { VisionCliRunner, VisionError, VisionPurpose } from '../vision/vision-cli.runner';
import { buildClaudeRequest, redactClaudeKey } from '../vision/vision-claude-api';
import { describeConfig, loadConfig } from '../config/app-config';
import { buildChildEnv } from '../vision/vision-sandbox';

const KEY = 'sk-ant-api03-TEST' + 'k'.repeat(40);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const ENV = { VISION_HELPER_BACKEND: 'claude-api', ANTHROPIC_API_KEY: KEY, VISION_BACKEND: 'gemini-api' };
const realFetch = globalThis.fetch;

const visionCfg = (env: Record<string, string> = ENV, over: Record<string, unknown> = {}) =>
  ({ ...loadConfig(env as any).vision, maxAttempts: 2, timeoutMs: 30_000, ...over }) as any;
const runner = (env: Record<string, string> = ENV, over: Record<string, unknown> = {}) => new VisionCliRunner().useConfig(visionCfg(env, over));

type Reply = { status: number; body: any };
function mockFetch(reply: Reply) {
  const calls: { url: string; headers: Headers; body: any }[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    // retry-after-ms keeps the SDK's own retries instant
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
  }) as any;
  return calls;
}
const message = (content: unknown[], extra: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: { id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content, stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 60 }, ...extra }
});
const answer = (text: string) => message([{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text }]);
const apiError = (status: number, type: string, msg: string): Reply => ({ status, body: { type: 'error', error: { type, message: msg } } });

const task = (over: Record<string, unknown> = {}) => ({
  purpose: 'reaction_tagging' as VisionPurpose,
  model: 'gemini-3.8-flash-low',
  prompt: 'Look at {{IMAGE:reaction.jpg}} and answer as JSON.',
  images: [{ name: 'reaction.jpg', data: JPEG }],
  validate: (j: any) => j as { ok: boolean },
  ...over
});

describe('Claude helper engine', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('sends the image in place, the key only in a header, no tools, and asks for a fallback on refusal', async () => {
    const calls = mockFetch(answer('```json\n{"ok":true}\n```'));
    const { value, calls: meta } = await runner().runJsonTask(task());
    assert.deepEqual(value, { ok: true });

    const c = calls[0];
    assert.match(c.url, /^https?:\/\/[^?]+\/v1\/messages/);
    assert.ok(!c.url.includes(KEY));
    // which auth header carries it is the SDK's choice (it differs between SDK versions)
    assert.ok([c.headers.get('x-api-key'), c.headers.get('authorization')].some(h => h?.endsWith(KEY)));
    assert.ok(!JSON.stringify(c.body).includes(KEY));
    assert.match(c.headers.get('anthropic-beta') || '', /server-side-fallback-2026-07-01/);
    assert.deepEqual(Object.keys(c.body).sort(), ['fallbacks', 'max_tokens', 'messages', 'model', 'output_config']);
    assert.equal(c.body.model, 'claude-sonnet-5-5');
    assert.equal(c.body.fallbacks, 'default');
    assert.deepEqual(c.body.output_config, { effort: 'low' });
    const content = c.body.messages[0].content;
    assert.deepEqual(content.map((b: any) => b.type), ['text', 'text', 'image', 'text']);
    assert.deepEqual(content[2].source, { type: 'base64', media_type: 'image/jpeg', data: JPEG.toString('base64') });

    assert.equal(meta[0].model, 'claude-sonnet-5-5', 'telemetry shows the model that really ran');
    assert.deepEqual([meta[0].inputTokens, meta[0].outputTokens], [900, 60]);
  });

  it('takes only the helper tasks: analysis and picture checks stay on the main engine', () => {
    const r = runner();
    for (const p of ['reaction_tagging', 'reaction_suggestion', 'instruction_interpretation'] as const) assert.equal(r.engineFor(p), 'claude-api');
    for (const p of ['reference_analysis', 'candidate_verification', 'probe'] as const) assert.equal(r.engineFor(p), 'gemini-api');
    assert.equal(r.engineFor(), 'gemini-api');
  });

  it('is off unless chosen: a key on its own changes nothing', () => {
    const r = runner({ ANTHROPIC_API_KEY: KEY, VISION_BACKEND: 'gemini-api' });
    assert.equal(r.engineFor('reaction_tagging'), 'gemini-api');
    assert.equal(r.describe().helper, null);
  });

  it('works for helper tasks even when the main engine is not set up, and the reverse', async () => {
    const r = runner();
    assert.equal(r.isConfigured(), false);
    assert.equal(r.isConfigured('reaction_tagging'), true);
    assert.deepEqual(r.describe().helper, { backend: 'claude-api', configured: true, model: 'claude-sonnet-5-5' });
    const noKey = runner({ VISION_HELPER_BACKEND: 'claude-api', VISION_BACKEND: 'gemini-api', GEMINI_API_KEY: 'AIzaSy' + 'g'.repeat(33) });
    assert.equal(noKey.isConfigured(), true);
    assert.equal(noKey.isConfigured('reaction_tagging'), false);
    await assert.rejects(() => noKey.runJsonTask(task()), (e: any) => e.code === 'NOT_CONFIGURED' && /ANTHROPIC_API_KEY/.test(e.message));
  });

  it('reads the model and effort from the environment; "off" and older models leave settings out', () => {
    const v = visionCfg({ ...ENV, CLAUDE_MODEL: 'claude-haiku-5-5', CLAUDE_EFFORT: 'MEDIUM' });
    assert.deepEqual(v.claude, { model: 'claude-haiku-5-5', effort: 'medium' });
    assert.equal(visionCfg({ ...ENV, CLAUDE_EFFORT: 'nonsense' }).claude.effort, 'low');
    const plain = buildClaudeRequest('text only', undefined, { model: 'claude-haiku-4-5', effort: 'off' });
    assert.equal(plain.output_config, undefined);
    assert.equal(plain.fallbacks, undefined);
    assert.equal(plain.betas, undefined);
  });

  it('a rejected key is reported once and never shown', async () => {
    const calls = mockFetch(apiError(401, 'authentication_error', `invalid x-api-key ${KEY}`));
    await assert.rejects(
      () => runner().runJsonTask(task()),
      (e: any) => e instanceof VisionError && e.code === 'AUTH' && !e.message.includes(KEY) && e.calls?.length === 1
    );
    assert.equal(calls.length, 1, 'not retried');
  });

  it('an unknown model and a billing problem are not retried', async () => {
    let calls = mockFetch(apiError(404, 'not_found_error', 'model: claude-nope'));
    await assert.rejects(() => runner().runJsonTask(task()), (e: any) => e.code === 'NOT_CONFIGURED' && /CLAUDE_MODEL/.test(e.message));
    assert.equal(calls.length, 1);
    calls = mockFetch(apiError(402, 'billing_error', 'credit balance is too low'));
    await assert.rejects(() => runner().runJsonTask(task()), (e: any) => e.code === 'AUTH' && /billing/.test(e.message));
    assert.equal(calls.length, 1);
  });

  it('an overload is retried by the SDK and by the task loop, then reported', async () => {
    const calls = mockFetch(apiError(529, 'overloaded_error', 'Overloaded'));
    await assert.rejects(() => runner().runJsonTask(task()), (e: any) => e.code === 'CLI_ERROR' && e.retryable && e.calls?.length === 2);
    assert.equal(calls.length, 6, '2 task attempts of 1 call + 2 SDK retries');
  });

  it('a refusal is reported as such and not retried', async () => {
    const calls = mockFetch(message([], { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'general_harms', explanation: null } }));
    await assert.rejects(() => runner().runJsonTask(task()), (e: any) => e.code === 'BAD_OUTPUT' && !e.retryable && /general_harms/.test(e.message));
    assert.equal(calls.length, 1);
  });

  it('an empty answer is tried again', async () => {
    const calls = mockFetch(message([], { stop_reason: 'max_tokens' }));
    await assert.rejects(() => runner().runJsonTask(task()), (e: any) => e.code === 'BAD_OUTPUT' && e.calls?.length === 2);
    assert.equal(calls.length, 2);
  });

  it('gives up at the task time limit', async () => {
    globalThis.fetch = ((_url: any, init: any) =>
      new Promise((_resolve, reject) => {
        const stop = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init.signal?.aborted) stop();
        else init.signal?.addEventListener('abort', stop);
      })) as any;
    await assert.rejects(() => runner().runJsonTask(task({ timeoutMs: 60, maxAttempts: 1 })), (e: any) => e.code === 'TIMEOUT');
  });

  it('refuses unsafe or missing images before anything is sent', async () => {
    const calls = mockFetch(answer('{"ok":true}'));
    await assert.rejects(() => runner().runJsonTask(task({ images: [{ name: '../evil.jpg', data: JPEG }] })), /Unsafe image name/);
    await assert.rejects(() => runner().runJsonTask(task({ images: [] })), /not provided/);
    assert.equal(calls.length, 0);
  });

  it('the key is redacted from messages and the config summary, and never reaches the CLI', () => {
    assert.ok(!redactClaudeKey(`bad ${KEY}`).includes(KEY));
    assert.ok(!JSON.stringify(describeConfig(loadConfig(ENV as any))).includes(KEY));
    assert.equal(buildChildEnv('C:\\iso\\home', { ANTHROPIC_API_KEY: KEY }).ANTHROPIC_API_KEY, undefined);
  });
});
