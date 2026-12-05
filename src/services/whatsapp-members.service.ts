import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { getConfig } from '../config/app-config';
import { dayIn, MAX_DAILY_LIMIT, MAX_NAME_LENGTH, Member, MemberRecord, resolveMembers } from '../config/whatsapp-members';
import { ActivityKind, WhatsAppActivity, WhatsAppActivityDocument, WhatsAppMember, WhatsAppMemberDocument } from '../schemas/whatsapp-member.schema';
import { WhatsAppCredentialsService } from './whatsapp-credentials.service';

export interface MemberView extends Member {
  madeToday: number;
}

export interface ActivityView {
  at: Date;
  kind: ActivityKind;
  phone: string;
  name: string;
  memeId: string | null;
  summary: string;
}

/** A place held in today's allowance while a meme is made. */
export interface MemeSlot {
  /** The meme was made: it counts. */
  done(memeId: string | null, summary: string): Promise<void>;
  /** Frees the place (safe after done). */
  release(): void;
}

@Injectable()
export class WhatsAppMembersService {
  private readonly logger = new Logger(WhatsAppMembersService.name);
  /** Memes being made right now, per number, so several started together cannot pass the limit. */
  private readonly inFlight = new Map<string, number>();

  constructor(
    @InjectModel(WhatsAppMember.name) private readonly members: Model<WhatsAppMemberDocument>,
    @InjectModel(WhatsAppActivity.name) private readonly activity: Model<WhatsAppActivityDocument>,
    private readonly credentials: WhatsAppCredentialsService
  ) {}

  private today(): string {
    return dayIn(getConfig().whatsapp.timezone || 'Asia/Kolkata');
  }

  private async records(): Promise<MemberRecord[]> {
    return (await this.members.find({}).lean().exec()) as unknown as MemberRecord[];
  }

  /** Rights of every number on the allowed list. Unreadable records fail closed: only the first number is an owner. */
  async resolve(allowedList: string | null | undefined): Promise<Member[]> {
    let records: MemberRecord[] = [];
    try {
      records = await this.records();
    } catch (err: any) {
      this.logger.warn(`Could not read WhatsApp members (${err?.message || err}); using the safe defaults.`);
    }
    return resolveMembers(allowedList, records);
  }

  private madeOn(phone: string, day: string): Promise<number> {
    return this.activity.countDocuments({ phone, day, kind: 'made' }).exec();
  }

  async list(): Promise<MemberView[]> {
    const all = await this.resolve((await this.credentials.getEffective()).allowedPhone);
    const day = this.today();
    return Promise.all(all.map(async m => ({ ...m, madeToday: await this.madeOn(m.phone, day) })));
  }

  async update(phone: string, input: Record<string, unknown>): Promise<MemberView[]> {
    const allowed = (await this.credentials.getEffective()).allowedPhone;
    const current = resolveMembers(allowed, await this.records());
    const target = current.find(m => m.phone === phone);
    if (!target) throw new NotFoundException('That number is not on the allowed list.');

    const next: Member = { ...target };
    if (input.name !== undefined) next.name = String(input.name ?? '').trim().slice(0, MAX_NAME_LENGTH);
    if (input.role !== undefined) {
      if (input.role !== 'owner' && input.role !== 'friend') throw new BadRequestException('The role is "owner" or "friend".');
      next.role = input.role;
    }
    for (const f of ['paused', 'canPost'] as const) {
      if (input[f] === undefined) continue;
      if (typeof input[f] !== 'boolean') throw new BadRequestException(`"${f}" is true or false.`);
      next[f] = input[f] as boolean;
    }
    if (input.dailyLimit !== undefined) {
      const n = Number(input.dailyLimit);
      if (!Number.isInteger(n) || n < 0 || n > MAX_DAILY_LIMIT) throw new BadRequestException(`The daily limit is a whole number from 0 (no limit) to ${MAX_DAILY_LIMIT}.`);
      next.dailyLimit = n;
    }
    if (target.role === 'owner' && next.role === 'friend' && !current.some(m => m.phone !== phone && m.role === 'owner')) {
      throw new BadRequestException('At least one number must stay an owner. Make another number an owner first.');
    }
    // a number that stops being an owner starts from the friend defaults, not from an owner's "no limit, may post"
    if (target.role === 'owner' && next.role === 'friend') {
      const fresh = resolveMembers(`_,${phone}`)[1];
      if (input.dailyLimit === undefined) next.dailyLimit = fresh.dailyLimit;
      if (input.canPost === undefined) next.canPost = false;
    }

    // Every listed number is written, so the "first number is the owner" default can never shift under anyone
    const known = new Set((await this.records()).map(r => r.phone));
    for (const m of current) {
      if (m.phone !== phone && known.has(m.phone)) continue;
      const v = m.phone === phone ? next : m;
      const set: Record<string, unknown> = { name: v.name, role: v.role, paused: v.paused };
      // an owner has no limit and may always post: nothing to remember
      if (v.role === 'friend') Object.assign(set, { dailyLimit: v.dailyLimit, canPost: v.canPost });
      if (target.role === 'friend' && m.phone === phone && next.role === 'owner') Object.assign(set, { dailyLimit: null, canPost: false });
      await this.members.updateOne({ phone: m.phone }, { $set: set }, { upsert: true }).exec();
    }
    // numbers taken off the list are forgotten, so adding one again never brings old rights back
    await this.members.deleteMany({ phone: { $nin: current.map(m => m.phone) } }).exec();
    this.logger.log(`WhatsApp member ending ${phone.slice(-4)} updated from the app (${next.role}).`);
    return this.list();
  }

  /** Holds a place for one meme; null when today's limit is used up. */
  async reserve(member: Member): Promise<MemeSlot | null> {
    const { phone, dailyLimit } = member;
    const held = this.inFlight.get(phone) || 0;
    this.inFlight.set(phone, held + 1);
    let open = true;
    const release = () => {
      if (!open) return;
      open = false;
      this.inFlight.set(phone, Math.max(0, (this.inFlight.get(phone) || 1) - 1));
    };
    if (dailyLimit > 0) {
      const used = await this.madeOn(phone, this.today()).catch(() => 0);
      if (used + held >= dailyLimit) {
        release();
        return null;
      }
    }
    return {
      release,
      done: async (memeId, summary) => {
        await this.record(phone, 'made', memeId, summary);
        release();
      }
    };
  }

  /** Never fails the action it records. */
  async record(phone: string, kind: ActivityKind, memeId: string | null, summary: string): Promise<void> {
    try {
      await this.activity.create({ phone, kind, memeId, summary: String(summary || '').slice(0, 200), day: this.today() });
    } catch (err: any) {
      this.logger.warn(`Could not record WhatsApp activity (${err?.message || err}).`);
    }
  }

  /** Newest first; with a number, only that person's. */
  async recent(phone?: string, limit = 50): Promise<ActivityView[]> {
    const names = new Map((await this.records()).map(r => [r.phone, r.name || '']));
    const rows: any[] = await this.activity.find(phone ? { phone: String(phone) } : {}).sort({ at: -1 }).limit(limit).lean().exec();
    return rows.map(r => ({ at: r.at, kind: r.kind, phone: r.phone, name: names.get(r.phone) || '', memeId: r.memeId, summary: r.summary }));
  }
}
