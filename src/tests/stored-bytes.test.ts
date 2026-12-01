/**
 * Pictures restored from MongoDB are sent as bytes. A `.lean()` read gives a BSON Binary; sent as-is it went out as a
 * quoted base64 string, and Instagram refused it ("the image format could not be recognised").
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Binary } from 'mongodb';
import { toNodeBuffer } from '../services/stored-bytes';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

describe('toNodeBuffer', () => {
  it('turns a BSON Binary into the same bytes', () => {
    const out = toNodeBuffer(new Binary(JPEG));
    assert.ok(Buffer.isBuffer(out));
    assert.deepEqual(out, JPEG);
  });

  it('uses only the bytes a Binary holds, not its spare capacity', () => {
    const bin = new Binary();
    bin.write(JPEG, 0);
    assert.deepEqual(toNodeBuffer(bin), JPEG);
  });

  it('passes a Buffer through and copies nothing', () => {
    assert.equal(toNodeBuffer(JPEG), JPEG);
  });

  it('accepts a plain Uint8Array', () => {
    assert.deepEqual(toNodeBuffer(new Uint8Array(JPEG)), JPEG);
  });

  it('gives null for nothing or something that is not bytes', () => {
    assert.equal(toNodeBuffer(null), null);
    assert.equal(toNodeBuffer(undefined), null);
    assert.equal(toNodeBuffer('/9j/4AAQ'), null);
    assert.equal(toNodeBuffer({ foo: 1 }), null);
  });
});
