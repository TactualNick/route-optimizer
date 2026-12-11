import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, encodeShare, decodeShare, isValidOrder } from '../js/share.js';

const stops = [
  { text: 'Empire State Building, New York', time: '', dwell: '0', pinned: true, tags: ['home'], geo: { lat: 40.7484421, lon: -73.9856589 } },
  { text: 'Times Square', time: '09:30', dwell: '15', pinned: false, tags: ['client', 'urgent'], geo: { lat: 40.758, lon: -73.9855 } },
  { text: 'Café “Ünïcode” & <b>tags</b>', time: '', dwell: '', pinned: false, tags: [], geo: { lat: 40.7, lon: -74.0 } },
  { text: 'Central Park Zoo', time: '', dwell: '0', pinned: true, tags: ['<i>zoo</i>'], geo: { lat: 40.7678, lon: -73.9718 } },
];

function payload(overrides = {}) {
  return buildPayload({ mode: 'walking', roundTrip: false, startTime: '08:45', defaultMinutes: 5, stops, order: [0, 2, 1, 3], ...overrides });
}

const enc = (p) => `j${Buffer.from(JSON.stringify(p)).toString('base64url')}`;

test('round trip through encode/decode keeps everything', async () => {
  const code = await encodeShare(payload({ roundTrip: true }));
  assert.match(code, /^[zj][A-Za-z0-9_-]+$/, 'URL-safe');
  const out = await decodeShare(code);
  assert.equal(out.mode, 'walking');
  assert.equal(out.roundTrip, true);
  assert.equal(out.startTime, '08:45');
  assert.equal(out.defaultMinutes, 5);
  assert.deepEqual(out.order, [0, 2, 1, 3]);
  assert.deepEqual(out.stops.map((s) => s.text), stops.map((s) => s.text));
  assert.deepEqual(out.stops.map((s) => s.pinned), [true, false, false, true]);
  assert.deepEqual(out.stops.map((s) => s.tags), [['home'], ['client', 'urgent'], [], ['<i>zoo</i>']]);
  assert.equal(out.stops[1].time, '09:30');
  assert.equal(out.stops[1].dwell, '15');
  assert.equal(out.stops[3].dwell, '0');
  assert.equal(out.stops[0].geo.lat, 40.74844);
});

test('links stay short enough to paste (100 stops)', async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ text: `${100 + i} Main Street, Springfield`, time: '', dwell: '', pinned: i === 0, tags: i % 3 ? [] : ['north'], geo: { lat: 40 + i / 1000, lon: -74 - i / 1000 } }));
  const code = await encodeShare(buildPayload({ mode: 'driving', roundTrip: true, startTime: '09:00', defaultMinutes: 0, stops: many, order: [...Array(100).keys()] }));
  assert.ok(code.length < 4000, `length ${code.length}`);
});

test('rejects malformed or tampered links', async () => {
  const good = payload();
  const withStop = (i, k, v) => ({ ...good, s: good.s.map((s, j) => (j === i ? Object.assign([...s], { [k]: v }) : s)) });
  await assert.rejects(decodeShare(''), /Invalid/);
  await assert.rejects(decodeShare('z!!!'), /Invalid/);
  await assert.rejects(decodeShare('zAAAA'), /Invalid/);
  await assert.rejects(decodeShare('x' + 'A'.repeat(10)), /Invalid/);
  await assert.rejects(decodeShare(enc({ ...good, v: 3 })), /version/);
  await assert.rejects(decodeShare(enc({ ...good, m: 'fly' })), /mode/);
  await assert.rejects(decodeShare(enc({ ...good, r: 2 })), /round trip/);
  await assert.rejects(decodeShare(enc({ ...good, t: '9am' })), /start time/);
  await assert.rejects(decodeShare(enc({ ...good, o: [0, 1, 1, 3] })), /order/);
  await assert.rejects(decodeShare(enc({ ...good, o: [0, 2, 1, 3, 0] })), /order/);
  await assert.rejects(decodeShare(enc({ ...good, o: [2, 0, 1, 3] })), /order/, 'pinned stop 0 moved');
  await assert.rejects(decodeShare(enc(withStop(1, 1, 999))), /coordinates/);
  await assert.rejects(decodeShare(enc(withStop(0, 0, ''))), /address/);
  await assert.rejects(decodeShare(enc(withStop(1, 3, '25:00'))), /time/);
  await assert.rejects(decodeShare(enc(withStop(1, 5, true))), /pin/);
  await assert.rejects(decodeShare(enc(withStop(1, 6, 'tag'))), /tags/);
  await assert.rejects(decodeShare(enc(withStop(1, 6, [7]))), /tags/);
  await assert.rejects(decodeShare(enc(withStop(1, 6, ['x'.repeat(41)]))), /tags/);
  // plain (uncompressed) form is accepted too
  assert.equal((await decodeShare(enc(good))).stops.length, 4);
});

test('version 1 links still open', async () => {
  const s = [
    ['Home', 40.7, -74, '08:15', ''],
    ['Shop', 40.71, -74.01, '10:00', '20'],
    ['Office', 40.72, -74.02, '', ''],
  ];
  const v1 = (e, o) => decodeShare(enc({ v: 1, m: 'd', e, d: 5, s, o }));

  const open = await v1('a', [0, 2, 1]);
  assert.equal(open.roundTrip, false);
  assert.equal(open.startTime, '08:15', 'the start row held the departure time');
  assert.deepEqual(open.stops.map((x) => x.pinned), [true, false, false]);
  assert.equal(open.stops[0].time, '');
  assert.equal(open.stops[0].dwell, '0', 'nothing was spent at a v1 start');
  assert.deepEqual(open.order, [0, 2, 1]);

  const round = await v1('s', [0, 2, 1, 0]);
  assert.equal(round.roundTrip, true);
  assert.deepEqual(round.order, [0, 2, 1], 'the return to the start is implied now');

  const fixedEnd = await v1('x', [0, 1, 2]);
  assert.deepEqual(fixedEnd.stops.map((x) => x.pinned), [true, false, true]);
  assert.deepEqual(fixedEnd.stops[1].tags, []);

  await assert.rejects(v1('x', [0, 2, 1]), /order/);
  await assert.rejects(v1('s', [0, 2, 1]), /order/);
  await assert.rejects(v1('q', [0, 1, 2]), /finish/);
});

test('rejects oversized decompressed payloads', async () => {
  const huge = new Uint8Array(2_000_000).fill(32); // 2 MB of spaces compresses to almost nothing
  const stream = new Blob([huge]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  await assert.rejects(decodeShare(`z${Buffer.from(bytes).toString('base64url')}`), /too large/);
});

test('order validation keeps pinned stops in place', () => {
  assert.ok(isValidOrder([2, 0, 1], [false, false, false]));
  assert.ok(isValidOrder([0, 2, 1], [true, false, false]));
  assert.ok(!isValidOrder([2, 0, 1], [true, false, false]));
  assert.ok(isValidOrder([1, 0, 2], [false, false, true]));
  assert.ok(!isValidOrder([0, 2, 1], [false, false, true]));
  assert.ok(!isValidOrder([0, 1], [false, false, false]));
  assert.ok(!isValidOrder([0, 1, 1], [false, false, false]));
  assert.ok(!isValidOrder([0, 1.5, 2], [false, false, false]));
});
