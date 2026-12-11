import { optimizeRoute, simulate } from './solver.js';
import { geocode, reverseGeocode, fetchMatrix, fetchRoute, MAX_STOPS } from './services.js';
import { buildPayload, encodeShare, decodeShare, isValidOrder } from './share.js';

// ---------- state ----------

const STORE_KEY = 'route-optimizer.state.v1';
let nextId = 1;
const newStop = (text = '', geo = null) => ({ id: nextId++, text, time: '', dwell: '', geo, error: null });

const END_MODES = ['anywhere', 'start', 'address'];
const restoreStop = (x) => ({ ...newStop(x?.text || '', x?.geo || null), time: x?.time || '', dwell: x?.dwell ?? '' });
const storeStop = ({ text, time, dwell, geo }) => ({ text, time, dwell, geo });

function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && Array.isArray(s.stops) && s.stops.length) {
      s.stops = s.stops.map(restoreStop);
      if (!END_MODES.includes(s.endMode)) {
        // older saves: "return to start" / "finish at last stop" checkboxes
        if (s.roundTrip) s.endMode = 'start';
        else if (s.fixedEnd && s.stops.length > 1) {
          s.endMode = 'address';
          s.endStop = s.stops.pop();
        } else s.endMode = 'anywhere';
      }
      s.endStop = s.endStop?.id ? s.endStop : restoreStop(s.endStop);
      delete s.roundTrip;
      delete s.fixedEnd;
      return s;
    }
  } catch {
    /* ignore corrupt state */
  }
  return null;
}

const state = loadState() || {
  mode: 'driving',
  endMode: 'anywhere', // 'anywhere' | 'start' (round trip) | 'address' (endStop)
  endStop: newStop(),
  serviceMin: 0,
  stops: [newStop(), newStop(), newStop()],
};

function save() {
  const { mode, endMode, endStop, serviceMin, stops } = state;
  const data = { mode, endMode, endStop: storeStop(endStop), serviceMin, stops: stops.map(storeStop) };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(data));
  } catch {
    /* best effort */
  }
}

// ---------- DOM helpers ----------

const $ = (sel) => document.querySelector(sel);
const stopsEl = $('#stops');
const endRowEl = $('#endRow');
const template = $('#stopTemplate');
const statusEl = $('#status');
const optimizeBtn = $('#optimize');
let lastResult = null;

function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', isError);
}

