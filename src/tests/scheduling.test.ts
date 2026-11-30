/**
 * The post planner's rules that need no database: what a planned post may look like (time with its zone, Instagram's
 * caption limits), and which publishing failures are worth trying again.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  validateScheduleCreate,
  validateScheduleQuery,
  validateScheduleUpdate,
  validateCaption,
  validateTimeZone,
  validateInsightsQuery,
  Errors,
  CAPTION_MAX
} from '../security/request-validation';
import { InstagramApiError, isTransientPublishError, metaError } from '../services/instagram-publisher.service';

const NOW = new Date('2026-12-01T10:00:00Z');
const MEME = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e';
const body = (o: object = {}) => ({ memeId: MEME, caption: 'Idi maa style', scheduledFor: '2026-12-01T19:30:00+05:30', ...o });
const message = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e: any) {
    return String(e.getResponse?.().message ?? e.message);
  }
  return '';
};

describe('planning a post: what is accepted', () => {
  it('a meme, a caption and a time with its zone; the caption is trimmed, nothing else changes', () => {
    const v = validateScheduleCreate(body({ caption: '  ఇది మా స్టైల్ 🔥  ' }), NOW);
    assert.equal(v.memeId, MEME);
    assert.equal(v.caption, 'ఇది మా స్టైల్ 🔥');
    assert.equal(v.scheduledFor.toISOString(), '2026-12-01T14:00:00.000Z', '19:30 in India is 14:00 UTC');
    assert.equal(v.kind, 'image');
    assert.equal(v.force, false);
    assert.equal(v.versionNumber, undefined, 'no version = the version current at scheduling time');
  });

  it('a time without its zone is refused (19:30 must never be read in the server\'s zone)', () => {
    assert.throws(() => validateScheduleCreate(body({ scheduledFor: '2026-12-01T19:30:00' }), NOW), /with its zone/);
    assert.throws(() => validateScheduleCreate(body({ scheduledFor: 'tomorrow evening' }), NOW), BadRequestException);
    assert.throws(() => validateScheduleCreate(body({ scheduledFor: 1764597000000 }), NOW), BadRequestException);
  });

  it('the past, the next minute and more than 180 days ahead are refused', () => {
    assert.match(message(() => validateScheduleCreate(body({ scheduledFor: '2026-12-01T09:00:00Z' }), NOW)), /at least a minute/);
    assert.match(message(() => validateScheduleCreate(body({ scheduledFor: '2026-12-01T10:00:30Z' }), NOW)), /at least a minute/);
    assert.match(message(() => validateScheduleCreate(body({ scheduledFor: '2027-07-01T10:00:00Z' }), NOW)), /180 days/);
    assert.doesNotThrow(() => validateScheduleCreate(body({ scheduledFor: '2026-12-01T10:02:00Z' }), NOW));
  });

  it('Instagram\'s caption limits are checked before anything is stored', () => {
    assert.match(message(() => validateScheduleCreate(body({ caption: '   ' }), NOW)), /caption is required/);
    assert.match(message(() => validateScheduleCreate(body({ caption: 'x'.repeat(CAPTION_MAX + 1) }), NOW)), /2200/);
    const tags31 = Array.from({ length: 31 }, (_, i) => `#tag${i}`).join(' ');
    assert.match(message(() => validateScheduleCreate(body({ caption: `Punch ${tags31}` }), NOW)), /31 hashtags; Instagram allows 30/);
    const tags30 = Array.from({ length: 30 }, (_, i) => `#tag${i}`).join(' ');
    assert.doesNotThrow(() => validateScheduleCreate(body({ caption: `Punch ${tags30}` }), NOW));
    assert.doesNotThrow(() => validateCaption('C# is a language and #1 fan', new Errors()), 'a # inside a word is not a hashtag');
  });

  it('ids, kinds and flags are checked', () => {
    assert.throws(() => validateScheduleCreate(body({ memeId: '../../etc' }), NOW), /memeId/);
    assert.throws(() => validateScheduleCreate(body({ memeId: { $ne: null } }), NOW), /memeId/);
    assert.throws(() => validateScheduleCreate(body({ kind: 'story' }), NOW), /kind/);
    assert.throws(() => validateScheduleCreate(body({ force: 'yes' }), NOW), /force/);
    assert.throws(() => validateScheduleCreate(body({ versionNumber: 0 }), NOW), /versionNumber/);
    assert.equal(validateScheduleCreate(body({ kind: 'reel', force: true, versionNumber: 3 }), NOW).versionNumber, 3);
  });

  it('a change needs something to change', () => {
    assert.throws(() => validateScheduleUpdate({}, NOW), /Nothing to change/);
    assert.equal(validateScheduleUpdate({ caption: ' New ' }, NOW).caption, 'New');
    assert.equal(validateScheduleUpdate({ scheduledFor: '2026-12-02T08:00:00Z' }, NOW).scheduledFor!.toISOString(), '2026-12-02T08:00:00.000Z');
  });

  it('calendar queries: dates, statuses and sizes are checked', () => {
    const q = validateScheduleQuery({ from: '2026-12-01T00:00:00Z', to: '2026-12-31T23:59:59Z', status: 'scheduled,failed' });
    assert.deepEqual(q.status, ['scheduled', 'failed']);
    assert.equal(q.limit, 200);
    assert.throws(() => validateScheduleQuery({ status: 'scheduled,$where' }), /status/);
    assert.throws(() => validateScheduleQuery({ from: '2026-12-31T00:00:00Z', to: '2026-12-01T00:00:00Z' }), /before/);
    assert.throws(() => validateScheduleQuery({ from: '2025-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }), /400 days/);
    assert.throws(() => validateScheduleQuery({ from: 'not a date' }), /from/);
  });

  it('time zones are real zone names', () => {
    const e = new Errors();
    assert.equal(validateTimeZone('Asia/Kolkata', e), 'Asia/Kolkata');
    assert.equal(validateTimeZone('UTC', e), 'UTC');
    assert.equal(validateTimeZone(undefined, e), null);
    assert.equal(e.list.length, 0);
    validateTimeZone('Mars/Olympus_Mons', e);
    validateTimeZone('Asia/Kolkata; drop', e);
    assert.equal(e.list.length, 2);
    assert.equal(validateInsightsQuery({}).tz, 'UTC');
    assert.equal(validateInsightsQuery({ tz: 'Asia/Kolkata', days: '30' }).days, 30);
    assert.throws(() => validateInsightsQuery({ days: '9999' }), /days/);
  });
});

describe('publishing failures: try again later, or stop and say why', () => {
  it('Meta\'s temporary errors (busy, rate limits, 5xx) are worth another try', () => {
    assert.equal(metaError('x', 500, { message: 'Internal' }).transient, true);
    assert.equal(metaError('x', 400, { code: 4, message: 'Application request limit reached' }).transient, true);
    assert.equal(metaError('x', 400, { code: 9007, is_transient: true, message: 'Media not ready' }).transient, true);
    assert.equal(metaError('x', 429, {}).transient, true);
  });

  it('errors about the post itself are not (trying again would fail the same way)', () => {
    const e = metaError('Meta Graph API error', 400, { code: 36003, message: 'The aspect ratio is not supported.', error_user_msg: 'Pick another picture.' });
    assert.equal(e.transient, false);
    assert.ok(e instanceof BadRequestException, 'still a 400 for whoever asked');
    assert.match(e.message, /^Meta Graph API error: Pick another picture\.$/, 'Meta\'s message for people when there is one');
    assert.equal(e.metaCode, 36003);
  });

  it('classifies what the publisher throws', () => {
    assert.equal(isTransientPublishError(new InstagramApiError('busy', true)), true);
    assert.equal(isTransientPublishError(new InstagramApiError('bad picture', false)), false);
    assert.equal(isTransientPublishError(new TypeError('fetch failed')), true, 'network trouble');
    assert.equal(isTransientPublishError(Object.assign(new Error('connect'), { code: 'ECONNRESET' })), true);
    assert.equal(isTransientPublishError(new ConflictException('A publishing operation is already in progress for this meme version. Please wait.')), true);
    assert.equal(isTransientPublishError(new ConflictException('This meme version was already published to Instagram')), false, 'never post twice');
    assert.equal(isTransientPublishError(new BadRequestException('No connected Instagram account found.')), false);
    assert.equal(isTransientPublishError(new NotFoundException('Meme x not found.')), false);
  });
});
