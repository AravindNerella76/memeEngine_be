/**
 * "Use this Instagram post": reading pasted links, finding the post's picture through Meta's documented routes (your own
 * account, Business Discovery, the public preview), and refusing everything that is not an Instagram post or picture.
 * Instagram itself is faked: no network.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';
import { InstagramLinkService, LINKS_PER_MINUTE, metaContent, parseInstagramLink, pictureOf, usernameFrom } from '../services/instagram-link.service';
import { loadConfig, setConfigForTests } from '../config/app-config';
import { TEST_ASSETS_ROOT } from '../security/path-guard';

const JPEG = fs.readFileSync(path.join(TEST_ASSETS_ROOT, 'compare_reaction.jpg'));
const CDN = (name: string) => `https://scontent-bom1-1.cdninstagram.com/v/t51/${name}.jpg?stp=dst-jpg&_nc_ht=x`;

describe('reading a pasted Instagram link', () => {
  it('takes every common form of a post link', () => {
    const cases: Array<[string, Partial<ReturnType<typeof parseInstagramLink>>]> = [
      ['https://www.instagram.com/p/DAbc123xyz_/', { shortcode: 'DAbc123xyz_', index: 0, reel: false, username: null }],
      ['https://www.instagram.com/p/DAbc123xyz_/?igsh=MWQ1ZGUxMzBkMA==&img_index=3', { shortcode: 'DAbc123xyz_', index: 2 }],
      ['instagram.com/reel/C9-xYz_ab12/?utm_source=ig_web_copy_link', { shortcode: 'C9-xYz_ab12', reel: true }],
      ['https://instagram.com/reels/C9xYzab12/', { shortcode: 'C9xYzab12', reel: true }],
      ['https://m.instagram.com/tv/B7abcdEFg/', { shortcode: 'B7abcdEFg', reel: true }],
      ['https://instagr.am/p/BXYZ12345/', { shortcode: 'BXYZ12345' }],
      ['https://www.instagram.com/kanyaraasi_memes/p/DAbc123xyz_/', { shortcode: 'DAbc123xyz_', username: 'kanyaraasi_memes' }],
      ['  https://www.instagram.com/p/DAbc123xyz_  ', { shortcode: 'DAbc123xyz_' }]
    ];
    for (const [link, want] of cases) {
      const got = parseInstagramLink(link);
      assert.ok(got, link);
      for (const [k, v] of Object.entries(want)) assert.deepEqual((got as any)[k], v, `${link}: ${k}`);
      assert.equal(got!.canonical, `https://www.instagram.com/p/${got!.shortcode}/`);
    }
  });

  it('refuses profiles, stories, other sites, look-alike hosts and odd codes', () => {
    for (const bad of [
      'https://www.instagram.com/kanyaraasi_memes/',
      'https://www.instagram.com/stories/someone/123456789/',
      'https://www.instagram.com.evil.example/p/DAbc123xyz_/',
      'https://evil.example/www.instagram.com/p/DAbc123xyz_/',
      'https://user:pw@www.instagram.com/p/DAbc123xyz_/',
      'https://www.instagram.com/p/ab/',
      'https://www.instagram.com/p/DAbc123xyz_%2F..%2F/',
      'https://www.instagram.com/a/b/p/DAbc123xyz_/',
      'javascript:alert(1)',
      'two words',
      42,
      undefined
    ]) {
      assert.equal(parseInstagramLink(bad), null, String(bad));
    }
  });
});

describe('reading what Instagram shares about a post', () => {
  it('finds meta tags in either attribute order, with entities decoded', () => {
    const html = `<meta property="og:image" content="${CDN('a').replace(/&/g, '&amp;')}" /><meta content="12 likes, 3 comments - kanyaraasi_memes on November 17, 2026: &quot;Ayyo&quot;" name="description">`;
    assert.equal(metaContent(html, 'og:image'), CDN('a'));
    assert.match(String(metaContent(html, 'description')), /"Ayyo"/);
    assert.equal(metaContent(html, 'og:title'), null);
  });

  it('finds the account name in the ways Instagram writes it', () => {
    assert.equal(usernameFrom('A post shared by Kanya Raasi (@kanyaraasi_memes)'), 'kanyaraasi_memes');
    assert.equal(usernameFrom('12 likes, 3 comments - telugu.trolls on November 17, 2026: "x"'), 'telugu.trolls');
    assert.equal(usernameFrom('<a href="https://www.instagram.com/memes_page/?utm_source=ig_embed">'), 'memes_page');
    assert.equal(usernameFrom('<a href="https://www.instagram.com/p/DAbc123xyz_/">'), null, 'a post path is not an account');
    assert.equal(usernameFrom('nothing here'), null);
  });

  it('chooses the right picture: a carousel\'s N-th, a video\'s cover, the cover when Instagram leaves media_url out', () => {
    const album = { media_type: 'CAROUSEL_ALBUM', children: { data: [{ media_type: 'IMAGE', media_url: CDN('one') }, { media_type: 'VIDEO', media_url: 'https://video.cdninstagram.com/v.mp4', thumbnail_url: CDN('cover2') }] } };
    assert.deepEqual(pictureOf(album, 0), { url: CDN('one'), isVideo: false, of: 2 });
    assert.deepEqual(pictureOf(album, 1), { url: CDN('cover2'), isVideo: true, of: 2 });
    assert.equal(pictureOf(album, 9).url, CDN('cover2'), 'past the end: the last one');
    assert.deepEqual(pictureOf({ media_type: 'VIDEO', media_url: 'https://video.cdninstagram.com/v.mp4', thumbnail_url: CDN('cover') }, 0), { url: CDN('cover'), isVideo: true });
    assert.equal(pictureOf({ media_type: 'IMAGE', thumbnail_url: CDN('t') }, 0).url, CDN('t'));
  });
});

describe('getting the picture of a post', () => {
  let svc: InstagramLinkService;
  let calls: string[];
  let pages: string[];
  let downloads: string[];
  let connected: boolean;

  const OWN = 'DOwn1234567';
  const OTHER = 'DOther12345';

  beforeEach(() => {
    setConfigForTests(loadConfig({}));
    calls = [];
    pages = [];
    downloads = [];
    connected = true;
    svc = new InstagramLinkService({ getDecryptedTokenForPublishing: async () => (connected ? { accessToken: 'tok', instagramUserId: '178414', username: 'kanyaraasi_memes' } : null) } as any);
    svc.fetcher = async url => {
      calls.push(url);
      if (url.includes('/178414/media?')) return { status: 200, body: { data: [{ permalink: `https://www.instagram.com/p/${OWN}/`, media_type: 'IMAGE', media_url: CDN('own') }] } };
      if (url.includes('instagram_oembed')) return { status: 200, body: { html: '<blockquote>A post shared by Telugu Trolls (@telugu.trolls)</blockquote>' } };
      if (url.includes('business_discovery')) {
        return { status: 200, body: { business_discovery: { username: 'telugu.trolls', media: { data: [{ shortcode: OTHER, media_type: 'CAROUSEL_ALBUM', children: { data: [{ media_type: 'IMAGE', media_url: CDN('bd1') }, { media_type: 'IMAGE', media_url: CDN('bd2') }] } }] } } } };
      }
      return { status: 400, body: { error: { message: 'unexpected' } } };
    };
    svc.pageFetcher = async url => {
      pages.push(url);
      return `<html><meta property="og:image" content="${CDN('preview')}"><meta name="description" content="5 likes - someone.else on November 17, 2026: x"></html>`;
    };
    svc.downloader = async url => (downloads.push(url), JPEG);
  });

  it('your own post: the full picture through your account, without opening the public page', async () => {
    const p = await svc.fetchPicture(`https://www.instagram.com/p/${OWN}/`);
    assert.equal(p.source, 'your account');
    assert.equal(p.quality, 'full');
    assert.equal(p.username, 'kanyaraasi_memes');
    assert.equal(p.note, null);
    assert.deepEqual(downloads, [CDN('own')]);
    assert.equal(pages.length, 0);
    assert.ok(p.width > 100 && p.mime === 'image/jpeg' && p.ext === 'jpg');
  });

  it('another business or creator account: the account name from the embed code, then Business Discovery (the picture asked for)', async () => {
    const p = await svc.fetchPicture(`https://www.instagram.com/p/${OTHER}/?img_index=2`);
    assert.equal(p.source, 'business discovery');
    assert.equal(p.quality, 'full');
    assert.equal(p.username, 'telugu.trolls');
    assert.deepEqual(downloads, [CDN('bd2')]);
    assert.match(String(p.note), /Picture 2 of 2/);
    const bd = calls.find(c => c.includes('business_discovery'))!;
    assert.match(decodeURIComponent(bd), /business_discovery\.username\(telugu\.trolls\)/);
  });

  it('without a connected account: the public preview, said to be a preview', async () => {
    connected = false;
    const p = await svc.fetchPicture('https://www.instagram.com/reel/DSome12345/');
    assert.equal(p.source, 'public preview');
    assert.equal(p.quality, 'preview');
    assert.equal(p.isVideo, true);
    assert.match(String(p.note), /smaller preview/);
    assert.match(String(p.note), /cover picture/);
    assert.deepEqual(pages, ['https://www.instagram.com/p/DSome12345/'], 'only the post itself is opened, from the parsed code');
    assert.equal(calls.length, 0, 'no Graph API calls without an account');
  });

  it('asks Instagram once: the same link again is answered from memory', async () => {
    await svc.fetchPicture(`https://www.instagram.com/p/${OWN}/`);
    await svc.fetchPicture(`instagram.com/p/${OWN}`);
    assert.equal(downloads.length, 1);
  });

  it('refuses what is not an Instagram post, a picture from elsewhere, and things that are not pictures', async () => {
    await assert.rejects(svc.fetchPicture('https://example.com/p/DAbc123xyz_/'), BadRequestException);
    connected = false;
    svc.pageFetcher = async () => '<meta property="og:image" content="https://evil.example/x.jpg">';
    await assert.rejects(svc.fetchPicture('https://www.instagram.com/p/DElsewhere1/'), (e: any) => e instanceof NotFoundException && /screenshot/.test(e.message));
    assert.equal(downloads.length, 0, 'nothing downloaded from outside Instagram');
    svc.pageFetcher = async () => `<meta property="og:image" content="${CDN('html')}">`;
    svc.downloader = async () => Buffer.from('<html>login</html>');
    await assert.rejects(svc.fetchPicture('https://www.instagram.com/p/DNotPic123/'), NotFoundException);
  });

  it('a private or deleted post: says what to do instead', async () => {
    connected = false;
    svc.pageFetcher = async () => '<html><title>Login • Instagram</title></html>';
    await assert.rejects(svc.fetchPicture('https://www.instagram.com/p/DPrivate12/'), (e: any) => /Connect Instagram in Settings/.test(e.message) && /screenshot/.test(e.message));
  });

  it('only letters, digits, dots and underscores of an account name ever reach the Graph API (nothing can be injected)', async () => {
    svc.fetcher = async url => {
      calls.push(url);
      if (url.includes('/178414/media?')) return { status: 200, body: { data: [] } };
      if (url.includes('instagram_oembed')) return { status: 200, body: { html: 'A post shared by X (@evil.name){media{id,caption}}' } };
      if (url.includes('business_discovery')) return { status: 200, body: { business_discovery: { media: { data: [] } } } };
      return { status: 400, body: { error: {} } };
    };
    svc.pageFetcher = async () => `<meta property="og:image" content="${CDN('p')}">`;
    const p = await svc.fetchPicture('https://www.instagram.com/p/DInject123/');
    assert.equal(p.source, 'public preview', 'not found through Business Discovery: the preview is used');
    const bd = calls.filter(c => c.includes('business_discovery')).map(c => decodeURIComponent(c));
    assert.equal(bd.length, 1);
    assert.match(bd[0], /fields=business_discovery\.username\(evil\.name\)\{username,media\.limit\(50\)\{shortcode,/);
    assert.ok(!bd[0].includes('caption'), 'the text around the name is never part of the request');
    assert.equal(usernameFrom('(@bad name)'), null, 'a space ends a name: nothing half-read is used');
  });

  it('at most a few lookups a minute', async () => {
    connected = false;
    let n = 0;
    const tries = async () => {
      for (; n < LINKS_PER_MINUTE + 1; n++) await svc.fetchPicture(`https://www.instagram.com/p/DRate${String(n).padStart(6, '0')}/`);
    };
    await assert.rejects(tries(), (e: any) => e instanceof HttpException && e.getStatus() === 429);
    assert.equal(n, LINKS_PER_MINUTE);
  });
});