const imperial = /^en-(US|LR)|^my\b/i.test(navigator.language || '');
function fmtDistance(m) {
  if (imperial) {
    const mi = m / 1609.344;
    return mi < 0.1 ? `${Math.round(m * 3.281)} ft` : `${mi.toFixed(1)} mi`;
  }
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}
function fmtDuration(sec) {
  const min = Math.round(sec / 60);
  if (min < 1) return '<1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
const fmtClock = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- stop list ----------

function roleOf(stop) {
  if (stop === state.endStop) return 'end';
  return stop === state.stops[0] ? 'start' : 'mid';
}

const hasEndAddress = () => state.endMode === 'address';

/** Input rows are unordered, so they get letters (A, B, …); numbers are reserved for the optimized order. */
function letter(i) {
  let s = '';
  for (let n = i; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function renderStops() {
  stopsEl.replaceChildren(...state.stops.map((stop, i) => stopRow(stop, i)));
  endRowEl.replaceChildren(stopRow(state.endStop, 0));
  endRowEl.hidden = !hasEndAddress();
}

function stopRow(stop, i) {
  const li = template.content.firstElementChild.cloneNode(true);
  const role = roleOf(stop);
  li.dataset.id = stop.id;
  li.classList.toggle('is-start', role === 'start');
  li.classList.toggle('is-end', role === 'end');
  li.querySelector('.badge').textContent = role === 'start' ? 'S' : role === 'end' ? 'E' : letter(i);
  const addr = li.querySelector('.addr');
  addr.value = stop.text;
  addr.placeholder = role === 'start' ? 'Starting address' : role === 'end' ? 'Final destination' : 'Address, place, or lat, lng';
  addr.setAttribute('aria-label', role === 'start' ? 'Starting address' : role === 'end' ? 'Final destination' : `Stop ${letter(i)} address`);
  li.querySelector('.time-caption').textContent = role === 'start' ? 'Leave at' : 'Be there at';
  const time = li.querySelector('.time');
  time.value = stop.time;
  time.title = role === 'start' ? 'Departure time (defaults to now)' : 'Optional: be at this stop at this time (you will wait if early)';
  li.querySelector('.dwell-label').hidden = role === 'start';
  const dwell = li.querySelector('.dwell');
  dwell.value = stop.dwell;
  dwell.placeholder = String(state.serviceMin);
  dwell.setAttribute('aria-label', role === 'end' ? 'Minutes at final destination' : `Minutes at stop ${letter(i)}`);
  li.querySelector('.remove').tabIndex = role === 'end' ? -1 : 0;
  updateRow(stop, li);
  return li;
}

function rowFor(stop) {
  return document.querySelector(`li.stop[data-id="${stop.id}"]`);
}

function updateRow(stop, li = rowFor(stop)) {
  if (!li) return;
  const resolved = li.querySelector('.resolved');
  li.classList.toggle('error', !!stop.error);
  resolved.textContent = stop.error ? stop.error : stop.geo ? `📍 ${stop.geo.label}` : '';
  resolved.title = resolved.textContent;
}

function stopById(id) {
  return [...state.stops, state.endStop].find((s) => s.id === Number(id));
}

let stale = false;
function markStale() {
  if (!lastResult) return;
  stale = true;
  $('#sharePanel').hidden = true;
  setStatus('Stops or settings changed. Press “Find best route” to update.');
}

function addStop(text = '', geo = null, focus = true) {
  const stop = newStop(text, geo);
  // reuse a trailing empty row instead of adding another one
  const last = state.stops[state.stops.length - 1];
  if (text && last && !last.text.trim()) state.stops[state.stops.length - 1] = { ...stop, time: last.time };
  else state.stops.push(stop);
  save();
  renderStops();
  drawPendingMarkers();
  const added = state.stops[state.stops.length - 1];
  if (focus) rowFor(added)?.querySelector('.addr').focus();
  markStale();
}

function onRowInput(e) {
  const li = e.target.closest('li');
  const stop = li && stopById(li.dataset.id);
  if (!stop) return;
  if (e.target.classList.contains('addr')) {
    stop.text = e.target.value;
    stop.geo = null;
    stop.error = null;
    updateRow(stop, li);
  } else if (e.target.classList.contains('time')) {
    stop.time = e.target.value;
  } else if (e.target.classList.contains('dwell')) {
    stop.dwell = e.target.value;
  }
  save();
  markStale();
}
stopsEl.addEventListener('input', onRowInput);
endRowEl.addEventListener('input', onRowInput);

stopsEl.addEventListener('click', (e) => {
  if (!e.target.classList.contains('remove')) return;
  const id = Number(e.target.closest('li').dataset.id);
  state.stops = state.stops.filter((s) => s.id !== id);
  if (!state.stops.length) state.stops.push(newStop());
  save();
  renderStops();
  drawPendingMarkers();
  markStale();
});

stopsEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.classList.contains('addr')) return;
  e.preventDefault();
  const li = e.target.closest('li');
  const next = li.nextElementSibling?.querySelector('.addr');
  if (next) next.focus();
  else addStop();
});

$('#addStop').addEventListener('click', () => addStop());

$('#bulkToggle').addEventListener('click', () => {
  const bulk = $('#bulk');
  bulk.hidden = !bulk.hidden;
  if (!bulk.hidden) $('#bulkText').focus();
});

