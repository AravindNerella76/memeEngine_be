/**
 * Times typed in the WhatsApp chat are read in the owner's zone, exactly, and anything that could mean two things is
 * asked about (these times decide when a post goes public). The clock is fixed: Tuesday 1 Dec 2026, 6:00 PM in India.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeWhen, parseScheduleTime, shortWhen, untilText, zonedTime } from '../services/whatsapp-schedule-time';

const IST = 'Asia/Kolkata';
const NOW = new Date('2026-12-01T12:30:00Z'); // Tue 1 Dec 2026, 18:00 IST

function at(text: string, now = NOW, tz = IST): string {
  const r = parseScheduleTime(text, tz, now);
  assert.ok('at' in r, `"${text}" should be understood, got: ${'error' in r ? r.error : ''}`);
  return (r as { at: Date }).at.toISOString();
}

function refused(text: string, pattern: RegExp, now = NOW): void {
  const r = parseScheduleTime(text, IST, now);
  assert.ok('error' in r, `"${text}" should be refused, got ${'at' in r ? r.at.toISOString() : ''}`);
  assert.match((r as { error: string }).error, pattern);
}

describe('times typed in the chat', () => {
  it('a time alone: today when it is still ahead, otherwise tomorrow', () => {
    assert.equal(at('7pm'), '2026-12-01T13:30:00.000Z');
    assert.equal(at('7:30 PM'), '2026-12-01T14:00:00.000Z');
    assert.equal(at('at 7.30pm'), '2026-12-01T14:00:00.000Z');
    assert.equal(at('5pm'), '2026-12-02T11:30:00.000Z', '5 PM has passed today');
    assert.equal(at('19:30'), '2026-12-01T14:00:00.000Z');
    assert.equal(at('09:00'), '2026-12-02T03:30:00.000Z');
    assert.equal(at('noon'), '2026-12-02T06:30:00.000Z');
    assert.equal(at('midnight'), '2026-12-01T18:30:00.000Z', 'the midnight at the end of today');
  });

  it('named days: today, tonight, tomorrow, weekdays', () => {
    assert.equal(at('tomorrow 9am'), '2026-12-02T03:30:00.000Z');
    assert.equal(at('tmrw at 9:30 am'), '2026-12-02T04:00:00.000Z');
    assert.equal(at('tonight 9'), '2026-12-01T15:30:00.000Z');
    assert.equal(at('9 in the evening'), '2026-12-01T15:30:00.000Z');
    assert.equal(at('tomorrow morning 8'), '2026-12-02T02:30:00.000Z');
    assert.equal(at('fri 6:30pm'), '2026-12-04T13:00:00.000Z');
    assert.equal(at('on Friday at 6:30 pm'), '2026-12-04T13:00:00.000Z');
    assert.equal(at('tuesday 8pm'), '2026-12-01T14:30:00.000Z', 'today is Tuesday and 8 PM is ahead');
    assert.equal(at('tuesday 5pm'), '2026-12-08T11:30:00.000Z', 'today is Tuesday but 5 PM has passed: next week');
    assert.equal(at('next tuesday 8pm'), '2026-12-08T14:30:00.000Z');
    assert.equal(at('day after tomorrow 10am'), '2026-12-03T04:30:00.000Z');
  });

  it('dates: "5 dec", "dec 5", day/month numbers, ISO; a date already past this year is next year', () => {
    assert.equal(at('5 dec 18:00'), '2026-12-05T12:30:00.000Z');
    assert.equal(at('Dec 5th 6pm'), '2026-12-05T12:30:00.000Z');
    assert.equal(at('5/12 6pm'), '2026-12-05T12:30:00.000Z', 'day/month, as written in India');
    assert.equal(at('2026-12-05 18:00'), '2026-12-05T12:30:00.000Z');
    assert.equal(at('3 jan 9am'), '2027-01-03T03:30:00.000Z');
  });

  it('relative: "in 2 hours", "in 45 min", "in half an hour"', () => {
    assert.equal(at('in 2 hours'), '2026-12-01T14:30:00.000Z');
    assert.equal(at('in 45 min'), '2026-12-01T13:15:00.000Z');
    assert.equal(at('in half an hour'), '2026-12-01T13:00:00.000Z');
    assert.equal(at('in 2 days'), '2026-12-03T12:30:00.000Z');
  });

  it('a tapped suggestion carries the exact instant', () => {
    assert.equal(at('2026-12-02T13:30:00.000Z'), '2026-12-02T13:30:00.000Z');
  });

  it('asks instead of guessing morning or night', () => {
    refused('9:30', /9:30 \*AM\* or 9:30 \*PM\*/);
    refused('10:30', /AM\* or .*PM/);
    refused('7', /7 \*AM\* or 7 \*PM\*/);
  });

  it('refuses what is not a usable time, saying why', () => {
    refused('today 5pm', /has passed/);
    refused('31 feb 9am', /no such date/);
    refused('sometime soon', /could not read/);
    refused('', /When should it go out/);
    refused('13pm', /hour is 1 to 12/);
    refused('fri', /At what time/);
    refused('1 dec 2027 9am', /up to 180 days/);
    refused('in 30 seconds', /could not read|When/);
  });

  it('works across a daylight-saving change (London, the night the clocks go forward)', () => {
    const london = 'Europe/London';
    const sat = new Date('2026-03-28T12:00:00Z'); // Saturday; clocks go forward early on Sunday 29 March
    assert.equal(at('tomorrow 9am', sat, london), '2026-03-29T08:00:00.000Z', '9 AM summer time');
    assert.equal(at('5pm', sat, london), '2026-03-28T17:00:00.000Z', '5 PM winter time');
    assert.equal(zonedTime(2026, 3, 29, 1, 30, london).toISOString(), '2026-03-29T01:30:00.000Z', 'a time in the gap moves forward like a clock');
  });

  it('shows a time back in words, with the zone, and short enough for a button', () => {
    const today7 = new Date('2026-12-01T13:30:00Z');
    assert.equal(describeWhen(today7, IST, NOW), 'today at 7:00 PM IST');
    assert.equal(describeWhen(new Date('2026-12-02T03:30:00Z'), IST, NOW), 'tomorrow at 9:00 AM IST');
    assert.equal(describeWhen(new Date('2026-12-04T13:00:00Z'), IST, NOW), 'Fri 4 Dec at 6:30 PM IST');
    assert.equal(shortWhen(today7, IST, NOW), 'Today 7 PM');
    assert.equal(shortWhen(new Date('2026-12-04T13:00:00Z'), IST, NOW), 'Fri 6:30 PM');
    assert.ok(shortWhen(new Date('2026-12-02T03:30:00Z'), IST, NOW).length <= 20);
    assert.equal(untilText(today7, NOW), 'in 1 h');
    assert.equal(untilText(new Date('2026-12-01T13:15:00Z'), NOW), 'in 45 min');
  });
});
