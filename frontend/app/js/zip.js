// A ZIP file of things as they are (a PDF doesn't get smaller), put together and read without holding it all in memory:
// what goes in are the stored files themselves, what comes out are slices of the archive.
const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const PIECE = 4 << 20;

async function crc32(blob) {
  let c = 0xffffffff;
  for (let at = 0; at < blob.size; at += PIECE) {
    const b = new Uint8Array(await blob.slice(at, at + PIECE).arrayBuffer());
    for (let i = 0; i < b.length; i++) c = TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const BIG = 0xffffffff;
const enc = new TextEncoder();

/** A record of the format: [bytes, value] … */
function rec(fields) {
  const b = new Uint8Array(fields.reduce((n, [k]) => n + k, 0));
  const v = new DataView(b.buffer);
  let at = 0;
  for (const [k, x] of fields) {
    if (k === 2) v.setUint16(at, x, true);
    else if (k === 4) v.setUint32(at, x, true);
    else v.setBigUint64(at, BigInt(x), true);
    at += k;
  }
  return b;
}

/** [{ name, blob, date }] → a Blob. `step(i)` before each. */
export async function zip(files, step = () => {}) {
  const parts = [];
  const list = [];
  let at = 0;
  const put = (b) => {
    parts.push(b);
    at += b.size ?? b.length;
  };
  for (let i = 0; i < files.length; i++) {
    const { name, blob, date = new Date() } = files[i];
    await step(i);
    const crc = await crc32(blob);
    const n = enc.encode(name);
    const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    const day = (Math.max(0, date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    const from = at;
    // (0x0800: the name is UTF-8; a single file is under 4 GB, the archive need not be)
    put(rec([[4, 0x04034b50], [2, 20], [2, 0x0800], [2, 0], [2, time], [2, day], [4, crc], [4, blob.size], [4, blob.size], [2, n.length], [2, 0]]));
    put(n);
    put(blob);
    const far = from >= BIG;
    list.push(rec([[4, 0x02014b50], [2, 45], [2, far ? 45 : 20], [2, 0x0800], [2, 0], [2, time], [2, day], [4, crc], [4, blob.size], [4, blob.size], [2, n.length], [2, far ? 12 : 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, far ? BIG : from]]), n);
    if (far) list.push(rec([[2, 1], [2, 8], [8, from]]));
  }
  const dir = at;
  for (const b of list) put(b);
  const size = at - dir;
  const n = files.length;
  if (dir >= BIG || n >= 0xffff) {
    const end = at;
    put(rec([[4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, n], [8, n], [8, size], [8, dir]]));
    put(rec([[4, 0x07064b50], [4, 0], [8, end], [4, 1]]));
  }
  put(rec([[4, 0x06054b50], [2, 0], [2, 0], [2, Math.min(n, 0xffff)], [2, Math.min(n, 0xffff)], [4, Math.min(size, BIG)], [4, Math.min(dir, BIG)], [2, 0]]));
  return new Blob(parts, { type: 'application/zip' });
}

/** What is in an archive: Map(name → Blob), slices of it. (Repacked by another program, its files may be squeezed: undone.) */
export async function unzip(file) {
  const view = async (a, b) => new DataView(await file.slice(Math.max(0, a), b).arrayBuffer());
  const tail = await view(file.size - 66000, file.size);
  let e = tail.byteLength - 22;
  while (e >= 0 && tail.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a ZIP file');
  let size = tail.getUint32(e + 12, true);
  let dir = tail.getUint32(e + 16, true);
  if (e >= 20 && tail.getUint32(e - 20, true) === 0x07064b50) {
    const at = Number(tail.getBigUint64(e - 12, true));
    const v = await view(at, at + 56);
    size = Number(v.getBigUint64(40, true));
    dir = Number(v.getBigUint64(48, true));
  }
  const d = await view(dir, dir + size);
  const out = new Map();
  const dec = new TextDecoder();
  for (let p = 0; p + 46 <= d.byteLength && d.getUint32(p, true) === 0x02014b50; ) {
    const how = d.getUint16(p + 10, true);
    let len = d.getUint32(p + 20, true);
    let full = d.getUint32(p + 24, true);
    const n = d.getUint16(p + 28, true);
    const x = d.getUint16(p + 30, true);
    let from = d.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(d.buffer, d.byteOffset + p + 46, n));
    for (let q = p + 46 + n, end = q + x; q + 4 <= end; q += 4 + d.getUint16(q + 2, true)) {
      if (d.getUint16(q, true) !== 1) continue;
      let k = q + 4;
      const big = () => Number(d.getBigUint64((k += 8) - 8, true));
      if (full === BIG) full = big();
      if (len === BIG) len = big();
      if (from === BIG) from = big();
    }
    p += 46 + n + x + d.getUint16(p + 32, true);
    if (name.endsWith('/')) continue;
    const h = await view(from, from + 30);
    const start = from + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    let blob = file.slice(start, start + len);
    if (how === 8) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    else if (how) continue;
    out.set(name, blob);
  }
  return out;
}