$('#bulkAdd').addEventListener('click', () => {
  const lines = $('#bulkText').value.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return;
  state.stops = state.stops.filter((s) => s.text.trim());
  for (const l of lines) state.stops.push(newStop(l));
  $('#bulkText').value = '';
  $('#bulk').hidden = true;
  save();
  renderStops();
  markStale();
});

endRowEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.classList.contains('addr')) e.target.blur();
});

$('#clearAll').addEventListener('click', () => {
  if ([...state.stops, state.endStop].some((s) => s.text.trim()) && !confirm('Remove all stops?')) return;
  state.stops = [newStop(), newStop(), newStop()];
  state.endStop = newStop();
  lastResult = null;
  $('#results').hidden = true;
  save();
  renderStops();
  clearMap();
  setStatus('');
});

// ---------- settings ----------

const modeButtons = document.querySelectorAll('#travelMode button');
const endButtons = document.querySelectorAll('#endMode button');
function renderSettings() {
  modeButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === state.mode)));
  endButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.end === state.endMode)));
  $('#serviceMin').value = state.serviceMin;
}
modeButtons.forEach((b) =>
  b.addEventListener('click', () => {
    state.mode = b.dataset.mode;
    save();
    renderSettings();
    markStale();
  }),
);
endButtons.forEach((b) =>
  b.addEventListener('click', () => {
    if (state.endMode === b.dataset.end) return;
    state.endMode = b.dataset.end;
    save();
    renderSettings();
    renderStops();
    drawPendingMarkers();
    if (hasEndAddress() && !state.endStop.text.trim()) rowFor(state.endStop)?.querySelector('.addr').focus();
    markStale();
  }),
);
$('#serviceMin').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.serviceMin = Number.isFinite(v) && v >= 0 ? v : 0;
  document.querySelectorAll('li.stop .dwell').forEach((el) => (el.placeholder = String(state.serviceMin)));
  save();
  markStale();
});

// ---------- map ----------

let map = null;
let markerLayer = null;
let routeLayer = null;

function initMap() {
  if (typeof L === 'undefined') {
    setStatus('The map library failed to load. Check your connection; route planning still works.', true);
    return;
  }
  map = L.map('map', { zoomControl: true }).setView([30, 0], 2);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  markerLayer = L.layerGroup().addTo(map);
  routeLayer = L.layerGroup().addTo(map);

  map.on('click', async (e) => {
    const { lat, lng } = e.latlng;
    setStatus('Looking up that spot…');
    const label = await reverseGeocode(lat, lng);
    addStop(label, { lat, lon: lng, label }, false);
    setStatus('Stop added from the map.');
  });
}

