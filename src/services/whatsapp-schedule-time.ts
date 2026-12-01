/**
 * Times typed in the WhatsApp chat — "7pm", "tomorrow 9am", "fri 6:30pm", "5 dec 18:00", "in 2 hours" — read in the
 * owner's time zone, and the words the bot uses to show a time back ("tomorrow at 9:00 AM IST").
 *
 * Pure functions with no clock of their own (`now` is passed in), so every case is tested exactly. A time that could
 * mean two things ("9:30" — morning or evening?) is asked about, never guessed: these times decide when a post goes
 * public. Numeric dates are day/month ("5/12" is 5 December), as written in India.
 */
import { SCHEDULE_MAX_AHEAD_DAYS, SCHEDULE_MIN_LEAD_MS } from '../security/request-validation';

export type ParsedTime = { at: Date } | { error: string };

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 86_400_000;

/** Examples shown whenever a time is not understood. */
export const TIME_EXAMPLES = '*7pm*, *tomorrow 9am*, *fri 6:30pm*, *5 dec 18:00* or *in 2 hours*';

interface Parts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

/** What the wall clock in `tz` shows at instant `d`. */
export function zoneParts(d: Date, tz: string): Parts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    weekday: 'short',
    hourCycle: 'h23'
  }).formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24, // some ICU versions write midnight as 24
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: WEEKDAYS.indexOf(get('weekday').toLowerCase().slice(0, 3))
  };
}

