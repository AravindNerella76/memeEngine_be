/**
 * Bytes read back from MongoDB as a Node Buffer.
 *
 * A Buffer field read with `.lean()` comes back as a BSON `Binary`, not a Buffer. Handed to `res.send` it is sent as
 * JSON (a quoted base64 string, which Instagram rejects as "format could not be recognised"), and `fs.writeFileSync`
 * throws on it. Every stored picture goes through here before it is sent or written.
 */
export function toNodeBuffer(value: unknown): Buffer | null {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const b = value as { _bsontype?: string; buffer?: unknown; position?: unknown };
  if (b._bsontype === 'Binary' && b.buffer instanceof Uint8Array) {
    // a Binary's buffer can be larger than its content: `position` is how many bytes are used
    const used = typeof b.position === 'number' ? Math.min(b.position, b.buffer.byteLength) : b.buffer.byteLength;
    return Buffer.from(b.buffer.buffer, b.buffer.byteOffset, used);
  }
  return null;
}