function numberedIcon(text, cls) {
  return L.divIcon({
    className: '',
    html: `<div class="num-marker ${cls}">${escapeHtml(text)}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    popupAnchor: [0, -14],
  });
}

function clearMap() {
  markerLayer?.clearLayers();
  routeLayer?.clearLayers();
}

function fit(latlngs) {
  if (!map || !latlngs.length) return;
  if (latlngs.length === 1) map.setView(latlngs[0], 15);
  else map.fitBounds(L.latLngBounds(latlngs), { padding: [40, 40] });
}

/** Unordered markers for stops that have been located but not yet optimized. */
function drawPendingMarkers() {
  if (!map) return;
  clearMap();
  const pts = [];
  const all = hasEndAddress() ? [...state.stops, state.endStop] : state.stops;
  all.forEach((s, i) => {
    if (!s.geo) return;
    const role = roleOf(s);
    const label = role === 'start' ? 'S' : role === 'end' ? 'E' : letter(i);
    const cls = role === 'mid' ? 'pending' : role;
    L.marker([s.geo.lat, s.geo.lon], { icon: numberedIcon(label, cls) })
      .bindPopup(`<strong>${escapeHtml(s.text)}</strong><br><small>${escapeHtml(s.geo.label)}</small>`)
      .addTo(markerLayer);
    pts.push([s.geo.lat, s.geo.lon]);
  });
  fit(pts);
}

function drawRoute(res) {
  if (!map) return;
  clearMap();
  const walking = res.mode === 'walking';
  L.polyline(res.route.latlngs, {
    color: walking ? '#16a34a' : '#2563eb',
    weight: 5,
    opacity: 0.85,
    dashArray: walking ? '2 9' : null,
    lineCap: 'round',
  }).addTo(routeLayer);

  const seen = new Set();
  res.sim.stops.forEach((st, k) => {
    if (seen.has(st.index)) return; // round trip: don't redraw the start
    seen.add(st.index);
    const stop = res.stops[st.index];
    const { label, cls } = seqLabel(res, k);
    const when = k === 0 ? `Leave ${fmtClock(res.clock(0))}` : `Arrive ${fmtClock(res.clock(st.arrival))}`;
    L.marker([stop.geo.lat, stop.geo.lon], { icon: numberedIcon(label, cls), zIndexOffset: 1000 - k })
      .bindPopup(`<strong>${escapeHtml(label)}. ${escapeHtml(stop.text)}</strong><br>${when}<br><small>${escapeHtml(stop.geo.label)}</small>`)
      .addTo(markerLayer);
  });
  fit(res.route.latlngs.length ? res.route.latlngs : res.stops.map((s) => [s.geo.lat, s.geo.lon]));
}

function seqLabel(res, k) {
  const last = res.sim.stops.length - 1;
  if (k === 0 || (k === last && res.end === 0)) return { label: 'S', cls: 'start' };
  if (k === last && res.end !== null) return { label: 'E', cls: 'end' };
  return { label: String(k), cls: '' };
}

// ---------- optimize ----------

function departureFor(startStop) {
  const now = new Date();
  if (!startStop.time) return now;
  const [h, m] = startStop.time.split(':').map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  return d;
}

function targetSeconds(stop, depart) {
  if (!stop.time) return null;
  const [h, m] = stop.time.split(':').map(Number);
  const d = new Date(depart);
  d.setHours(h, m, 0, 0);
  return (d - depart) / 1000;
}

/** Minutes to spend at a stop: its own value, or the default when blank or invalid. */
function minutesAt(stop) {
  const raw = String(stop.dwell ?? '').trim();
  const v = Number(raw);
  return raw !== '' && Number.isFinite(v) && v >= 0 ? v : state.serviceMin;
}

const nextFrame = () => new Promise((r) => setTimeout(r, 0));

/**
 * Plan the route. With `sharedOrder` (from a share link) the given visiting order is
 * used as-is instead of optimizing; travel times are still fetched fresh.
 */
async function run({ sharedOrder = null } = {}) {
  if (hasEndAddress() && !state.endStop.text.trim()) {
    setStatus('Enter the final destination, or set Finish to “Anywhere”.', true);
    rowFor(state.endStop)?.querySelector('.addr').focus();
    return;
  }
  // The final destination, when there is one, is always the last point.
  const stops = state.stops.filter((s) => s.text.trim());
  if (hasEndAddress()) stops.push(state.endStop);
  if (stops.length < 2) {
    setStatus(hasEndAddress() ? 'Add a starting address.' : 'Add at least two addresses.', true);
    return;
  }
  if (stops.length > MAX_STOPS) {
    setStatus(`Up to ${MAX_STOPS} stops are supported (you have ${stops.length}).`, true);
    return;
  }

  optimizeBtn.disabled = true;
  optimizeBtn.textContent = 'Working…';
  try {
    // 1. Geocode anything not yet located (Nominatim allows one lookup per second).
    const todo = stops.filter((s) => !s.geo);
    let failed = 0;
    for (const [k, s] of todo.entries()) {
      setStatus(`Looking up addresses… ${k + 1} of ${todo.length}`);
      try {
        s.geo = await geocode(s.text);
        s.error = null;
      } catch (err) {
        s.error = err.message === 'Address not found' ? 'Address not found. Try adding a city or ZIP code.' : err.message;
        failed++;
      }
      updateRow(s);
    }
    save();
    drawPendingMarkers();
    if (failed) throw new Error(`${failed} address${failed > 1 ? 'es' : ''} couldn't be found. Fix the highlighted stops and try again.`);

    // 2. Travel-time matrix.
    setStatus(`Getting ${state.mode} times between ${stops.length} stops…`);
    const n = stops.length;
    const { durations, distances } = await fetchMatrix(stops.map((s) => s.geo), state.mode);
    const unreachable = stops.filter((s, i) => i > 0 && (!Number.isFinite(durations[0][i]) || !Number.isFinite(durations[i][0])));
    if (unreachable.length) {
      throw new Error(`No ${state.mode} route to: ${unreachable.map((s) => s.text).join('; ')}`);
    }

    // 3. Optimize.
    setStatus('Finding the best order…');
    await nextFrame();
    const depart = departureFor(stops[0]);
    const end = state.endMode === 'start' ? 0 : hasEndAddress() ? n - 1 : null;
    const ctx = {
      dur: durations,
      start: 0,
      end,
      targets: stops.map((s, i) => (i === 0 ? null : targetSeconds(s, depart))),
      service: stops.map((s, i) => (i === 0 ? 0 : minutesAt(s) * 60)),
    };
    const useShared = sharedOrder && isValidOrder(sharedOrder, n, state.endMode);
    const result = useShared
      ? { order: sharedOrder, exact: null }
      : optimizeRoute(ctx, { timeBudgetMs: n > 30 ? 2500 : 1500 });
    const sim = simulate(ctx, result.order, distances);
    const entered = [...Array(n).keys()];
    if (end === 0) entered.push(0);
    const baseline = simulate(ctx, entered, distances);

    // 4. Road geometry for the map.
    setStatus('Drawing the route…');
    const route = await fetchRoute(result.order.map((i) => stops[i].geo), state.mode);

    lastResult = {
      mode: state.mode,
      stops,
      end,
      order: result.order,
      exact: result.exact,
      sim,
      baseline,
      route,
      depart,
      clock: (sec) => new Date(depart.getTime() + sec * 1000),
      targetsBeforeDeparture: ctx.targets.some((t) => t != null && t < 0),
      shared: !!useShared,
      // snapshot for share links, taken now so later edits don't leak into the link
      share: buildPayload({
        mode: state.mode,
        endMode: state.endMode,
        defaultMinutes: state.serviceMin,
        departure: `${String(depart.getHours()).padStart(2, '0')}:${String(depart.getMinutes()).padStart(2, '0')}`,
        // blank minutes stay blank (= default); anything else is stored as the value actually used
        stops: stops.map((s) => ({ text: s.text.trim(), time: s.time, dwell: String(s.dwell ?? '').trim() === '' ? '' : String(minutesAt(s)), geo: s.geo })),
        order: result.order,
      }),
    };
    stale = false;
    $('#sharePanel').hidden = true;
    renderResults(lastResult);
    drawRoute(lastResult);
    setStatus('');
    $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    optimizeBtn.disabled = false;
    optimizeBtn.textContent = 'Find best route';
  }
}

optimizeBtn.addEventListener('click', run);

// ---------- results ----------

function tile(k, v) {
  return `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div></div>`;
}

function renderResults(res) {
  const { sim, baseline } = res;
  const totalSpan = sim.finish;
  const parts = [
    tile('Travel time', fmtDuration(sim.travel)),
    tile('Distance', fmtDistance(sim.distance)),
    tile('Leave', fmtClock(res.depart)),
    tile(res.end === 0 ? 'Back at start' : 'Done', `${fmtClock(res.clock(totalSpan))}<small style="font-weight:400;color:var(--muted)"> · ${fmtDuration(totalSpan)}</small>`),
  ];

  // How much better than the order the user typed? (Not meaningful for a route someone shared.)
  const min = (s) => Math.round(s / 60);
  if (res.shared) {
    // nothing to compare against
  } else if (sim.late < baseline.late - 30) {
    parts.push(`<div class="note good">Cuts lateness by ${fmtDuration(baseline.late - sim.late)} compared with the order you entered.</div>`);
  } else if (min(baseline.finish) > min(sim.finish)) {
    parts.push(`<div class="note good">Finishes ${fmtDuration(baseline.finish - sim.finish)} sooner than the order you entered.</div>`);
  } else if (min(baseline.travel) > min(sim.travel)) {
    parts.push(`<div class="note good">${fmtDuration(baseline.travel - sim.travel)} less travel than the order you entered.</div>`);
  } else {
    parts.push(`<div class="note good">The order you entered was already the best one.</div>`);
  }
  if (sim.lateStops) {
    parts.push(`<div class="note bad">Can't make every time: ${sim.lateStops} stop${sim.lateStops > 1 ? 's' : ''} late (${fmtDuration(sim.late)} total). This order keeps lateness as low as possible.</div>`);
  }
  if (res.targetsBeforeDeparture) {
    parts.push(`<div class="note warn">Some times are earlier than your departure (${fmtClock(res.depart)}). Times are for today.</div>`);
  }
  if (sim.wait >= 60) {
    parts.push(`<div class="note warn">Includes ${fmtDuration(sim.wait)} waiting for timed stops.</div>`);
  }
  parts.push(
    `<div class="note" style="color:var(--muted);padding:0 2px">${
      res.shared
        ? 'This route was shared with you. Travel times were refreshed; press “Find best route” to re-optimize.'
        : res.exact
        ? 'Best possible order: every order was checked.'
        : `Near-optimal order: ${res.stops.length} stops are too many to check every order, so a search heuristic was used.`
    }</div>`,
  );
  $('#summary').innerHTML = parts.join('');

  const items = [];
  sim.stops.forEach((st, k) => {
    const stop = res.stops[st.index];
    const { label, cls } = seqLabel(res, k);
    if (k > 0) items.push(`<li class="it-leg">${res.mode === 'walking' ? '🚶' : '🚗'} ${fmtDuration(st.legDuration)} · ${fmtDistance(st.legDistance)}</li>`);
    const sub = [];
    if (k === 0) {
      sub.push(`Leave ${fmtClock(res.depart)}`);
    } else {
      sub.push(`Arrive ${fmtClock(res.clock(st.arrival))}`);
      if (st.target != null) {
        sub.push(
          st.late > 0
            ? `<span class="pill late">${fmtDuration(st.late)} late for ${fmtClock(res.clock(st.target))}</span>`
            : `<span class="pill ok">On time for ${fmtClock(res.clock(st.target))}</span>`,
        );
      }
      if (st.wait >= 60) sub.push(`<span class="pill wait">Wait ${fmtDuration(st.wait)}</span>`);
      if (st.stay >= 60) sub.push(`<span class="pill stay">Stay ${fmtDuration(st.stay)}</span>`);
      const isLast = k === sim.stops.length - 1;
      if (!isLast && (st.wait >= 60 || st.stay >= 60)) sub.push(`Leave ${fmtClock(res.clock(st.depart))}`);
    }
    items.push(
      `<li class="it-stop ${cls === 'start' ? 'is-start' : cls === 'end' ? 'is-end' : ''}">
        <span class="badge">${label}</span>
        <div><div class="it-name" title="${escapeHtml(stop.geo.label)}">${escapeHtml(stop.text)}</div>
        <div class="it-sub">${sub.join(' ')}</div></div>
      </li>`,
    );
  });
  $('#itinerary').innerHTML = items.join('');

  // Google Maps accepts at most 9 waypoints between origin and destination.
  const gm = $('#gmaps');
  const coords = res.order.map((i) => `${res.stops[i].geo.lat.toFixed(6)},${res.stops[i].geo.lon.toFixed(6)}`);
  if (coords.length <= 11) {
    const params = new URLSearchParams({
      api: '1',
      origin: coords[0],
      destination: coords[coords.length - 1],
      travelmode: res.mode,
    });
    if (coords.length > 2) params.set('waypoints', coords.slice(1, -1).join('|'));
    gm.href = `https://www.google.com/maps/dir/?${params}`;
    gm.hidden = false;
  } else {
    gm.hidden = true;
  }

  $('#results').hidden = false;
}

$('#copyRoute').addEventListener('click', async () => {
  const res = lastResult;
  if (!res) return;
  const lines = [`Route (${res.mode}), leaving ${fmtClock(res.depart)}`];
  res.sim.stops.forEach((st, k) => {
    const { label } = seqLabel(res, k);
    const stop = res.stops[st.index];
    let line = `${label}. ${stop.text}`;
    if (k > 0) {
      const extras = [];
      if (st.late > 0) extras.push(`${fmtDuration(st.late)} late`);
      if (st.stay >= 60) extras.push(`stay ${fmtDuration(st.stay)}`);
      line += ` (arrive ${fmtClock(res.clock(st.arrival))}${extras.length ? `, ${extras.join(', ')}` : ''})`;
    }
    lines.push(line);
  });
  lines.push(`Total: ${fmtDuration(res.sim.travel)} travel, ${fmtDistance(res.sim.distance)}`);
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    setStatus('Itinerary copied to the clipboard.');
  } catch {
    setStatus('Could not copy to the clipboard.', true);
  }
});

