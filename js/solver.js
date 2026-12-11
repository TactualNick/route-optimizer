// Route optimizer: a travelling-salesman solver with optional arrival-time targets.
//
// The problem is described by a context object:
//   dur      n×n matrix of travel times in seconds (may be asymmetric; Infinity = unreachable)
//   start    index of the fixed starting point
//   end      index of the fixed final point, or null for an open route.
//            Use end === start for a round trip.
//   targets  array of length n: seconds after departure by which we must arrive at
//            that stop, or null. Arriving early means waiting until the target time.
//   service  seconds spent at each stop: a number for every stop, or an array with one
//            value per stop (null = 0). Nothing is spent at the start.
//
// The objective is lexicographic in practice: first minimise total lateness,
// then minimise the time at which the route finishes, then travel time.

export const LATE_WEIGHT = 1000;
const TRAVEL_TIEBREAK = 1e-3;
const EXACT_LIMIT = 9; // exhaustive branch-and-bound up to this many free stops

function normalise(ctx) {
  const n = ctx.dur.length;
  const start = ctx.start ?? 0;
  const end = ctx.end ?? null;
  const targets = ctx.targets ?? new Array(n).fill(null);
  const s = ctx.service ?? 0;
  const service = Array.isArray(s) ? s.map((v) => v ?? 0) : new Array(n).fill(s);
  service[start] = 0; // departure time is when we leave the start (also covers round trips)
  const mids = [];
  for (let i = 0; i < n; i++) if (i !== start && i !== end) mids.push(i);
  return { dur: ctx.dur, start, end, targets, service, mids, n };
}

/** Returns a fast cost function over the sequence of free (middle) stops. */
function makeCost(c) {
  const { dur, start, end, targets, service } = c;
  const endTarget = end === null || end === start ? null : targets[end];
  return function cost(mid) {
    let t = 0;
    let travel = 0;
    let late = 0;
    let prev = start;
    for (let k = 0; k < mid.length; k++) {
      const b = mid[k];
      const d = dur[prev][b];
      t += d;
      travel += d;
      const tg = targets[b];
      if (tg != null) {
        if (t < tg) t = tg;
        else late += t - tg;
      }
      t += service[b];
      prev = b;
    }
    if (end !== null) {
      const d = dur[prev][end];
      t += d;
      travel += d;
      if (endTarget != null) {
        if (t < endTarget) t = endTarget;
        else late += t - endTarget;
      }
      t += service[end];
    }
    return late * LATE_WEIGHT + t + travel * TRAVEL_TIEBREAK;
  };
}

/** Deterministic PRNG (mulberry32) so results are reproducible. */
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

// ---------- exact search ----------

function exact(c, cost, seedSeq) {
  const { dur, start, end, targets, service, mids } = c;
  const m = mids.length;
  const endTarget = end === null || end === start ? null : targets[end];
  let best = seedSeq ? cost(seedSeq) : Infinity;
  let bestSeq = seedSeq ? seedSeq.slice() : null;
  const used = new Array(m).fill(false);
  const seq = new Array(m);

  function dfs(depth, prev, t, travel, late) {
    if (late * LATE_WEIGHT + t + travel * TRAVEL_TIEBREAK >= best) return;
    if (depth === m) {
      if (end !== null) {
        const d = dur[prev][end];
        t += d;
        travel += d;
        if (endTarget != null) {
          if (t < endTarget) t = endTarget;
          else late += t - endTarget;
        }
        t += service[end];
      }
      const total = late * LATE_WEIGHT + t + travel * TRAVEL_TIEBREAK;
      if (total < best) {
        best = total;
        bestSeq = seq.slice();
      }
      return;
    }
    for (let k = 0; k < m; k++) {
      if (used[k]) continue;
      const b = mids[k];
      const d = dur[prev][b];
      let nt = t + d;
      let nl = late;
      const tg = targets[b];
      if (tg != null) {
        if (nt < tg) nt = tg;
        else nl += nt - tg;
      }
      used[k] = true;
      seq[depth] = b;
      dfs(depth + 1, b, nt + service[b], travel + d, nl);
      used[k] = false;
    }
  }

  dfs(0, start, 0, 0, 0);
  return bestSeq;
}

// ---------- heuristic search ----------

function nearestNeighbour(c, order) {
  const { dur, start } = c;
  const left = new Set(order);
  const seq = [];
  let prev = start;
  while (left.size) {
    let bestB = null;
    let bestD = Infinity;
    for (const b of left) {
      if (dur[prev][b] < bestD || bestB === null) {
        bestD = dur[prev][b];
        bestB = b;
      }
    }
    seq.push(bestB);
    left.delete(bestB);
    prev = bestB;
  }
  return seq;
}

function reverse(a, i, j) {
  while (i < j) {
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
    i++;
    j--;
  }
}

