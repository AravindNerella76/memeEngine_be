import { ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { Meme, MemeDocument } from '../schemas/meme.schema';
import { MemeEngineService } from './meme-engine.service';
import { OUTPUT_ROOT, resolveApprovedFile } from '../security/path-guard';
import { getConfig } from '../config/app-config';
import type { VideoStyle } from '../security/request-validation';

/** Instagram Reels / WhatsApp Status size. */
export const REEL_W = 1080;
export const REEL_H = 1920;
export const FPS = 30;
const FADE_SECONDS = 0.35;
const FFMPEG_TIMEOUT_MS = 180_000;

export interface VideoRecord {
  /** Address relative to the server: /output/meme_<id>_v<N>_reel.mp4 */
  url: string;
  path: string;
  style: VideoStyle;
  seconds: number;
  bytes: number;
  width: number;
  height: number;
  createdAt: string;
}

export interface FfmpegInfo {
  path: string | null;
  source: 'FFMPEG_PATH' | 'PATH' | 'winget' | 'none';
  /** The build can encode H.264 (libx264): what Instagram and phones play. */
  h264: boolean;
  version: string | null;
  problem: string | null;
}

const INSTALL_HINT =
  'Making videos needs ffmpeg on the server. Install it (Windows: "winget install Gyan.FFmpeg"; Ubuntu/Debian: "apt install ffmpeg"; macOS: "brew install ffmpeg") or set FFMPEG_PATH to its full path, then restart the server.';

/** Where ffmpeg is: FFMPEG_PATH, else the PATH, else winget's link folder on Windows. */
export function locateFfmpeg(configured: string | undefined, env: NodeJS.ProcessEnv = process.env, platform = process.platform): { path: string | null; source: FfmpegInfo['source'] } {
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  if (configured) return { path: fs.existsSync(configured) ? configured : null, source: 'FFMPEG_PATH' };
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, exe);
    if (fs.existsSync(candidate)) return { path: candidate, source: 'PATH' };
  }
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const winget = path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe);
    if (fs.existsSync(winget)) return { path: winget, source: 'winget' };
  }
  return { path: null, source: 'none' };
}

/** When the hidden punchline appears (reveal style): about a third in, at least 1.2 s, at most 3 s. */
export function revealTime(seconds: number): number {
  return Math.round(Math.min(3, Math.max(1.2, seconds * 0.3)) * 100) / 100;
}

/**
 * ffmpeg arguments: still frames in, H.264 + AAC MP4 out (yuv420p, +faststart: what Instagram, WhatsApp and phones accept).
 *  reveal: the meme with its reaction panel hidden, then a short cross-fade to the whole meme.
 *  zoom:   the whole meme with a slow push-in.
 * A silent stereo track is added: some players and upload paths reject a video without audio.
 */
