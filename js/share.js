// Share links: the whole route (stops, settings and the optimized order) is packed into the
// URL fragment (#r=…). Fragments are never sent to the web server, so nothing is stored
// anywhere; whoever has the link can read the addresses in it.
//
// Payload (version 2):
//   { v: 2, m: 'd'|'w', r: 0|1, t: 'HH:MM', d: defaultMinutes,
//     s: [[text, lat, lon, time, dwell, pinned (0|1), [tags]], …], o: [order] }
//   m: driving/walking. r: round trip. t: start time. A pinned stop keeps its index in s
//   as its position in the route. o lists indices into s.
// Version 1 links (fixed start, finish anywhere / back at start / at the last stop) still open.

export const MAX_SHARED_STOPS = 100;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 40;
const MAX_FRAGMENT = 200_000;
const MAX_JSON_BYTES = 1_000_000;
const MAX_TEXT = 500;

const MODES = { d: 'driving', w: 'walking' };
const ENDS_V1 = { a: 'anywhere', s: 'start', x: 'address' };
const MODE_CODES = Object.fromEntries(Object.entries(MODES).map(([k, v]) => [v, k]));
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
 * stops: [{text, time, dwell, pinned, tags, geo:{lat, lon}}], already in solver index order.
 */
export function buildPayload({ mode, roundTrip, startTime, defaultMinutes, stops, order }) {
  return {
    v: 2,
    m: MODE_CODES[mode],
    r: roundTrip ? 1 : 0,
    t: startTime,
    d: defaultMinutes,
    s: stops.map((s) => [
      s.text.slice(0, MAX_TEXT),
      round(s.geo.lat),
      round(s.geo.lon),
      s.time || '',
      String(s.dwell ?? ''),
      s.pinned ? 1 : 0,
      (s.tags ?? []).slice(0, MAX_TAGS).map((t) => t.slice(0, MAX_TAG_LENGTH)),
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

const bad = (why) => {
  throw new Error(`Invalid share link (${why})`);
};

/** Fields common to every version of a stop. */
function checkStop(text, lat, lon, time, dwell) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) bad('address');
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) bad('coordinates');
  if (typeof time !== 'string' || (time !== '' && !TIME.test(time))) bad('time');
  if (typeof dwell !== 'string' || (dwell !== '' && !(Number(dwell) >= 0 && Number(dwell) <= 600))) bad('stop minutes');
}

function validate(p) {
  if (!p || typeof p !== 'object') bad('unknown version');
  if (p.v === 1) return validateV1(p);
  if (p.v !== 2) bad('unknown version');
  const mode = MODES[p.m] ?? bad('mode');
  if (p.r !== 0 && p.r !== 1) bad('round trip');
  if (typeof p.t !== 'string' || (p.t !== '' && !TIME.test(p.t))) bad('start time');
  const defaultMinutes = Number.isFinite(p.d) && p.d >= 0 && p.d <= 600 ? p.d : bad('minutes');
  if (!Array.isArray(p.s) || p.s.length < 2 || p.s.length > MAX_SHARED_STOPS) bad('stops');
  const stops = p.s.map((s) => {
    if (!Array.isArray(s) || s.length !== 7) bad('stop');
    const [text, lat, lon, time, dwell, pinned, tags] = s;
    checkStop(text, lat, lon, time, dwell);
    if (pinned !== 0 && pinned !== 1) bad('pin');
    if (!Array.isArray(tags) || tags.length > MAX_TAGS) bad('tags');
    if (!tags.every((t) => typeof t === 'string' && t.trim() && t.length <= MAX_TAG_LENGTH)) bad('tags');
    return { text, time, dwell, pinned: pinned === 1, tags, geo: { lat, lon, label: text } };
  });
  if (!isValidOrder(p.o, stops.map((s) => s.pinned))) bad('order');
  return { mode, roundTrip: p.r === 1, startTime: p.t, defaultMinutes, stops, order: p.o };
}

/**
 * Version 1 links had a fixed start (s[0], whose time was the departure time) and a finish
 * setting. They map onto version 2 as: start pinned first, a final destination pinned last.
 */
function validateV1(p) {
  const mode = MODES[p.m] ?? bad('mode');
  const endMode = ENDS_V1[p.e] ?? bad('finish');
  const defaultMinutes = Number.isFinite(p.d) && p.d >= 0 && p.d <= 600 ? p.d : bad('minutes');
  if (!Array.isArray(p.s) || p.s.length < 2 || p.s.length > MAX_SHARED_STOPS + 1) bad('stops');
  const stops = p.s.map((s) => {
    if (!Array.isArray(s) || s.length !== 5) bad('stop');
    const [text, lat, lon, time, dwell] = s;
    checkStop(text, lat, lon, time, dwell);
    return { text, time, dwell, pinned: false, tags: [], geo: { lat, lon, label: text } };
  });
  const n = stops.length;
  let order = p.o;
  if (!Array.isArray(order) || !order.every((i) => Number.isInteger(i) && i >= 0 && i < n)) bad('order');
  if (endMode === 'start') {
    if (order[order.length - 1] !== 0) bad('order');
    order = order.slice(0, -1);
  }
  const startTime = stops[0].time;
  stops[0] = { ...stops[0], time: '', dwell: '0', pinned: true }; // nothing was spent at a v1 start
  if (endMode === 'address') stops[n - 1].pinned = true;
  if (!isValidOrder(order, stops.map((s) => s.pinned))) bad('order');
  return { mode, roundTrip: endMode === 'start', startTime, defaultMinutes, stops, order };
}

/** The order must visit every stop once and keep each pinned stop at its own index. */
export function isValidOrder(order, pinned) {
  const n = pinned.length;
  if (!Array.isArray(order) || order.length !== n) return false;
  if (!order.every((i) => Number.isInteger(i) && i >= 0 && i < n)) return false;
  if (new Set(order).size !== n) return false;
  return pinned.every((p, i) => !p || order[i] === i);
}
