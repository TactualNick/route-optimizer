import { test } from 'node:test';
import assert from 'node:assert/strict';
import { optimizeRoute, costOfOrder, simulate } from '../js/solver.js';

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

function bruteForce(ctx) {
  const n = ctx.dur.length;
  const end = ctx.end ?? null;
  const mids = [...Array(n).keys()].filter((i) => i !== ctx.start && i !== end);
  let best = Infinity;
  for (const p of permutations(mids)) {
    const order = [ctx.start, ...p, ...(end === null ? [] : [end])];
    best = Math.min(best, costOfOrder(ctx, order));
  }
  return best;
}

test('points on a line are visited in order', () => {
  const pts = [[0, 0], [30, 0], [10, 0], [40, 0], [20, 0]];
  const { order } = optimizeRoute({ dur: euclid(pts), start: 0, end: null });
  assert.deepEqual(order, [0, 2, 4, 1, 3]);
});

test('exact solver matches brute force (open, round trip, fixed end)', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const dur = euclid(randomPoints(7, seed));
    for (const end of [null, 0, 6]) {
      const ctx = { dur, start: 0, end };
      const res = optimizeRoute(ctx);
      assert.equal(res.exact, true);
      assert.ok(Math.abs(res.cost - bruteForce(ctx)) < 1e-6, `seed ${seed} end ${end}`);
      assert.equal(res.order[0], 0);
      if (end !== null) assert.equal(res.order.at(-1), end);
      assert.equal(new Set(res.order).size, end === 0 ? 7 : res.order.length);
    }
  }
});

test('heuristic is close to optimal when forced on small instances', () => {
  for (let seed = 10; seed < 15; seed++) {
    const ctx = { dur: euclid(randomPoints(9, seed)), start: 0, end: 0 };
    const opt = bruteForce(ctx);
    const res = optimizeRoute(ctx, { exactLimit: 0, timeBudgetMs: 200 });
    assert.equal(res.exact, false);
    assert.ok(res.cost <= opt * 1.02, `seed ${seed}: ${res.cost} vs ${opt}`);
  }
});

test('handles asymmetric matrices (one-way streets)', () => {
  const r = rng(99);
  const n = 8;
  const dur = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : 10 + r() * 100)));
  const ctx = { dur, start: 0, end: null };
  assert.ok(Math.abs(optimizeRoute(ctx).cost - bruteForce(ctx)) < 1e-6);
});

test('arrival-time targets override the shortest geometric order', () => {
  // Line 0 - 1 - 2 - 3, but we must be at stop 1 at t=50. Visiting it in line order
  // would mean waiting 40s; doing 2 and 3 first and coming back finishes earlier.
  const pts = [[0, 0], [10, 0], [20, 0], [30, 0]];
  const targets = [null, 50, null, null];
  const ctx = { dur: euclid(pts), start: 0, end: null, targets };
  const res = optimizeRoute(ctx);
  assert.equal(res.order.at(-1), 1);
  const sim = simulate(ctx, res.order);
  assert.equal(sim.late, 0);
  assert.equal(sim.finish, 50);
});

test('early arrival waits until the target time', () => {
  const pts = [[0, 0], [10, 0]];
  const ctx = { dur: euclid(pts), start: 0, end: null, targets: [null, 100], service: 5 };
  const sim = simulate(ctx, [0, 1]);
  assert.equal(sim.stops[1].arrival, 10);
  assert.equal(sim.stops[1].wait, 90);
  assert.equal(sim.finish, 105);
});

test('minimises lateness when targets are impossible', () => {
  const pts = [[0, 0], [100, 0], [-100, 0]];
  const ctx = { dur: euclid(pts), start: 0, end: null, targets: [null, 100, 120] };
  const res = optimizeRoute(ctx);
  // Visiting 1 first: on time, then late at 2 by 180. Visiting 2 first: wait, then late at 1 by 220.
  assert.deepEqual(res.order, [0, 1, 2]);
  assert.equal(simulate(ctx, res.order).late, 180);
});

test('large instance (60 stops) finishes within the time budget and beats input order', () => {
  const ctx = { dur: euclid(randomPoints(61, 7)), start: 0, end: 0 };
  const t0 = Date.now();
  const res = optimizeRoute(ctx, { timeBudgetMs: 800 });
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(res.order.length, 62);
  assert.ok(res.cost < costOfOrder(ctx, [...Array(61).keys(), 0]) * 0.5);
});

test('single and two-stop inputs', () => {
  assert.deepEqual(optimizeRoute({ dur: [[0]], start: 0, end: null }).order, [0]);
  assert.deepEqual(optimizeRoute({ dur: [[0, 5], [5, 0]], start: 0, end: null }).order, [0, 1]);
  assert.deepEqual(optimizeRoute({ dur: [[0, 5], [5, 0]], start: 0, end: 0 }).order, [0, 1, 0]);
});

test('per-stop service times: a long stay pushes a timed stop earlier in the order', () => {
  // 0 - 1 - 2 on a line. Stop 2 must be reached by t=40. Stop 1 takes 100s, so it has to come after 2.
  const pts = [[0, 0], [10, 0], [20, 0]];
  const ctx = { dur: euclid(pts), start: 0, end: null, targets: [null, null, 40], service: [999, 100, 5] };
  const res = optimizeRoute(ctx);
  assert.deepEqual(res.order, [0, 2, 1]);
  const sim = simulate(ctx, res.order);
  assert.equal(sim.late, 0);
  assert.equal(sim.stops[0].depart, 0, 'no time is spent at the start');
  assert.deepEqual(sim.stops.map((s) => s.stay), [0, 5, 100]);
  assert.equal(sim.finish, 40 + 5 + 10 + 100); // wait until 40 at stop 2, then stay, travel, stay
  // With a single shared number the same stay would apply everywhere.
  assert.deepEqual(simulate({ ...ctx, service: 7 }, [0, 1, 2]).stops.map((s) => s.stay), [0, 7, 7]);
});

test('per-stop service times match brute force, including the fixed end', () => {
  for (let seed = 20; seed < 24; seed++) {
    const r = rng(seed);
    const dur = euclid(randomPoints(7, seed));
    const service = dur.map(() => Math.round(r() * 300));
    const targets = dur.map((_, i) => (i > 0 && r() < 0.3 ? Math.round(r() * 2000) : null));
    for (const end of [null, 0, 6]) {
      const ctx = { dur, start: 0, end, targets, service };
      assert.ok(Math.abs(optimizeRoute(ctx).cost - bruteForce(ctx)) < 1e-6, `seed ${seed} end ${end}`);
    }
  }
});

test('round trip spends no time back at the start', () => {
  const ctx = { dur: [[0, 10], [10, 0]], start: 0, end: 0, service: [50, 30] };
  const sim = simulate(ctx, [0, 1, 0]);
  assert.equal(sim.finish, 10 + 30 + 10);
});
