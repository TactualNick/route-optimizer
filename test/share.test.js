import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, encodeShare, decodeShare, isValidOrder } from '../js/share.js';

const stops = [
  { text: 'Empire State Building, New York', time: '', dwell: '', geo: { lat: 40.7484421, lon: -73.9856589 } },
  { text: 'Times Square', time: '09:30', dwell: '15', geo: { lat: 40.758, lon: -73.9855 } },
  { text: 'Café “Ünïcode” & <b>tags</b>', time: '', dwell: '', geo: { lat: 40.7, lon: -74.0 } },
  { text: 'Central Park Zoo', time: '', dwell: '0', geo: { lat: 40.7678, lon: -73.9718 } },
];

function payload(overrides = {}) {
  return buildPayload({ mode: 'walking', endMode: 'address', defaultMinutes: 5, departure: '08:45', stops, order: [0, 2, 1, 3], ...overrides });
}

test('round trip through encode/decode keeps everything', async () => {
  const code = await encodeShare(payload());
  assert.match(code, /^[zj][A-Za-z0-9_-]+$/, 'URL-safe');
  const out = await decodeShare(code);
  assert.equal(out.mode, 'walking');
  assert.equal(out.endMode, 'address');
  assert.equal(out.defaultMinutes, 5);
  assert.deepEqual(out.order, [0, 2, 1, 3]);
  assert.deepEqual(out.stops.map((s) => s.text), stops.map((s) => s.text));
  assert.equal(out.stops[0].time, '08:45', 'departure travels in the start stop');
  assert.equal(out.stops[1].time, '09:30');
  assert.equal(out.stops[1].dwell, '15');
  assert.equal(out.stops[3].dwell, '0');
  assert.equal(out.stops[0].geo.lat, 40.74844);
});

test('links stay short enough to paste (100 stops)', async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ text: `${100 + i} Main Street, Springfield`, time: '', dwell: '', geo: { lat: 40 + i / 1000, lon: -74 - i / 1000 } }));
  const code = await encodeShare(buildPayload({ mode: 'driving', endMode: 'anywhere', defaultMinutes: 0, departure: '09:00', stops: many, order: [...Array(100).keys()] }));
  assert.ok(code.length < 4000, `length ${code.length}`);
});

test('rejects malformed or tampered links', async () => {
  const good = payload();
  const enc = async (p) => `j${Buffer.from(JSON.stringify(p)).toString('base64url')}`;
  await assert.rejects(decodeShare(''), /Invalid/);
  await assert.rejects(decodeShare('z!!!'), /Invalid/);
  await assert.rejects(decodeShare('zAAAA'), /Invalid/);
  await assert.rejects(decodeShare('x' + 'A'.repeat(10)), /Invalid/);
  await assert.rejects(decodeShare(await enc({ ...good, v: 2 })), /version/);
  await assert.rejects(decodeShare(await enc({ ...good, m: 'fly' })), /mode/);
  await assert.rejects(decodeShare(await enc({ ...good, o: [0, 1, 1, 3] })), /order/);
  await assert.rejects(decodeShare(await enc({ ...good, o: [1, 0, 2, 3] })), /order/);
  await assert.rejects(decodeShare(await enc({ ...good, s: [[...good.s[0]], ['x', 999, 0, '', ''], ...good.s.slice(2)] })), /coordinates/);
  await assert.rejects(decodeShare(await enc({ ...good, s: [['', 1, 1, '', ''], ...good.s.slice(1)] })), /address/);
  await assert.rejects(decodeShare(await enc({ ...good, s: [[...good.s[0].slice(0, 3), '25:00', ''], ...good.s.slice(1)] })), /time/);
  // plain (uncompressed) form is accepted too
  assert.equal((await decodeShare(await enc(good))).stops.length, 4);
});

test('rejects oversized decompressed payloads', async () => {
  const huge = new Uint8Array(2_000_000).fill(32); // 2 MB of spaces compresses to almost nothing
  const stream = new Blob([huge]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  await assert.rejects(decodeShare(`z${Buffer.from(bytes).toString('base64url')}`), /too large/);
});

test('order validation follows the finish setting', () => {
  assert.ok(isValidOrder([0, 2, 1], 3, 'anywhere'));
  assert.ok(isValidOrder([0, 2, 1, 0], 3, 'start'));
  assert.ok(!isValidOrder([0, 2, 1], 3, 'start'));
  assert.ok(isValidOrder([0, 1, 2], 3, 'address'));
  assert.ok(!isValidOrder([0, 2, 1], 3, 'address'));
  assert.ok(!isValidOrder([0, 1], 3, 'anywhere'));
  assert.ok(!isValidOrder([0, 1.5, 2], 3, 'anywhere'));
});
