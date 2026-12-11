// Route optimizer: a travelling-salesman solver with optional arrival-time targets
// and pinned positions.
//
// The problem is described by a context object:
//   dur        n×n matrix of travel times in seconds (may be asymmetric; Infinity = unreachable)
//   pins       optional array of length n: the 0-based position stop i must take in the
//              route, or null to let the solver place it. Positions must be distinct.
//              Position 0 is where the route starts; position n-1 is the last stop.
//   roundTrip  when true, the route returns to its first stop after the last one.
//   targets    array of length n: seconds after the route starts by which we must arrive
//              at that stop, or null. Arriving early means waiting until the target time.
//   service    seconds spent at each stop: a number for every stop, or an array with one
//              value per stop (null = 0). It applies at every stop, the first included;
//              nothing is spent on coming back at the end of a round trip.
//
// Time 0 is the moment the route starts at its first stop. An order is a permutation
// of 0..n-1; for a round trip the return leg to order[0] is implied.
//
// The objective is lexicographic in practice: first minimise total lateness,
// then minimise the time at which the route finishes, then travel time.

export const LATE_WEIGHT = 1000;
const TRAVEL_TIEBREAK = 1e-3;
const EXACT_LIMIT = 15; // exact search up to this many free (unpinned) stops

function normalise(ctx) {
  const n = ctx.dur.length;
  const pins = ctx.pins ?? new Array(n).fill(null);
  const slots = new Array(n).fill(-1); // slots[p] = stop pinned at position p, or -1
  const free = [];
  for (let i = 0; i < n; i++) {
    const p = pins[i];
    if (p == null) {
      free.push(i);
      continue;
    }
    if (!Number.isInteger(p) || p < 0 || p >= n || slots[p] !== -1) throw new Error('Invalid pinned positions');
    slots[p] = i;
  }
  const targets = ctx.targets ?? new Array(n).fill(null);
  const s = ctx.service ?? 0;
  const service = Array.isArray(s) ? s.map((v) => v ?? 0) : new Array(n).fill(s);
  return { dur: ctx.dur, n, slots, free, roundTrip: !!ctx.roundTrip, targets, service };
}

/** Full order from an ordering of the free stops (pinned stops fill their own slots). */
function merge(c, freeSeq) {
  let f = 0;
  return c.slots.map((b) => (b >= 0 ? b : freeSeq[f++]));
}