export function buildFfmpegArgs(o: { style: VideoStyle; seconds: number; setupPng: string; fullPng: string; out: string }): string[] {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  let filter: string;
  let audioInput: number;
  if (o.style === 'reveal') {
    const at = revealTime(o.seconds);
    args.push('-loop', '1', '-framerate', String(FPS), '-t', (at + FADE_SECONDS).toFixed(2), '-i', o.setupPng);
    args.push('-loop', '1', '-framerate', String(FPS), '-t', (o.seconds - at).toFixed(2), '-i', o.fullPng);
    filter = `[0:v][1:v]xfade=transition=fade:duration=${FADE_SECONDS}:offset=${at.toFixed(2)},format=yuv420p[v]`;
    audioInput = 2;
  } else {
    const frames = o.seconds * FPS;
    args.push('-loop', '1', '-framerate', String(FPS), '-t', String(o.seconds), '-i', o.fullPng);
    // zoompan on a 2x copy: zooming the full-size picture directly makes the edges jitter
    filter = `[0:v]scale=${REEL_W * 2}:${REEL_H * 2},zoompan=z='min(1+0.08*on/${frames},1.08)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${REEL_W}x${REEL_H}:fps=${FPS},format=yuv420p[v]`;
    audioInput = 1;
  }
  args.push('-f', 'lavfi', '-t', String(o.seconds), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  args.push(
    '-filter_complex', filter,
    '-map', '[v]', '-map', `${audioInput}:a`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000',
    '-t', String(o.seconds), '-movflags', '+faststart',
    o.out
  );
  return args;
}

/**
 * The two still frames of a Reel (1080x1920 PNG): the meme fitted in the middle over a blurred, darkened copy of
 * itself, and the same frame with the reaction panel (the bottom `reactionRatio` of the meme) hidden behind a
 * blur and "WAIT FOR IT..." for the reveal.
 */
export async function composeReelFrames(memeImage: string | Buffer, reactionRatio: number): Promise<{ setup: Buffer; full: Buffer }> {
  const img = await loadImage(memeImage);
  const canvas = createCanvas(REEL_W, REEL_H);
  const ctx = canvas.getContext('2d');

  // background: the meme covering the frame, blurred by shrinking it to a few dozen pixels and stretching it back
  const tiny = createCanvas(36, 64);
  const cover = Math.max(36 / img.width, 64 / img.height);
  tiny.getContext('2d').drawImage(img, (36 - img.width * cover) / 2, (64 - img.height * cover) / 2, img.width * cover, img.height * cover);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(tiny, 0, 0, REEL_W, REEL_H);
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(0, 0, REEL_W, REEL_H);

  // the meme itself, as large as fits
  const s = Math.min(REEL_W / img.width, REEL_H / img.height);
  const dw = Math.round(img.width * s);
  const dh = Math.round(img.height * s);
  const dx = Math.round((REEL_W - dw) / 2);
  const dy = Math.round((REEL_H - dh) / 2);
  ctx.drawImage(img, dx, dy, dw, dh);
  const full = canvas.toBuffer('image/png');

  // hide the reaction panel: a blurred copy of that strip, darkened, with the teaser line on it
  const ratio = Math.min(0.6, Math.max(0.15, reactionRatio || 0.38));
  const py = dy + Math.round(dh * (1 - ratio));
  const ph = dy + dh - py;
  const srcY = img.height * (1 - ratio);
  const srcH = img.height * ratio;
  const blur = createCanvas(24, Math.max(4, Math.round((24 * ph) / dw)));
  blur.getContext('2d').drawImage(img, 0, srcY, img.width, srcH, 0, 0, blur.width, blur.height);
  ctx.drawImage(blur, dx, py, dw, ph);
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(dx, py, dw, ph);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${Math.round(dw * 0.085)}px Anton, "Arial Black", sans-serif`;
  ctx.lineWidth = Math.max(4, Math.round(dw * 0.008));
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = '#FFE500';
  ctx.strokeText('WAIT FOR IT...', REEL_W / 2, py + ph / 2);
  ctx.fillText('WAIT FOR IT...', REEL_W / 2, py + ph / 2);
  const setup = canvas.toBuffer('image/png');
  return { setup, full };
}

/** Runs ffmpeg; resolves when it succeeds, rejects with its last error line otherwise (or after the time limit). */
export function runFfmpeg(ffmpeg: string, args: string[], timeoutMs = FFMPEG_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 16_000) stderr += d.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`ffmpeg took longer than ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().split(/\r?\n/).filter(Boolean).pop() || `ffmpeg exited with code ${code}`));
    });
  });
}

/**
 * Videos of memes, for Reels and WhatsApp Status: 1080x1920, H.264/AAC MP4, a few seconds long. Made from the
 * version's finished picture (no new rendering of the meme itself), stored next to it in the output folder and
 * recorded on the version, so it is served, published and deleted with the meme.
 */
@Injectable()
export class VideoService {
  private readonly logger = new Logger(VideoService.name);
  private busy = false;
  private info: FfmpegInfo | null = null;

  constructor(
    @InjectModel(Meme.name) private readonly memes: Model<MemeDocument>,
    private readonly engine: MemeEngineService
  ) {}

  /** Which ffmpeg the server would use, and whether it can make H.264 (checked once). */
  ffmpeg(): FfmpegInfo {
    if (this.info) return this.info;
    const found = locateFfmpeg(getConfig().video?.ffmpegPath);
    if (!found.path) {
      this.info = { path: null, source: found.source, h264: false, version: null, problem: found.source === 'FFMPEG_PATH' ? `FFMPEG_PATH points to a file that does not exist. ${INSTALL_HINT}` : INSTALL_HINT };
      return this.info;
    }
    try {
      const v = spawnSync(found.path, ['-hide_banner', '-version'], { windowsHide: true, timeout: 10_000 });
      const e = spawnSync(found.path, ['-hide_banner', '-encoders'], { windowsHide: true, timeout: 10_000 });
      const version = String(v.stdout || '').split(/\r?\n/)[0] || null;
      const h264 = /libx264/.test(String(e.stdout || ''));
      this.info = { path: found.path, source: found.source, h264, version, problem: h264 ? null : 'This ffmpeg build cannot make H.264 video (libx264 is missing). Install a full build of ffmpeg.' };
    } catch (err: any) {
      this.info = { path: found.path, source: found.source, h264: false, version: null, problem: `ffmpeg could not be started: ${err?.message || err}` };
    }
    return this.info;
  }

