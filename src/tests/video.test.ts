/**
 * Meme videos (Reels): finding ffmpeg, the exact encoder settings Instagram and phones accept, the two still frames of
 * the "reveal", and a clear answer when the server cannot make videos. When ffmpeg is installed, one real video is made.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { ServiceUnavailableException } from '@nestjs/common';
import { REEL_H, REEL_W, VideoService, buildFfmpegArgs, composeReelFrames, locateFfmpeg, revealTime, runFfmpeg } from '../services/video.service';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { TEST_ASSETS_ROOT } from '../security/path-guard';

describe('finding ffmpeg', () => {
  let dir: string;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('FFMPEG_PATH wins; a wrong one is reported, not silently replaced', () => {
    const exe = path.join(dir, 'my-ffmpeg.exe');
    fs.writeFileSync(exe, '');
    assert.deepEqual(locateFfmpeg(exe, { PATH: '' }), { path: exe, source: 'FFMPEG_PATH' });
    assert.deepEqual(locateFfmpeg(path.join(dir, 'missing.exe'), { PATH: dir }), { path: null, source: 'FFMPEG_PATH' });
  });

  it('otherwise the PATH, then winget\'s link folder on Windows', () => {
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'ffmpeg'), '');
    assert.equal(locateFfmpeg(undefined, { PATH: ['/nope', binDir].join(path.delimiter) }, 'linux').path, path.join(binDir, 'ffmpeg'));
    const links = path.join(dir, 'Microsoft', 'WinGet', 'Links');
    fs.mkdirSync(links, { recursive: true });
    fs.writeFileSync(path.join(links, 'ffmpeg.exe'), '');
    assert.deepEqual(locateFfmpeg(undefined, { PATH: '', LOCALAPPDATA: dir }, 'win32'), { path: path.join(links, 'ffmpeg.exe'), source: 'winget' });
    assert.deepEqual(locateFfmpeg(undefined, { PATH: '' }, 'linux'), { path: null, source: 'none' });
  });
});

describe('encoder settings', () => {
  const io = { setupPng: 'a.png', fullPng: 'b.png', out: 'o.mp4' };

  it('the reveal: hidden punchline first, a short cross-fade about a third in', () => {
    assert.equal(revealTime(8), 2.4);
    assert.equal(revealTime(4), 1.2, 'never before 1.2 s');
    assert.equal(revealTime(30), 3, 'never after 3 s');
    const args = buildFfmpegArgs({ style: 'reveal', seconds: 8, ...io });
    const filter = args[args.indexOf('-filter_complex') + 1];
    assert.match(filter, /xfade=transition=fade:duration=0\.35:offset=2\.40/);
    assert.deepEqual(args.slice(args.indexOf('a.png') - 7, args.indexOf('a.png') + 1), ['-loop', '1', '-framerate', '30', '-t', '2.75', '-i', 'a.png'], 'a looped still at 30 fps');
    assert.equal(args[args.indexOf('a.png') - 2], '2.75', 'the first picture lasts until the fade ends');
    assert.equal(args[args.indexOf('b.png') - 2], '5.60', 'the second fills the rest');
    assert.equal(args[args.indexOf('-map', args.indexOf('-map') + 1) + 1], '2:a', 'the silent track is the third input');
  });

  it('the zoom: one picture, a slow push-in', () => {
    const args = buildFfmpegArgs({ style: 'zoom', seconds: 6, ...io });
    assert.ok(!args.includes('a.png'));
    assert.match(args[args.indexOf('-filter_complex') + 1], /zoompan=z='min\(1\+0\.08\*on\/180,1\.08\)'.*s=1080x1920:fps=30/);
    assert.equal(args[args.indexOf('-map', args.indexOf('-map') + 1) + 1], '1:a');
  });

  it('always H.264 + AAC in yuv420p with the index at the front, and exactly the asked length', () => {
    for (const style of ['reveal', 'zoom'] as const) {
      const a = buildFfmpegArgs({ style, seconds: 8, ...io });
      const after = (flag: string) => a[a.indexOf(flag) + 1];
      assert.equal(after('-c:v'), 'libx264');
      assert.equal(after('-pix_fmt'), 'yuv420p');
      assert.equal(after('-c:a'), 'aac');
      assert.equal(after('-movflags'), '+faststart');
      assert.ok(a.includes('anullsrc=channel_layout=stereo:sample_rate=48000'), 'a silent track: some players refuse a video without one');
      assert.equal(a[a.lastIndexOf('-t') + 1], '8');
      assert.equal(a[a.length - 1], 'o.mp4');
      assert.ok(a.includes('-y') && a.includes('error'));
    }
  });
});

describe('the two frames of a Reel', () => {
  let meme: Buffer;
  before(async () => {
    // a 4:5 "meme": blue top, red reaction panel (bottom 40%)
    const c = createCanvas(1080, 1350);
    const x = c.getContext('2d');
    x.fillStyle = '#1040c0';
    x.fillRect(0, 0, 1080, 810);
    x.fillStyle = '#c01010';
    x.fillRect(0, 810, 1080, 540);
    meme = c.toBuffer('image/png');
  });

  it('are 9:16, with the meme in the middle and only the reaction panel hidden in the first', async () => {
    const { setup, full } = await composeReelFrames(meme, 0.4);
    const a = await loadImage(setup);
    const b = await loadImage(full);
    assert.deepEqual([a.width, a.height, b.width, b.height], [REEL_W, REEL_H, REEL_W, REEL_H]);
    const pixel = async (buf: Buffer, x: number, y: number) => {
      const img = await loadImage(buf);
      const c = createCanvas(img.width, img.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3));
    };
    const top = 285 + 200; // the meme starts 285 px down ((1920 - 1350) / 2)
    const panel = 285 + 1350 - 60;
    assert.deepEqual(await pixel(full, 540, top), await pixel(setup, 540, top), 'the top of the meme is the same in both');
    const [r, g, bl] = await pixel(full, 40, panel);
    assert.ok(r > 150 && g < 60 && bl < 60, 'the full frame shows the red panel');
    const [r2] = await pixel(setup, 40, panel);
    assert.ok(r2 < r - 40, 'the setup frame darkens and blurs it');
  });
});

describe('a server without ffmpeg', () => {
  after(() => setConfigForTests(null));

  it('says how to fix it (503), instead of failing obscurely', async () => {
    setConfigForTests(loadConfig({ FFMPEG_PATH: path.join(os.tmpdir(), 'definitely-not-ffmpeg-xyz.exe') }));
    const svc = new VideoService({} as any, {} as any);
    const d = svc.describe();
    assert.equal(d.available, false);
    assert.match(String(d.problem), /FFMPEG_PATH points to a file that does not exist/);
    await assert.rejects(svc.make('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', { style: 'reveal', seconds: 8 }), (e: any) => e instanceof ServiceUnavailableException && /winget install Gyan\.FFmpeg/.test(JSON.stringify(e.getResponse())));
  });
});

describe('a real video (only when ffmpeg is installed)', () => {
  const found = locateFfmpeg(process.env.FFMPEG_PATH);
  it('makes a playable 9:16 MP4 from a meme', { skip: found.path ? false : 'ffmpeg is not installed on this machine' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-'));
    try {
      const { setup, full } = await composeReelFrames(path.join(TEST_ASSETS_ROOT, 'compare_reaction.jpg'), 0.38);
      fs.writeFileSync(path.join(dir, 's.png'), setup);
      fs.writeFileSync(path.join(dir, 'f.png'), full);
      const out = path.join(dir, 'o.mp4');
      await runFfmpeg(found.path as string, buildFfmpegArgs({ style: 'reveal', seconds: 4, setupPng: path.join(dir, 's.png'), fullPng: path.join(dir, 'f.png'), out }));
      const head = fs.readFileSync(out).subarray(0, 12);
      assert.equal(head.toString('ascii', 4, 8), 'ftyp', 'an MP4 file');
      assert.ok(fs.statSync(out).size > 10_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