/** First-improvement local search using 2-opt, or-opt (segments of 1–3) and swaps. */
function localSearch(seq, cost, deadline) {
  const m = seq.length;
  let best = cost(seq);
  let improved = true;
  while (improved) {
    improved = false;
    if (Date.now() > deadline) break;

    // 2-opt: reverse seq[i..j]
    for (let i = 0; i < m - 1; i++) {
      for (let j = i + 1; j < m; j++) {
        reverse(seq, i, j);
        const c = cost(seq);
        if (c < best - 1e-9) {
          best = c;
          improved = true;
        } else {
          reverse(seq, i, j);
        }
      }
    }

    // or-opt: move a segment of length L to another position (optionally reversed)
    for (let L = 1; L <= 3 && L < m; L++) {
      for (let i = 0; i + L <= m; i++) {
        const seg = seq.slice(i, i + L);
        const rest = seq.slice(0, i).concat(seq.slice(i + L));
        for (let p = 0; p <= rest.length; p++) {
          if (p === i) continue;
          for (const s of L > 1 ? [seg, seg.slice().reverse()] : [seg]) {
            const cand = rest.slice(0, p).concat(s, rest.slice(p));
            const c = cost(cand);
            if (c < best - 1e-9) {
              best = c;
              for (let k = 0; k < m; k++) seq[k] = cand[k];
              improved = true;
              break;
            }
          }
          if (improved) break;
        }
        if (improved) break;
      }
      if (improved) break;
    }
    if (improved) continue;

    // swap two stops
    for (let i = 0; i < m - 1; i++) {
      for (let j = i + 1; j < m; j++) {
        let t = seq[i];
        seq[i] = seq[j];
        seq[j] = t;
        const c = cost(seq);
        if (c < best - 1e-9) {
          best = c;
          improved = true;
        } else {
          t = seq[i];
          seq[i] = seq[j];
          seq[j] = t;
        }
      }
    }
  }
  return best;
}

/** Double-bridge kick: a perturbation that local search cannot easily undo. */
function kick(seq, rand) {
  const m = seq.length;
  if (m < 4) {
    const a = seq.slice();
    const i = Math.floor(rand() * m);
    const j = Math.floor(rand() * m);
    [a[i], a[j]] = [a[j], a[i]];
    return a;
  }
  const cuts = [1 + Math.floor(rand() * (m - 1)), 1 + Math.floor(rand() * (m - 1)), 1 + Math.floor(rand() * (m - 1))].sort((x, y) => x - y);
  const [p, q, r] = cuts;
  return seq.slice(0, p).concat(seq.slice(q, r), seq.slice(p, q), seq.slice(r));
}

function heuristic(c, cost, { timeBudgetMs, seed }) {
  const deadline = Date.now() + timeBudgetMs;
  const rand = rng(seed);
  const { mids, targets } = c;

  const starts = [nearestNeighbour(c, mids), mids.slice()];
  if (mids.some((i) => targets[i] != null)) {
    // timed stops first in target order, untimed ones slotted by local search
    const timed = mids.filter((i) => targets[i] != null).sort((a, b) => targets[a] - targets[b]);
    const untimed = nearestNeighbour(c, mids.filter((i) => targets[i] == null));
    starts.push(timed.concat(untimed));
  }

  let bestSeq = null;
  let best = Infinity;
  for (const s of starts) {
    const v = localSearch(s, cost, deadline);
    if (v < best) {
      best = v;
      bestSeq = s.slice();
    }
  }

  // Iterated local search until the time budget runs out
  let iterations = 0;
  const maxIterations = 2000;
  while (Date.now() < deadline && iterations < maxIterations) {
    iterations++;
    const cand = kick(bestSeq, rand);
    const v = localSearch(cand, cost, deadline);
    if (v < best - 1e-9) {
      best = v;
      bestSeq = cand;
    }
  }
  return bestSeq;
}

// ---------- public API ----------

/**
 * Find the best visiting order.
 * @returns {{order:number[], exact:boolean, cost:number}} order includes start and end.
 */
export function optimizeRoute(ctx, { timeBudgetMs = 1500, seed = 12345, exactLimit = EXACT_LIMIT } = {}) {
  const c = normalise(ctx);
  const cost = makeCost(c);
  let seq;
  let isExact = false;
  if (c.mids.length <= 1) {
    seq = c.mids.slice();
    isExact = true;
  } else {
    // a quick heuristic solution seeds the exact search's upper bound
    seq = heuristic(c, cost, { timeBudgetMs: c.mids.length <= exactLimit ? 50 : timeBudgetMs, seed });
    if (c.mids.length <= exactLimit) {
      seq = exact(c, cost, seq);
      isExact = true;
    }
  }
  return { order: toOrder(c, seq), exact: isExact, cost: cost(seq) };
}

function toOrder(c, seq) {
  const order = [c.start, ...seq];
  if (c.end !== null) order.push(c.end);
  return order;
}

/** Cost of an explicit order (start … end), e.g. the order the user typed. */
export function costOfOrder(ctx, order) {
  const c = normalise(ctx);
  const mid = order.slice(1, c.end === null ? order.length : order.length - 1);
  return makeCost(c)(mid);
}

/**
 * Walk an order and produce a timetable.
 * Times are seconds after departure; dist is an optional distance matrix in metres.
 */
export function simulate(ctx, order, dist = null) {
  const c = normalise(ctx);
  const { dur, targets, service, start } = c;
  const stops = [];
  let t = 0;
  let travel = 0;
  let distance = 0;
  let late = 0;
  let wait = 0;
  stops.push({ index: order[0], arrival: 0, depart: 0, wait: 0, stay: 0, late: 0, target: null, legDuration: 0, legDistance: 0 });
  for (let k = 1; k < order.length; k++) {
    const a = order[k - 1];
    const b = order[k];
    const isLast = k === order.length - 1;
    const d = dur[a][b];
    const dd = dist ? dist[a][b] : 0;
    t += d;
    travel += d;
    distance += dd;
    const arrival = t;
    const tg = isLast && b === start ? null : targets[b];
    let w = 0;
    let l = 0;
    if (tg != null) {
      if (t < tg) {
        w = tg - t;
        t = tg;
      } else {
        l = t - tg;
      }
    }
    wait += w;
    late += l;
    t += service[b];
    stops.push({ index: b, arrival, depart: t, wait: w, stay: service[b], late: l, target: tg, legDuration: d, legDistance: dd });
  }
  const last = stops[stops.length - 1];
  return { stops, travel, distance, late, wait, finish: last.depart, lateStops: stops.filter((s) => s.late > 0).length };
}
