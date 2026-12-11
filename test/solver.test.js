import { test } from 'node:test';
import assert from 'node:assert/strict';
import { optimizeRoute, costOfOrder, simulate, respectsPins } from '../js/solver.js';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function euclid(points) {
  return points.map((a) => points.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1])));
}

function randomPoints(n, seed) {
  const r = rng(seed);
  return Array.from({ length: n }, () => [r() * 1000, r() * 1000]);
}

function permutations(arr) {
  if (arr.length <= 1) return [arr];
  return arr.flatMap((x, i) => permutations([...arr.slice(0, i), ...arr.slice(i + 1)]).map((p) => [x, ...p]));
}

/** Best cost over every order that keeps the pinned stops in place. */
function bruteForce(ctx) {
  const n = ctx.dur.length;
  const pins = ctx.pins ?? new Array(n).fill(null);
  const free = [...Array(n).keys()].filter((i) => pins[i] == null);
  let best = Infinity;
  for (const p of permutations(free)) {
    const order = new Array(n);
    pins.forEach((pos, i) => pos != null && (order[pos] = i));
    let f = 0;
    for (let k = 0; k < n; k++) if (order[k] === undefined) order[k] = p[f++];
    best = Math.min(best, costOfOrder(ctx, order));
  }
  return best;
}

const pinFirst = (n) => [0, ...new Array(n - 1).fill(null)];
const pinFirstAndLast = (n) => [0, ...new Array(n - 2).fill(null), n - 1];

test('points on a line are visited in order, from whichever end is best', () => {
  const pts = [[0, 0], [30, 0], [10, 0], [40, 0], [20, 0]];
  assert.deepEqual(optimizeRoute({ dur: euclid(pts), pins: pinFirst(5) }).order, [0, 2, 4, 1, 3]);
  // With nothing pinned the route may start anywhere: it starts at one end of the line.
  const { order } = optimizeRoute({ dur: euclid(pts) });
  assert.ok([[0, 2, 4, 1, 3], [3, 1, 4, 2, 0]].some((o) => o.join() === order.join()), order.join());
});

test('exact solver matches brute force (free start, pinned start, start and end, round trip)', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const dur = euclid(randomPoints(7, seed));
    const cases = [
      { pins: null, roundTrip: false },
      { pins: pinFirst(7), roundTrip: false },
      { pins: pinFirstAndLast(7), roundTrip: false },
      { pins: pinFirst(7), roundTrip: true },
      { pins: null, roundTrip: true },
      { pins: [null, 3, null, null, 1, null, null], roundTrip: false },
    ];
    for (const k of cases) {
      const ctx = { dur, ...k };
      const res = optimizeRoute(ctx);
      assert.equal(res.exact, true);
      assert.ok(respectsPins(ctx, res.order), `seed ${seed} ${JSON.stringify(k)}`);
      assert.ok(Math.abs(res.cost - bruteForce(ctx)) < 1e-6, `seed ${seed} ${JSON.stringify(k)}`);
    }
  }
});

test('pinned stops keep their positions, the rest are reordered', () => {
  const pts = [[0, 0], [30, 0], [10, 0], [40, 0], [20, 0], [50, 0]];
  const pins = [null, null, 0, null, null, 2]; // stop 2 first, stop 5 third
  const res = optimizeRoute({ dur: euclid(pts), pins });
  assert.equal(res.order[0], 2);
  assert.equal(res.order[2], 5);
  assert.equal(new Set(res.order).size, 6);
});

test('every stop pinned gives exactly that order', () => {
  const dur = euclid(randomPoints(5, 3));
  const res = optimizeRoute({ dur, pins: [4, 2, 0, 1, 3] });
  assert.deepEqual(res.order, [2, 3, 1, 4, 0]);
});

test('rejects clashing or out-of-range pins', () => {
  const dur = euclid(randomPoints(3, 1));
  assert.throws(() => optimizeRoute({ dur, pins: [0, 0, null] }), /pinned/);
  assert.throws(() => optimizeRoute({ dur, pins: [3, null, null] }), /pinned/);
  assert.throws(() => costOfOrder({ dur, pins: [1, null, null] }, [0, 1, 2]), /pinned/);
});