  /** Forget the ffmpeg check (after the owner installed it): the next request looks again. */
  recheck(): FfmpegInfo {
    this.info = null;
    return this.ffmpeg();
  }

  /** The video already made for a version, when its file is still there. */
  async existing(memeId: string, version?: number): Promise<VideoRecord | null> {
    const m: any = await this.memes.findOne({ memeId }).select('currentVersion versions.versionNumber versions.video').lean().exec();
    if (!m) return null;
    const wanted = version ?? m.currentVersion ?? 1;
    const rec = (m.versions || []).find((x: any) => x.versionNumber === wanted)?.video;
    if (!rec?.path || !resolveApprovedFile(rec.path, [OUTPUT_ROOT])) return null;
    return rec as VideoRecord;
  }

  /** Makes (or remakes) the video of a version. One video at a time: it keeps the server responsive. */
  async make(memeId: string, req: { version?: number; style: VideoStyle; seconds: number }): Promise<VideoRecord> {
    const ff = this.ffmpeg();
    if (!ff.path || !ff.h264) throw new ServiceUnavailableException({ statusCode: 503, code: 'video_unavailable', message: ff.problem || INSTALL_HINT });
    if (this.busy) throw new ConflictException('A video is being made right now. Try again in a moment.');
    this.busy = true;
    const work = path.join(os.tmpdir(), `meme-video-${randomUUID()}`);
    try {
      const out = await this.engine.resolveOutputFile(memeId, req.version);
      if (!out) throw new NotFoundException('That meme (or that version of it) no longer exists.');
      const m: any = await this.memes.findOne({ memeId }).select('layout versions.versionNumber versions.layout versions.outputPaths').lean().exec();
      const v = (m?.versions || []).find((x: any) => x.versionNumber === out.version);
      // the lossless PNG when it is there (sharper text in the video), the JPEG otherwise
      const png = resolveApprovedFile(v?.outputPaths?.png, [OUTPUT_ROOT]);
      const source = png || out.path;
      const layout = v?.layout || m?.layout || {};
      // a meme without a reaction panel has nothing to reveal: it gets the zoom instead
      const style: VideoStyle = req.style === 'reveal' && !(Number(layout.reactionHeightRatio) > 0.05) ? 'zoom' : req.style;

      await fs.promises.mkdir(work, { recursive: true });
      const frames = await composeReelFrames(source, Number(layout.reactionHeightRatio) || 0.38);
      const setupPng = path.join(work, 'setup.png');
      const fullPng = path.join(work, 'full.png');
      await fs.promises.writeFile(setupPng, frames.setup);
      await fs.promises.writeFile(fullPng, frames.full);
      const tmpOut = path.join(work, 'reel.mp4');
      const started = Date.now();
      try {
        await runFfmpeg(ff.path, buildFfmpegArgs({ style, seconds: req.seconds, setupPng, fullPng, out: tmpOut }));
      } catch (err: any) {
        throw new UnprocessableEntityException(`ffmpeg could not make the video: ${String(err?.message || err).slice(0, 300)}`);
      }

      const filename = `meme_${memeId}_v${out.version}_reel.mp4`;
      const finalPath = path.join(OUTPUT_ROOT, filename);
      await fs.promises.mkdir(OUTPUT_ROOT, { recursive: true });
      await fs.promises.copyFile(tmpOut, finalPath);
      const bytes = (await fs.promises.stat(finalPath)).size;
      const record: VideoRecord = { url: `/output/${filename}`, path: finalPath, style, seconds: req.seconds, bytes, width: REEL_W, height: REEL_H, createdAt: new Date().toISOString() };
      await this.memes.updateOne({ memeId }, { $set: { 'versions.$[elem].video': record } }, { arrayFilters: [{ 'elem.versionNumber': out.version }] }).exec();
      this.logger.log(`Video of meme ${memeId} v${out.version} (${style}, ${req.seconds}s, ${(bytes / 1048576).toFixed(1)} MB) made in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      return record;
    } finally {
      this.busy = false;
      fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** For the Health page. */
  describe(): { available: boolean; ffmpeg: string | null; source: string; version: string | null; problem: string | null } {
    const f = this.ffmpeg();
    return { available: Boolean(f.path && f.h264), ffmpeg: f.path, source: f.source, version: f.version, problem: f.problem };
  }
}
