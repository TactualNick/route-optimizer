// Share links: the whole route (stops, settings and the optimized order) is packed into the
// URL fragment (#r=…). Fragments are never sent to the web server, so nothing is stored
// anywhere; whoever has the link can read the addresses in it.
//
// Payload (version 1):
//   { v: 1, m: 'd'|'w', e: 'a'|'s'|'x', d: defaultMinutes, s: [[text, lat, lon, time, dwell], …], o: [order] }
//   m: driving/walking. e: finish anywhere / back at start / at the last stop in s.
//   s[0] is the start and its time is the departure time. o lists indices into s.

export const MAX_SHARED_STOPS = 101; // 100 stops + an explicit final destination
const MAX_FRAGMENT = 200_000;
const MAX_JSON_BYTES = 1_000_000;
const MAX_TEXT = 500;

const MODES = { d: 'driving', w: 'walking' };
const ENDS = { a: 'anywhere', s: 'start', x: 'address' };
const invert = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k]));
const MODE_CODES = invert(MODES);
const END_CODES = invert(ENDS);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---------- base64url ----------

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// ---------- compression (falls back to plain JSON where CompressionStream is missing) ----------

const canCompress = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

async function readAll(stream, limit) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Shared route is too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return readAll(stream, Infinity);
}

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return readAll(stream, MAX_JSON_BYTES);
}

// ---------- payload ----------

const round = (x) => Math.round(x * 1e5) / 1e5; // ~1 m precision

/**
 * Build the payload from a finished result.
 * stops: [{text, time, dwell, geo:{lat, lon}}], already in solver index order.
 */
export function buildPayload({ mode, endMode, defaultMinutes, departure, stops, order }) {
  return {
    v: 1,
    m: MODE_CODES[mode],
    e: END_CODES[endMode],
    d: defaultMinutes,
    s: stops.map((s, i) => [
      s.text.slice(0, MAX_TEXT),
      round(s.geo.lat),
      round(s.geo.lon),
      i === 0 ? departure : s.time || '',
      i === 0 ? '' : String(s.dwell ?? ''),
    ]),
    o: order,
  };
}

/** Encode a payload into the string that goes after "#r=". */
export async function encodeShare(payload) {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  return canCompress ? `z${toBase64Url(await deflate(json))}` : `j${toBase64Url(json)}`;
}

/** Decode and validate a "#r=" value. Throws on anything malformed. */
export async function decodeShare(str) {
  if (typeof str !== 'string' || str.length < 2 || str.length > MAX_FRAGMENT) throw new Error('Invalid share link');
  const kind = str[0];
  let bytes;
  try {
    bytes = fromBase64Url(str.slice(1));
  } catch {
    throw new Error('Invalid share link');
  }
  if (kind === 'z') {
    if (!canCompress) throw new Error('This browser cannot open compressed share links');
    try {
      bytes = await inflate(bytes);
    } catch (err) {
      throw new Error(err.message === 'Shared route is too large' ? err.message : 'Invalid share link');
    }
  } else if (kind !== 'j' || bytes.length > MAX_JSON_BYTES) {
    throw new Error('Invalid share link');
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Invalid share link');
  }
  return validate(data);
}

function validate(p) {
  const bad = (why) => {
    throw new Error(`Invalid share link (${why})`);
  };
  if (!p || typeof p !== 'object' || p.v !== 1) bad('unknown version');
  const mode = MODES[p.m] ?? bad('mode');
  const endMode = ENDS[p.e] ?? bad('finish');
  const defaultMinutes = Number.isFinite(p.d) && p.d >= 0 && p.d <= 600 ? p.d : bad('minutes');
  if (!Array.isArray(p.s) || p.s.length < 2 || p.s.length > MAX_SHARED_STOPS) bad('stops');
  const stops = p.s.map((s) => {
    if (!Array.isArray(s) || s.length !== 5) bad('stop');
    const [text, lat, lon, time, dwell] = s;
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) bad('address');
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) bad('coordinates');
    if (typeof time !== 'string' || (time !== '' && !TIME.test(time))) bad('time');
    if (typeof dwell !== 'string' || (dwell !== '' && !(Number(dwell) >= 0 && Number(dwell) <= 600))) bad('stop minutes');
    return { text, time, dwell, geo: { lat, lon, label: text } };
  });
  const order = p.o;
  if (!isValidOrder(order, stops.length, endMode)) bad('order');
  return { mode, endMode, defaultMinutes, stops, order };
}

/** The order must start at 0, visit every stop once, and respect the finish setting. */
export function isValidOrder(order, n, endMode) {
  if (!Array.isArray(order) || !order.every((i) => Number.isInteger(i) && i >= 0 && i < n)) return false;
  if (order[0] !== 0) return false;
  const visits = endMode === 'start' ? order.slice(0, -1) : order;
  if (endMode === 'start' && order[order.length - 1] !== 0) return false;
  if (endMode === 'address' && order[order.length - 1] !== n - 1) return false;
  return visits.length === n && new Set(visits).size === n;
}