test('heuristic is close to optimal when forced on small instances', () => {
  for (let seed = 10; seed < 13; seed++) {
    for (const pins of [pinFirst(9), null, [null, null, 4, null, null, null, null, null, 8]]) {
      const ctx = { dur: euclid(randomPoints(9, seed)), pins, roundTrip: pins === null || seed % 2 === 0 };
      const opt = bruteForce(ctx);
      const res = optimizeRoute(ctx, { exactLimit: 0, timeBudgetMs: 200 });
      assert.equal(res.exact, false);
      assert.ok(respectsPins(ctx, res.order));
      assert.ok(res.cost <= opt * 1.02, `seed ${seed}: ${res.cost} vs ${opt}`);
    }
  }
});

test('exact search handles 15 free stops and never loses to the heuristic', () => {
  for (const extra of [{}, { roundTrip: true }, { pins: [null, null, 5, ...new Array(13).fill(null)] }]) {
    const r = rng(31);
    const dur = euclid(randomPoints(15, 31));
    const ctx = { dur, targets: dur.map(() => (r() < 0.2 ? Math.round(r() * 4000) : null)), service: 60, ...extra };
    const res = optimizeRoute(ctx, { timeBudgetMs: 10000 });
    assert.equal(res.exact, true, JSON.stringify(extra));
    assert.ok(respectsPins(ctx, res.order));
    const h = optimizeRoute(ctx, { exactLimit: 0, timeBudgetMs: 300 });
    assert.ok(res.cost <= h.cost + 1e-6, `${JSON.stringify(extra)}: ${res.cost} vs heuristic ${h.cost}`);
  }
});

test('exact search falls back to the heuristic when out of time', () => {
  const r = rng(5);
  const dur = euclid(randomPoints(15, 5));
  const ctx = { dur, roundTrip: true, targets: dur.map(() => (r() < 0.3 ? r() * 4000 : null)), service: 60 };
  const res = optimizeRoute(ctx, { timeBudgetMs: 5 });
  assert.equal(res.exact, false);
  assert.equal(new Set(res.order).size, 15);
  assert.ok(Number.isFinite(res.cost));
});

test('handles asymmetric matrices (one-way streets)', () => {
  const r = rng(99);
  const n = 8;
  const dur = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : 10 + r() * 100)));
  for (const ctx of [{ dur, pins: pinFirst(n) }, { dur }, { dur, roundTrip: true }]) {
    assert.ok(Math.abs(optimizeRoute(ctx).cost - bruteForce(ctx)) < 1e-6);
  }
});

test('arrival-time targets override the shortest geometric order', () => {
  // Line 0 - 1 - 2 - 3, but we must be at stop 1 at t=50. Visiting it in line order
  // would mean waiting 40s; doing 2 and 3 first and coming back finishes earlier.
  const pts = [[0, 0], [10, 0], [20, 0], [30, 0]];
  const targets = [null, 50, null, null];
  const ctx = { dur: euclid(pts), pins: pinFirst(4), targets };
  const res = optimizeRoute(ctx);
  assert.equal(res.order.at(-1), 1);
  const sim = simulate(ctx, res.order);
  assert.equal(sim.late, 0);
  assert.equal(sim.finish, 50);
});

test('early arrival waits until the target time', () => {
  const pts = [[0, 0], [10, 0]];
  const ctx = { dur: euclid(pts), pins: [0, 1], targets: [null, 100], service: [0, 5] };
  const sim = simulate(ctx, [0, 1]);
  assert.equal(sim.stops[1].arrival, 10);
  assert.equal(sim.stops[1].wait, 90);
  assert.equal(sim.finish, 105);
});

test('the first stop gets its own target and minutes too', () => {
  const ctx = { dur: [[0, 10], [10, 0]], pins: [0, 1], targets: [30, null], service: [20, 5] };
  const sim = simulate(ctx, [0, 1]);
  assert.equal(sim.stops[0].arrival, 0);
  assert.equal(sim.stops[0].wait, 30);
  assert.equal(sim.stops[0].depart, 50);
  assert.equal(sim.finish, 65);
});

