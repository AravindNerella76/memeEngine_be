/**
 * Claude API backend for the HELPER tasks: reaction tagging, reaction suggestions and reading edit
 * instructions. Switched on with VISION_HELPER_BACKEND=claude-api; the main vision engine (CLI or
 * Gemini) keeps doing everything else.
 *
 * Reference analysis and candidate verification are deliberately not routed here: both name or confirm
 * real people from their faces, which Claude does not do.
 *
 * Safety by construction: the request carries only text and images and NO tools. The answer is validated
 * by the caller exactly as for the other engines. The key is redacted from every message.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { VisionPurpose } from './vision-cli.runner';
import { buildGeminiRequestBody } from './vision-gemini-api';

export const CLAUDE_DEFAULT_MODEL = 'claude-sonnet-5-5';
export const CLAUDE_MAX_OUTPUT_TOKENS = 16000;

/** The only task kinds that may go to Claude. */
export const CLAUDE_HELPER_PURPOSES: readonly VisionPurpose[] = ['reaction_tagging', 'reaction_suggestion', 'instruction_interpretation'];

/** "off" omits the setting (for models that have no effort levels). */
export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'off';
export const CLAUDE_EFFORT_LEVELS: ClaudeEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'off'];

export interface ClaudeModelSettings {
  model: string;
  effort: ClaudeEffort;
}

/** Models that accept `fallbacks: "default"` (a declined request is retried by the API on another model). */
const FALLBACK_MODEL_RE = /^claude-(sonnet-5-5|opus-5-5|opus-5|fable-5-1|fable-5-2)$/;

/**
 * One user message: the prompt's {{IMAGE:name}} markers become the images, in place, each after a short
 * label. Throws for an unsafe image name or a marker without an image (never retried).
 */
export function buildClaudeRequest(
  prompt: string,
  images: { name: string; data: Buffer }[] | undefined,
  settings: ClaudeModelSettings
): Anthropic.Beta.Messages.MessageCreateParamsNonStreaming {
  // The placeholder rules are the same for both APIs; only the shape of an image block differs.
  const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = buildGeminiRequestBody(prompt, images, 'off').contents[0].parts.map(p =>
    p.inlineData
      ? { type: 'image', source: { type: 'base64', media_type: p.inlineData.mimeType, data: p.inlineData.data } }
      : { type: 'text', text: p.text }
  );
  return {
    model: settings.model,
    max_tokens: CLAUDE_MAX_OUTPUT_TOKENS,
    messages: [{ role: 'user', content }],
    ...(settings.effort !== 'off' ? { output_config: { effort: settings.effort } } : {}),
    ...(FALLBACK_MODEL_RE.test(settings.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {})
  };
}

/** Removes the key (and anything shaped like one) from text that may be logged or shown. */
export function redactClaudeKey(text: string, key?: string): string {
  let out = String(text ?? '');
  if (key) out = out.split(key).join('***');
  return out.replace(/sk-ant-[0-9A-Za-z_-]{10,}/g, '***');
}

export interface ClaudeFailure {
  code: 'AUTH' | 'NOT_CONFIGURED' | 'TIMEOUT' | 'CLI_ERROR' | 'BAD_OUTPUT';
  message: string;
  /** The outer attempt loop may try the whole task again. */
  retryable: boolean;
}

/** Turns an SDK error (after the SDK's own retries) into a user-readable failure and a retry decision. */
export function classifyClaudeError(err: unknown, key?: string, model?: string): ClaudeFailure {
  const detail = redactClaudeKey(String((err as any)?.message || err).replace(/\s+/g, ' ').trim(), key).slice(0, 240);
  // the first two are subclasses of APIError, so they are checked before it
  if (err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError) {
    return { code: 'TIMEOUT', message: 'Claude did not answer in time', retryable: true };
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return { code: 'CLI_ERROR', message: `Could not reach the Claude API: ${detail}`, retryable: true };
  }
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return { code: 'AUTH', message: `Anthropic rejected the API key (${detail}). Check ANTHROPIC_API_KEY.`, retryable: false };
  }
  if (err instanceof Anthropic.NotFoundError) {
    return { code: 'NOT_CONFIGURED', message: `The Claude model "${model || 'configured'}" was not found (${detail}). Set CLAUDE_MODEL to a model your key can use.`, retryable: false };
  }
  if (err instanceof Anthropic.RateLimitError) {
    return { code: 'CLI_ERROR', message: `Claude API rate limit reached: ${detail}`, retryable: true };
  }
  if (err instanceof Anthropic.APIError) {
    // 402 is a billing problem: it fails every request the same way, like a bad key
    if (err.status === 402) return { code: 'AUTH', message: `Anthropic reports a billing problem: ${detail}`, retryable: false };
    if (typeof err.status === 'number' && err.status >= 500) return { code: 'CLI_ERROR', message: `Claude API error: ${detail}`, retryable: true };
    return { code: 'CLI_ERROR', message: `Claude API rejected the request: ${detail}`, retryable: false };
  }
  return { code: 'CLI_ERROR', message: `Claude request failed: ${detail}`, retryable: true };
}

export interface ClaudeParsed {
  text: string;
  /** The model that answered (differs from the requested one after a server-side fallback). */
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
}

export type ClaudeParseResult = { ok: true; value: ClaudeParsed } | { ok: false; failure: ClaudeFailure };

/** Reads a response: why it stopped first, then the answer text (thinking blocks excluded) and token counts. */
export function parseClaudeResponse(res: Anthropic.Beta.Messages.BetaMessage): ClaudeParseResult {
  if (res.stop_reason === 'refusal') {
    const category = res.stop_details?.type === 'refusal' ? res.stop_details.category : null;
    return { ok: false, failure: { code: 'BAD_OUTPUT', message: `Claude declined this request${category ? ` (${category})` : ''}.`, retryable: false } };
  }
  let text = '';
  for (const block of res.content || []) if (block.type === 'text') text += block.text;
  if (!text.trim()) {
    return { ok: false, failure: { code: 'BAD_OUTPUT', message: `Claude returned an empty answer${res.stop_reason === 'max_tokens' ? ' (cut off at the length limit)' : ''}.`, retryable: true } };
  }
  return {
    ok: true,
    value: {
      text,
      model: res.model,
      inputTokens: res.usage?.input_tokens,
      outputTokens: res.usage?.output_tokens,
      thinkingTokens: res.usage?.output_tokens_details?.thinking_tokens
    }
  };
}
