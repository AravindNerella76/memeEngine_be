import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'net';
import { Module } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { createCanvas } from '@napi-rs/canvas';
import { PhoneUploadController } from '../controllers/phone-upload.controller';
import { PHONE_BOX_MAX_FILES, PHONE_BOX_MINUTES, PhoneUploadService } from '../services/phone-upload.service';
import { IS_PUBLIC } from '../auth/public.decorator';

const canvas = createCanvas(40, 40);
canvas.getContext('2d').fillRect(0, 0, 20, 20);
const PNG = canvas.toBuffer('image/png');

describe('add from phone', () => {
  let base = '';
  let close: () => Promise<void>;
  let service: PhoneUploadService;

  before(async () => {
    @Module({ controllers: [PhoneUploadController], providers: [PhoneUploadService] })
    class TestModule {}
    const app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    service = app.get(PhoneUploadService);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/phone-upload`;
    close = () => app.close();
  });
  after(() => close());

  const open = async () => (await (await fetch(`${base}/sessions`, { method: 'POST' })).json()) as { id: string; token: string };
  const send = (token: string, bytes: Buffer = PNG, name = 'IMG_1.png') => {
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), name);
    return fetch(`${base}/send`, { method: 'POST', headers: { 'X-Upload-Token': token }, body: form });
  };

  it('only the phone route is open without signing in', () => {
    const isPublic = (name: keyof PhoneUploadController) => Boolean(new Reflector().get(IS_PUBLIC, PhoneUploadController.prototype[name]));
    assert.equal(isPublic('send'), true);
    for (const name of ['create', 'list', 'file', 'close'] as const) assert.equal(isPublic(name), false, name);
  });

  it('a picture sent from the phone reaches the computer unchanged', async () => {
    const box = await open();
    assert.equal((await send(box.token)).status, 200);
    const { files } = (await (await fetch(`${base}/sessions/${box.id}`)).json()) as { files: { id: string; name: string }[] };
    assert.equal(files.length, 1);
    assert.equal(files[0].name, 'IMG_1.png');
    const res = await fetch(`${base}/sessions/${box.id}/files/${files[0].id}`);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  });

  it('refuses a wrong token, the computer id used as a token, and a closed box', async () => {
    const box = await open();
    assert.equal((await send('0'.repeat(48))).status, 404);
    assert.equal((await send(box.id)).status, 404);
    await fetch(`${base}/sessions/${box.id}`, { method: 'DELETE' });
    assert.equal((await send(box.token)).status, 404);
  });

  it('refuses something that is not a picture', async () => {
    const box = await open();
    assert.equal((await send(box.token, Buffer.from('<html></html>'))).status, 400);
    assert.equal(service.list(box.id).length, 0);
  });

  it('takes a limited number of pictures', async () => {
    const box = await open();
    for (let i = 0; i < PHONE_BOX_MAX_FILES; i++) assert.equal((await send(box.token)).status, 200);
    assert.equal((await send(box.token)).status, 409);
  });

  it('ends after a few minutes', async () => {
    const box = await open();
    service.now = () => Date.now() + (PHONE_BOX_MINUTES + 1) * 60_000;
    try {
      assert.equal((await send(box.token)).status, 404);
      assert.equal((await fetch(`${base}/sessions/${box.id}`)).status, 404);
    } finally {
      service.now = Date.now;
    }
  });
});
