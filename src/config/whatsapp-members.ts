/**
 * Who each allowed WhatsApp number is. The allowed list (see phone-list.ts) says who may talk to the bot; this says
 * what they may do. An owner can do everything. A friend can only use the bot: no studio sign-in, no sign-in alerts,
 * and no posting to Instagram unless switched on for them.
 */
export type MemberRole = 'owner' | 'friend';

export const DEFAULT_FRIEND_DAILY_LIMIT = 10;
export const MAX_DAILY_LIMIT = 200;
export const MAX_NAME_LENGTH = 40;

/** What is saved for a number. */
export interface MemberRecord {
  phone: string;
  name?: string | null;
  role?: MemberRole | null;
  paused?: boolean | null;
  /** Memes a day; 0 = no limit. Owners never have one. */
  dailyLimit?: number | null;
  canPost?: boolean | null;
}

export interface Member {
  phone: string;
  name: string;
  role: MemberRole;
  paused: boolean;
  dailyLimit: number;
  canPost: boolean;
}

/**
 * Every allowed number with its rights. A number with nothing saved is a friend with the safe defaults. There is
 * always an owner: when none of the listed numbers is marked as one, the first number in the list is.
 */
export function resolveMembers(allowedList: string | null | undefined, records: MemberRecord[] = []): Member[] {
  const phones = String(allowedList || '').split(',').filter(Boolean);
  const saved = new Map(records.map(r => [r.phone, r]));
  const hasOwner = phones.some(p => saved.get(p)?.role === 'owner');
  return phones.map((phone, i) => {
    const r = saved.get(phone);
    const role: MemberRole = r?.role === 'owner' || (!hasOwner && i === 0) ? 'owner' : 'friend';
    const owner = role === 'owner';
    return {
      phone,
      name: r?.name || '',
      role,
      paused: !owner && Boolean(r?.paused),
      dailyLimit: owner ? 0 : r?.dailyLimit ?? DEFAULT_FRIEND_DAILY_LIMIT,
      canPost: owner || Boolean(r?.canPost)
    };
  });
}

/** The calendar day (YYYY-MM-DD) a moment falls on in a time zone: daily limits reset at that zone's midnight. */
export function dayIn(timeZone: string, at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}