/** How far `tz` is ahead of UTC at instant `d`, in ms. */
function offsetMs(d: Date, tz: string): number {
  const p = zoneParts(d, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(d.getTime() / 1000) * 1000;
}

/** The instant at which the clock in `tz` shows y-m-d h:mi. (In a daylight-saving gap it moves forward, like a clock.) */
export function zonedTime(y: number, m: number, d: number, h: number, mi: number, tz: string): Date {
  const wall = Date.UTC(y, m - 1, d, h, mi);
  let at = wall - offsetMs(new Date(wall), tz);
  at = wall - offsetMs(new Date(at), tz); // a second pass settles a daylight-saving change between guess and answer
  return new Date(at);
}

/** The calendar date `days` after y-m-d (month and year roll over). */
function addDays(y: number, m: number, d: number, days: number): { y: number; m: number; d: number } {
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function weekdayIndex(word: string): number {
  return WEEKDAYS.indexOf(word.slice(0, 3));
}

function monthIndex(word: string): number {
  return MONTHS.indexOf(word.slice(0, 3)) + 1; // 1-12, 0 when unknown
}

/** A clock time: "7pm", "7:30 pm", "19:30", "09:00", "noon", "midnight"; `part` is a word such as "tonight". */
function readClock(text: string, part: 'am' | 'pm' | null): { h: number; m: number; midnight?: boolean } | { error: string } | null {
  const t = text.trim();
  if (!t) return null;
  if (t === 'noon' || t === 'midday') return { h: 12, m: 0 };
  if (t === 'midnight') return { h: 0, m: 0, midnight: true };
  const c = /^(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?|a|p)?$/.exec(t);
  if (!c) return { error: `I could not read "${text.trim()}" as a time.` };
  let h = Number(c[1]);
  const m = c[2] ? Number(c[2]) : 0;
  const suffix = c[3] ? (c[3].startsWith('a') ? 'am' : 'pm') : part;
  if (m > 59) return { error: `"${t}" is not a time (minutes go up to 59).` };
  if (suffix) {
    if (h < 1 || h > 12) {
      if (c[3]) return { error: `"${t}" is not a time: with AM/PM the hour is 1 to 12.` };
      // "tonight 21:00": a 24-hour time with a word for the part of the day is still clear
      if (h > 23) return { error: `"${t}" is not a time.` };
      return { h, m };
    }
    if (suffix === 'am') h = h === 12 ? 0 : h;
    else h = h === 12 ? 12 : h + 12;
    return { h, m };
  }
  if (h > 23) return { error: `"${t}" is not a time.` };
  // 24-hour clock only when it cannot be anything else: an hour over 12, hour 0, or a leading zero ("09:00"). "10:30"
  // could be morning or night, so it is asked about.
  if (h > 12 || h === 0 || (c[1].length === 2 && c[1][0] === '0')) return { h, m };
  const shown = `${h}${c[2] ? `:${c[2]}` : ''}`;
  return { error: `Is that ${shown} *AM* or ${shown} *PM*? Send it with am/pm, for example *${shown}pm*.` };
}

/**
 * Reads a typed time. `now` is the moment it was typed; the answer is always at least a minute ahead and at most
 * SCHEDULE_MAX_AHEAD_DAYS away (the planner's own rules), otherwise an error in words the owner can act on.
 */
export function parseScheduleTime(raw: string, tz: string, now: Date): ParsedTime {
  const original = String(raw || '').trim();
  if (!original) return { error: `When should it go out? For example ${TIME_EXAMPLES}.` };

  // a tapped suggestion carries the exact instant
  if (/^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(z|[+-]\d{2}:\d{2})$/i.test(original)) {
    const at = new Date(original);
    return Number.isNaN(at.getTime()) ? { error: 'That time is not a real date.' } : checked(at, tz, now);
  }

  let s = original
    .toLowerCase()
    .replace(/@/g, ' ')
    .replace(/,/g, ' ')
    .replace(/\b(at|on|for|by|around|the)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // "in 2 hours", "in 45 min", "in an hour", "in 1.5 h", "in 3 days"
  const rel = /^in (an?|half an|\d{1,3}(?:\.\d)?) ?(m|mins?|minutes?|h|hrs?|hours?|d|days?)$/.exec(s);
  if (rel) {
    const n = rel[1] === 'half an' ? 0.5 : rel[1].startsWith('a') ? 1 : Number(rel[1]);
    const unit = rel[2].startsWith('m') ? 60_000 : rel[2].startsWith('h') ? 3_600_000 : DAY_MS;
    const at = new Date(Math.ceil((now.getTime() + n * unit) / 60_000) * 60_000);
    return checked(at, tz, now);
  }

  const today = zoneParts(now, tz);
  let date: { y: number; m: number; d: number } | null = null;
  let dayNamed = false; // a day was named, so a time already past is an error rather than "tomorrow"
  let explicitYear = false;
  let part: 'am' | 'pm' | null = null;
  const take = (re: RegExp, use: (m: RegExpExecArray) => void) => {
    const m = re.exec(s);
    if (m) {
      use(m);
      s = (s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim();
    }
    return Boolean(m);
  };

  // the part of the day: "tonight 9", "9 in the evening", "tomorrow morning 8"
  take(/\b(tonight|this evening|evening|night|afternoon|this afternoon)\b/, m => {
    part = 'pm';
    if (m[1] === 'tonight' || m[1].startsWith('this')) {
      date = { y: today.year, m: today.month, d: today.day };
      dayNamed = true;
    }
  });
  take(/\b(this morning|morning)\b/, m => {
    part = 'am';
    if (m[1] === 'this morning') {
      date = { y: today.year, m: today.month, d: today.day };
      dayNamed = true;
    }
  });
  s = s.replace(/\bin\b/g, ' ').replace(/\s+/g, ' ').trim(); // "9 in the evening" → "9"

  // the day
  const found =
    take(/\b(day after tomorrow|overmorrow)\b/, () => {
      date = addDays(today.year, today.month, today.day, 2);
    }) ||
    take(/\b(tomorrow|tmrw|tmr|tomo|tom)\b/, () => {
      date = addDays(today.year, today.month, today.day, 1);
    }) ||
    take(/\b(today)\b/, () => {
      date = { y: today.year, m: today.month, d: today.day };
    }) ||
    take(/\b(next )?(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/, m => {
      const want = weekdayIndex(m[2]);
      let ahead = (want - today.weekday + 7) % 7;
      if (ahead === 0 && m[1]) ahead = 7; // "next friday" on a Friday is a week away
      date = addDays(today.year, today.month, today.day, ahead);
      (date as any).sameWeekday = ahead === 0;
    }) ||
    take(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/, m => {
      date = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
      explicitYear = true;
    }) ||
    take(/\b(\d{1,2})(?:st|nd|rd|th)? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?: (\d{4}))?\b/, m => {
      date = { y: m[3] ? Number(m[3]) : today.year, m: monthIndex(m[2]), d: Number(m[1]) };
      explicitYear = Boolean(m[3]);
    }) ||
    take(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?\b/, m => {
      date = { y: m[3] ? Number(m[3]) : today.year, m: monthIndex(m[1]), d: Number(m[2]) };
      explicitYear = Boolean(m[3]);
    }) ||
    take(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/, m => {
      const y = m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : today.year;
      date = { y, m: Number(m[2]), d: Number(m[1]) };
      explicitYear = Boolean(m[3]);
    });
  if (found) dayNamed = true;

  const d = date as { y: number; m: number; d: number; sameWeekday?: boolean } | null;
  if (d) {
    // a date that does not exist (31 Feb, month 13) rolls over in Date.UTC: refuse it instead
    const t = new Date(Date.UTC(d.y, d.m - 1, d.d));
    if (d.m < 1 || d.m > 12 || t.getUTCDate() !== d.d) return { error: `There is no such date. For example ${TIME_EXAMPLES}.` };
  }

  const clock = readClock(s, part);
  if (clock === null) return { error: d ? 'At what time? For example *fri 6pm* or *tomorrow 9:30am*.' : `When should it go out? For example ${TIME_EXAMPLES}.` };
  if ('error' in clock) return { error: `${clock.error} For example ${TIME_EXAMPLES}.` };

  let base = d || { y: today.year, m: today.month, d: today.day };
  // "midnight" is the one at the end of the named day (or the next one)
  if (clock.midnight) base = addDays(base.y, base.m, base.d, 1);
  let at = zonedTime(base.y, base.m, base.d, clock.h, clock.m, tz);

  if (at.getTime() < now.getTime() + SCHEDULE_MIN_LEAD_MS) {
    if (!dayNamed && !clock.midnight) {
      // only a time was given and it has passed today: the next one is tomorrow
      const next = addDays(base.y, base.m, base.d, 1);
      at = zonedTime(next.y, next.m, next.d, clock.h, clock.m, tz);
    } else if (d?.sameWeekday) {
      // "friday 9am" said on Friday afternoon: next Friday
      const next = addDays(base.y, base.m, base.d, 7);
      at = zonedTime(next.y, next.m, next.d, clock.h, clock.m, tz);
    } else if (d && !explicitYear && at.getTime() < now.getTime() - DAY_MS) {
      // "5 jan" in December: next January
      at = zonedTime(base.y + 1, base.m, base.d, clock.h, clock.m, tz);
    }
  }
  return checked(at, tz, now);
}

/** The planner's limits, in words. */
function checked(at: Date, tz: string, now: Date): ParsedTime {
  if (at.getTime() < now.getTime() + SCHEDULE_MIN_LEAD_MS) {
    return { error: `That time has passed (it is ${clockText(now, tz)} now). To post straight away, tap *Publish*.` };
  }
  if (at.getTime() > now.getTime() + SCHEDULE_MAX_AHEAD_DAYS * DAY_MS) {
    return { error: `That is too far ahead: posts can be planned up to ${SCHEDULE_MAX_AHEAD_DAYS} days ahead.` };
  }
  return { at };
}

/** "7:30 PM" in the zone. */
export function clockText(at: Date, tz: string): string {
  // newer ICU puts a narrow no-break space before AM/PM: a plain space reads the same everywhere
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(at).replace(/[  ]/g, ' ');
}

/** The zone as people know it ("IST"); its offset ("GMT+1") when it has no common short name. */
export function zoneLabel(at: Date, tz: string): string {
  const name = new Intl.DateTimeFormat('en-IN', { timeZone: tz, timeZoneName: 'short' }).formatToParts(at).find(p => p.type === 'timeZoneName')?.value;
  return name || tz;
}

function dayDiff(at: Date, now: Date, tz: string): number {
  const a = zoneParts(at, tz);
  const n = zoneParts(now, tz);
  return Math.round((Date.UTC(a.year, a.month - 1, a.day) - Date.UTC(n.year, n.month - 1, n.day)) / DAY_MS);
}

/** "today at 7:00 PM IST", "tomorrow at 9:00 AM IST", "Fri 5 Dec at 6:30 PM IST". */
export function describeWhen(at: Date, tz: string, now: Date): string {
  const diff = dayDiff(at, now, tz);
  const day =
    diff === 0
      ? 'today'
      : diff === 1
        ? 'tomorrow'
        : new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', ...(diff > 300 ? { year: 'numeric' } : {}) }).format(at).replace(',', '');
  return `${day} at ${clockText(at, tz)} ${zoneLabel(at, tz)}`;
}

/** At most 20 characters, for a button: "Today 7 PM", "Tue 7:30 PM". */
export function shortWhen(at: Date, tz: string, now: Date): string {
  const diff = dayDiff(at, now, tz);
  const day = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short' }).format(at);
  return `${day} ${clockText(at, tz).replace(':00', '')}`.slice(0, 20);
}

/** "in 3 h 20 min", "in 45 min", "in 2 days". */
export function untilText(at: Date, now: Date): string {
  const min = Math.max(1, Math.round((at.getTime() - now.getTime()) / 60_000));
  if (min < 60) return `in ${min} min`;
  if (min < 48 * 60) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `in ${h} h${m ? ` ${m} min` : ''}`;
  }
  return `in ${Math.round(min / (24 * 60))} days`;
}