/** Returns a fast cost function over an ordering of the free stops. */
function makeCost(c) {
  const { dur, n, slots, targets, service, roundTrip } = c;
  return function cost(free) {
    let t = 0;
    let travel = 0;
    let late = 0;
    let prev = -1;
    let first = -1;
    let f = 0;
    for (let p = 0; p < n; p++) {
      const b = slots[p] >= 0 ? slots[p] : free[f++];
      if (prev >= 0) {
        const d = dur[prev][b];
        t += d;
        travel += d;
      } else {
        first = b;
      }
      const tg = targets[b];
      if (tg != null) {
        if (t < tg) t = tg;
        else late += t - tg;
      }
      t += service[b];
      prev = b;
    }
    if (roundTrip && n > 1) {
      const d = dur[prev][first];
      t += d;
      travel += d;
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
//
// Dynamic programming over subsets (Held–Karp), extended for arrival-time targets and pins.
// A state is (set of free stops placed, last stop). Without targets each state needs one
// label; with targets a state keeps every label not dominated on (time, lateness, travel),
// which is exact because later lateness and finish time can only grow with a later time.
// Labels that already cost more than the best known route are dropped.
// Returns the best ordering of the free stops, or null if the deadline passed first.

function exact(c, cost, seedSeq, deadline) {
  const { dur, n, slots, free, targets, service, roundTrip } = c;
  const m = free.length;
  const freeSlots = [];
  for (let p = 0; p < n; p++) if (slots[p] < 0) freeSlots.push(p);
  const score = (L) => L.late * LATE_WEIGHT + L.t + L.travel * TRAVEL_TIEBREAK;

  let best = seedSeq ? cost(seedSeq) : Infinity;
  let bestLabel = null;

  const step = (L, b, pick) => {
    const d = L.stop >= 0 ? dur[L.stop][b] : 0;
    let t = L.t + d;
    let late = L.late;
    const tg = targets[b];
    if (tg != null) {
      if (t < tg) t = tg;
      else late += t - tg;
    }
    return { t: t + service[b], late, travel: L.travel + d, stop: b, first: L.first < 0 ? b : L.first, prev: L, pick };
  };
  const walkPinned = (L, from, to) => {
    for (let p = from; p < to; p++) L = step(L, slots[p], -1);
    return L;
  };
  const insert = (list, N) => {
    for (const L of list) if (L.t <= N.t + 1e-9 && L.late <= N.late + 1e-9 && L.travel <= N.travel + 1e-9) return;
    let k = 0;
    for (const L of list) if (!(N.t <= L.t + 1e-9 && N.late <= L.late + 1e-9 && N.travel <= L.travel + 1e-9)) list[k++] = L;
    list.length = k;
    list.push(N);
  };

  // A round trip that may start anywhere depends on its first stop (the return leg), so
  // that is fixed in turn. With no pins and no targets every rotation costs the same.
  let firsts = [-1];
  if (roundTrip && n > 1 && slots[0] < 0) {
    const symmetric = free.length === n && !free.some((i) => targets[i] != null);
    firsts = symmetric ? [0] : free.map((_, j) => j);
  }

  const origin = walkPinned({ t: 0, late: 0, travel: 0, stop: -1, first: -1, prev: null, pick: -1 }, 0, freeSlots[0]);
  let work = 0;
  for (const forcedFirst of firsts) {
    let layer = new Map([[0, { mask: 0, labels: [origin] }]]);
    for (let k = 0; k < m && layer.size; k++) {
      const next = new Map();
      const pinnedEnd = k + 1 < m ? freeSlots[k + 1] : n;
      for (const { mask, labels } of layer.values()) {
        if ((++work & 1023) === 0 && Date.now() > deadline) return null;
        for (let j = 0; j < m; j++) {
          if (mask & (1 << j)) continue;
          if (k === 0 && forcedFirst >= 0 && j !== forcedFirst) continue;
          for (const L of labels) {
            const N = walkPinned(step(L, free[j], free[j]), freeSlots[k] + 1, pinnedEnd);
            if (k === m - 1) {
              if (roundTrip && n > 1) {
                const d = dur[N.stop][N.first];
                N.t += d;
                N.travel += d;
              }
              const v = score(N);
              if (v < best - 1e-9) {
                best = v;
                bestLabel = N;
              }
              continue;
            }
            if (score(N) >= best) continue;
            const nm = mask | (1 << j);
            const key = nm * (n + 1) + N.stop;
            const entry = next.get(key);
            if (entry) insert(entry.labels, N);
            else next.set(key, { mask: nm, labels: [N] });
          }
        }
      }
      layer = next;
    }
  }

  if (!bestLabel) return seedSeq ? seedSeq.slice() : null;
  const seq = [];
  for (let L = bestLabel; L; L = L.prev) if (L.pick >= 0) seq.push(L.pick);
  return seq.reverse();
}

// ---------- heuristic search ----------

/** Greedy construction: fill free positions in turn with the nearest unused free stop. */
function nearestNeighbour(c, pool) {
  const { dur, n, slots } = c;
  const left = new Set(pool);
  const seq = [];
  let prev = -1;
  for (let p = 0; p < n; p++) {
    let b = slots[p];
    if (b < 0) {
      if (prev < 0) {
        b = left.values().next().value; // free start: take the first in list order
      } else {
        let bestD = Infinity;
        for (const x of left) {
          if (dur[prev][x] < bestD || b < 0) {
            bestD = dur[prev][x];
            b = x;
          }
        }
      }
      left.delete(b);
      seq.push(b);
    }
    prev = b;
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
  const { free, targets } = c;

  const starts = [nearestNeighbour(c, free), free.slice()];
  if (free.some((i) => targets[i] != null)) {
    // timed stops first in target order, untimed ones slotted by local search
    const timed = free.filter((i) => targets[i] != null).sort((a, b) => targets[a] - targets[b]);
    starts.push(timed.concat(free.filter((i) => targets[i] == null)));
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
 * @returns {{order:number[], exact:boolean, cost:number}} order is a permutation of 0..n-1
 *   (for a round trip the return to order[0] is implied).
 */
export function optimizeRoute(ctx, { timeBudgetMs = 1500, seed = 12345, exactLimit = EXACT_LIMIT } = {}) {
  const c = normalise(ctx);
  const cost = makeCost(c);
  let seq;
  let isExact = false;
  if (c.free.length <= 1) {
    seq = c.free.slice();
    isExact = true;
  } else if (c.free.length <= exactLimit) {
    // a quick heuristic solution gives the exact search a good bound to prune against
    seq = heuristic(c, cost, { timeBudgetMs: 50, seed });
    const best = exact(c, cost, seq, Date.now() + timeBudgetMs);
    if (best) {
      seq = best;
      isExact = true;
    } else {
      // out of time (many timed stops can make the exact search slow): search heuristically instead
      const h = heuristic(c, cost, { timeBudgetMs: timeBudgetMs / 2, seed });
      if (cost(h) < cost(seq)) seq = h;
    }
  } else {
    seq = heuristic(c, cost, { timeBudgetMs, seed });
  }
  return { order: merge(c, seq), exact: isExact, cost: cost(seq) };
}

/** True when order is a permutation of 0..n-1 that keeps every pinned stop in its position. */
export function respectsPins(ctx, order) {
  const c = normalise(ctx);
  if (!Array.isArray(order) || order.length !== c.n) return false;
  if (!order.every((i) => Number.isInteger(i) && i >= 0 && i < c.n) || new Set(order).size !== c.n) return false;
  return c.slots.every((b, p) => b < 0 || order[p] === b);
}

/** Cost of an explicit order, e.g. the order the user typed. */
export function costOfOrder(ctx, order) {
  if (!respectsPins(ctx, order)) throw new Error('Order does not keep the pinned stops in place');
  const c = normalise(ctx);
  return makeCost(c)(order.filter((_, p) => c.slots[p] < 0));
}

/**
 * Walk an order and produce a timetable.
 * Times are seconds after the route starts; dist is an optional distance matrix in metres.
 * For a round trip the last entry is the return to the first stop (isReturn: true).
 */
export function simulate(ctx, order, dist = null) {
  const c = normalise(ctx);
  const { dur, targets, service } = c;
  const visits = c.roundTrip && order.length > 1 ? [...order, order[0]] : order;
  const stops = [];
  let t = 0;
  let travel = 0;
  let distance = 0;
  let late = 0;
  let wait = 0;
  visits.forEach((b, k) => {
    const isReturn = k === order.length;
    const d = k > 0 ? dur[visits[k - 1]][b] : 0;
    const dd = k > 0 && dist ? dist[visits[k - 1]][b] : 0;
    t += d;
    travel += d;
    distance += dd;
    const arrival = t;
    const tg = isReturn ? null : targets[b];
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
    const stay = isReturn ? 0 : service[b];
    t += stay;
    stops.push({ index: b, arrival, depart: t, wait: w, stay, late: l, target: tg, legDuration: d, legDistance: dd, isReturn });
  });
  const last = stops[stops.length - 1];
  return { stops, travel, distance, late, wait, finish: last ? last.depart : 0, lateStops: stops.filter((s) => s.late > 0).length };
}