// ---------- share links ----------

$('#shareRoute').addEventListener('click', async () => {
  if (!lastResult) return;
  const url = `${location.origin}${location.pathname}#r=${await encodeShare(lastResult.share)}`;
  const field = $('#shareLink');
  field.value = url;
  $('#sharePanel').hidden = false;
  field.select();
  const note = stale ? ' It shares the route shown, not your newer edits.' : '';
  try {
    await navigator.clipboard.writeText(url);
    setStatus(`Share link copied to the clipboard.${note}`);
  } catch {
    setStatus(`Copy the link below to share this route.${note}`);
  }
});

/** If the page was opened from a share link, load that route and show it. */
async function openSharedLink() {
  const m = location.hash.match(/^#r=(.+)$/);
  if (!m) return false;
  // drop the fragment so a reload shows the (now saved) route instead of re-importing it
  history.replaceState(null, '', location.pathname + location.search);
  let shared;
  try {
    shared = await decodeShare(m[1]);
  } catch (err) {
    setStatus(`Couldn't open the shared route: ${err.message}.`, true);
    return false;
  }
  const mine = [...state.stops, state.endStop].filter((s) => s.text.trim()).map((s) => s.text.trim());
  const theirs = shared.stops.map((s) => s.text);
  const same = mine.length === theirs.length && mine.every((t, i) => t === theirs[i]);
  if (mine.length && !same && !confirm('Open the shared route? It will replace the stops you have now.')) {
    setStatus('Shared route not opened.');
    return false;
  }
  const toStop = (s) => ({ ...newStop(s.text, s.geo), time: s.time, dwell: s.dwell });
  const stops = shared.stops.map(toStop);
  state.mode = shared.mode;
  state.endMode = shared.endMode;
  state.serviceMin = shared.defaultMinutes;
  state.endStop = shared.endMode === 'address' ? stops.pop() : newStop();
  state.stops = stops;
  save();
  renderSettings();
  renderStops();
  drawPendingMarkers();
  await run({ sharedOrder: shared.order });
  return true;
}

// ---------- boot ----------

renderSettings();
renderStops();
initMap();
drawPendingMarkers();
openSharedLink();
window.addEventListener('hashchange', openSharedLink);