test('minimises lateness when targets are impossible', () => {
  const pts = [[0, 0], [100, 0], [-100, 0]];
  const ctx = { dur: euclid(pts), pins: pinFirst(3), targets: [null, 100, 120] };
  const res = optimizeRoute(ctx);
  // Visiting 1 first: on time, then late at 2 by 180. Visiting 2 first: wait, then late at 1 by 220.
  assert.deepEqual(res.order, [0, 1, 2]);
  assert.equal(simulate(ctx, res.order).late, 180);
});

test('large instance (60 stops) finishes within the time budget and beats input order', () => {
  const ctx = { dur: euclid(randomPoints(61, 7)), pins: pinFirst(61), roundTrip: true };
  const t0 = Date.now();
  const res = optimizeRoute(ctx, { timeBudgetMs: 800 });
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(res.order.length, 61);
  assert.equal(res.order[0], 0);
  assert.ok(res.cost < costOfOrder(ctx, [...Array(61).keys()]) * 0.5);
});

test('large instance with scattered pins keeps them all', () => {
  const n = 40;
  const pins = Array.from({ length: n }, (_, i) => (i % 7 === 0 ? i : null));
  const ctx = { dur: euclid(randomPoints(n, 8)), pins };
  const res = optimizeRoute(ctx, { timeBudgetMs: 400 });
  assert.ok(respectsPins(ctx, res.order));
  assert.ok(res.cost < costOfOrder(ctx, [...Array(n).keys()]));
});

test('single and two-stop inputs', () => {
  assert.deepEqual(optimizeRoute({ dur: [[0]] }).order, [0]);
  assert.deepEqual(optimizeRoute({ dur: [[0]], roundTrip: true }).order, [0]);
  assert.deepEqual(optimizeRoute({ dur: [[0, 5], [5, 0]], pins: [0, null] }).order, [0, 1]);
  assert.deepEqual(optimizeRoute({ dur: [[0, 5], [5, 0]], pins: [null, 0] }).order, [1, 0]);
  const sim = simulate({ dur: [[0, 5], [5, 0]], roundTrip: true }, [0, 1]);
  assert.deepEqual(sim.stops.map((s) => s.index), [0, 1, 0]);
  assert.equal(sim.stops.at(-1).isReturn, true);
});

test('per-stop service times: a long stay pushes a timed stop earlier in the order', () => {
  // 0 - 1 - 2 on a line. Stop 2 must be reached by t=40. Stop 1 takes 100s, so it has to come after 2.
  const pts = [[0, 0], [10, 0], [20, 0]];
  const ctx = { dur: euclid(pts), pins: pinFirst(3), targets: [null, null, 40], service: [0, 100, 5] };
  const res = optimizeRoute(ctx);
  assert.deepEqual(res.order, [0, 2, 1]);
  const sim = simulate(ctx, res.order);
  assert.equal(sim.late, 0);
  assert.deepEqual(sim.stops.map((s) => s.stay), [0, 5, 100]);
  assert.equal(sim.finish, 40 + 5 + 10 + 100); // wait until 40 at stop 2, then stay, travel, stay
  // With a single shared number the same stay would apply everywhere.
  assert.deepEqual(simulate({ ...ctx, service: 7 }, [0, 1, 2]).stops.map((s) => s.stay), [7, 7, 7]);
});

test('per-stop service times match brute force, with and without pins', () => {
  for (let seed = 20; seed < 24; seed++) {
    const r = rng(seed);
    const dur = euclid(randomPoints(7, seed));
    const service = dur.map(() => Math.round(r() * 300));
    const targets = dur.map((_, i) => (i > 0 && r() < 0.3 ? Math.round(r() * 2000) : null));
    for (const k of [{ pins: pinFirst(7) }, { pins: pinFirstAndLast(7) }, { pins: pinFirst(7), roundTrip: true }, {}, { roundTrip: true }]) {
      const ctx = { dur, targets, service, ...k };
      assert.ok(Math.abs(optimizeRoute(ctx).cost - bruteForce(ctx)) < 1e-6, `seed ${seed} ${JSON.stringify(k)}`);
    }
  }
});

test('round trip spends no time back at the start', () => {
  const ctx = { dur: [[0, 10], [10, 0]], pins: [0, null], roundTrip: true, service: [50, 30] };
  const sim = simulate(ctx, [0, 1]);
  assert.equal(sim.finish, 50 + 10 + 30 + 10);
  assert.equal(sim.stops.at(-1).stay, 0);
});
