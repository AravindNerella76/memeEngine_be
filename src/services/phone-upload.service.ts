/**
 * "Add from phone": the computer opens a short-lived drop box and shows its address as a QR code; the phone sends
 * pictures into it without signing in. The box is kept in memory only and holds nothing but those pictures.
 *
 *  - `id`    lets the signed-in computer read the box
 *  - `token` lets the phone add to it (and nothing else)
 */
import { ConflictException, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

export const PHONE_BOX_MINUTES = 10;
export const PHONE_BOX_MAX_FILES = 10;
export const PHONE_BOX_MAX_BYTES = 60 * 1024 * 1024;
const MAX_BOXES = 3; // memory stays bounded on a small host

export interface PhoneFile {
  id: string;
  name: string;
  mime: string;
  buf: Buffer;
}

interface PhoneBox {
  id: string;
  tokenHash: Buffer;
  expiresAt: number;
  files: PhoneFile[];
}

const hash = (s: string) => createHash('sha256').update(s).digest();

@Injectable()
export class PhoneUploadService {
  private readonly boxes = new Map<string, PhoneBox>();
  now: () => number = Date.now; // replaced in tests

  private prune(): void {
    for (const [id, box] of this.boxes) {
      if (box.expiresAt <= this.now()) this.boxes.delete(id);
    }
  }

  create(): { id: string; token: string; expiresInSeconds: number } {
    this.prune();
    while (this.boxes.size >= MAX_BOXES) this.boxes.delete(this.boxes.keys().next().value as string);
    const id = randomBytes(16).toString('hex');
    const token = randomBytes(24).toString('hex');
    this.boxes.set(id, { id, tokenHash: hash(token), expiresAt: this.now() + PHONE_BOX_MINUTES * 60_000, files: [] });
    return { id, token, expiresInSeconds: PHONE_BOX_MINUTES * 60 };
  }

  private byId(id: string): PhoneBox {
    this.prune();
    const box = this.boxes.get(id);
    if (!box) throw new NotFoundException('This phone link has ended. Make a new QR code.');
    return box;
  }

  /** The box a phone's token opens, or null. */
  findByToken(token: unknown): string | null {
    this.prune();
    if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
    const wanted = hash(token);
    for (const box of this.boxes.values()) {
      if (timingSafeEqual(box.tokenHash, wanted)) return box.id;
    }
    return null;
  }

  add(id: string, file: { name: string; mime: string; buf: Buffer }): { count: number } {
    const box = this.byId(id);
    if (box.files.length >= PHONE_BOX_MAX_FILES) throw new ConflictException(`This link takes up to ${PHONE_BOX_MAX_FILES} pictures. Make a new QR code for more.`);
    const total = box.files.reduce((n, f) => n + f.buf.length, 0);
    if (total + file.buf.length > PHONE_BOX_MAX_BYTES) throw new PayloadTooLargeException('Too many large pictures for one link. Use these first, then make a new QR code.');
    box.files.push({ id: randomBytes(8).toString('hex'), ...file });
    return { count: box.files.length };
  }

  list(id: string): { id: string; name: string; size: number }[] {
    return this.byId(id).files.map(f => ({ id: f.id, name: f.name, size: f.buf.length }));
  }

  file(id: string, fileId: string): PhoneFile {
    const f = this.byId(id).files.find(x => x.id === fileId);
    if (!f) throw new NotFoundException('That picture is no longer here.');
    return f;
  }

  close(id: string): void {
    this.boxes.delete(id);
  }
}
