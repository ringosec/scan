export function byteAt(buf, i) {
  if (!Number.isInteger(i) || i < 0 || i >= buf.length) throw new RangeError('index');
  return buf[i];
}
