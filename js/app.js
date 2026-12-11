import { optimizeRoute, simulate } from './solver.js';
import { geocode, reverseGeocode, fetchMatrix, fetchRoute, MAX_STOPS } from './services.js';
import { buildPayload, encodeShare, decodeShare, isValidOrder, MAX_TAGS, MAX_TAG_LENGTH } from './share.js';

// ---------- state ----------
//
// The list order matters only for pinned stops: a pinned stop keeps its place in the
// list (counting filled rows only) as its position in the route. Everything else is free.

const STORE_KEY = 'route-optimizer.state.v1';
let nextId = 1;
const newStop = (text = '', geo = null) => ({ id: nextId++, text, time: '', dwell: '', pinned: false, tags: [], geo, error: null });

const restoreStop = (x) => ({
  ...newStop(typeof x?.text === 'string' ? x.text : '', x?.geo || null),
  time: x?.time || '',
  dwell: x?.dwell ?? '',
  pinned: !!x?.pinned,
  tags: cleanTags(Array.isArray(x?.tags) ? x.tags : []),
});
const storeStop = ({ text, time, dwell, pinned, tags, geo }) => ({ text, time, dwell, pinned, tags, geo });

/** Tags: trimmed, single-spaced, at most MAX_TAG_LENGTH characters, no case-insensitive repeats. */
function cleanTags(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const t = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TAG_LENGTH);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, MAX_TAGS);
}

function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (!s || !Array.isArray(s.stops) || !s.stops.length) return null;
    const stops = s.stops.map(restoreStop);
    if (s.v === 2) {
      return { mode: s.mode, roundTrip: !!s.roundTrip, startTime: s.startTime || '', serviceMin: s.serviceMin || 0, stops };
    }
    // Saves from before pinning: the first row was a fixed start whose time was the
    // departure time, and a finish setting chose open / round trip / final destination.
    const startTime = stops[0].time;
    Object.assign(stops[0], { time: '', pinned: true, dwell: stops[0].dwell === '' ? '0' : stops[0].dwell });
    const endMode = s.endMode ?? (s.roundTrip ? 'start' : s.fixedEnd ? 'last' : 'anywhere');
    if (endMode === 'address' && s.endStop?.text?.trim()) stops.push({ ...restoreStop(s.endStop), pinned: true });
    if (endMode === 'last' && stops.length > 1) stops[stops.length - 1].pinned = true;
    return { mode: s.mode, roundTrip: endMode === 'start', startTime, serviceMin: s.serviceMin || 0, stops };
  } catch {
    return null; // ignore corrupt state
  }
}

const state = loadState() || {
  mode: 'driving',
  roundTrip: false,
  startTime: '', // blank = now
  serviceMin: 0,
  stops: [newStop(), newStop(), newStop()],
};

function save() {
  const { mode, roundTrip, startTime, serviceMin, stops } = state;
  const data = { v: 2, mode, roundTrip, startTime, serviceMin, stops: stops.map(storeStop) };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(data));
  } catch {
    /* best effort */
  }
}

// ---------- DOM helpers ----------

const $ = (sel) => document.querySelector(sel);
const stopsEl = $('#stops');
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
const tagChips = (tags) => tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('');

// ---------- stop list ----------

/** Letters for free rows (A, B, …); numbers are reserved for route positions. */
function letter(i) {
  let s = '';
  for (let n = i; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/**
 * Badge for every row: a pinned row shows the route position it holds (its place among
 * the filled rows), a free row a letter.
 */
function rowLabels() {
  let filled = 0;
  let free = 0;
  return state.stops.map((s) => {
    const position = filled + 1;
    if (s.text.trim()) filled++;
    if (s.pinned) return { label: String(position), position };
    free++;
    return { label: letter(free), position };
  });
}

function renderStops() {
  stopsEl.replaceChildren(...state.stops.map((stop) => stopRow(stop)));
  renderBadges();
  renderTagSuggestions();
}

function stopRow(stop) {
  const li = template.content.firstElementChild.cloneNode(true);
  li.dataset.id = stop.id;
  li.querySelector('.addr').value = stop.text;
  li.querySelector('.time').value = stop.time;
  const dwell = li.querySelector('.dwell');
  dwell.value = stop.dwell;
  dwell.placeholder = String(state.serviceMin);
  renderTags(stop, li);
  updateRow(stop, li);
  return li;
}

/** Badges, pin buttons and labels depend on the whole list, so they are refreshed together. */
function renderBadges() {
  const labels = rowLabels();
  const filled = state.stops.filter((s) => s.text.trim()).length;
  state.stops.forEach((stop, i) => {
    const li = rowFor(stop);
    if (!li) return;
    const { label, position } = labels[i];
    const name = `stop ${label}`;
    li.classList.toggle('is-pinned', stop.pinned);
    const handle = li.querySelector('.handle');
    handle.textContent = label;
    handle.setAttribute('aria-label', `Move ${name}. Use the up and down arrow keys.`);
    handle.title = 'Drag to move (or use ↑ ↓)';
    li.querySelector('.addr').setAttribute('aria-label', `${name[0].toUpperCase()}${name.slice(1)} address`);
    li.querySelector('.dwell').setAttribute('aria-label', `Minutes at ${name}`);
    li.querySelector('.time').setAttribute('aria-label', `Be at ${name} at`);
    li.querySelector('.tag-input').setAttribute('aria-label', `Add a tag to ${name}`);
    const where = position === 1 ? 'first' : position === filled && filled > 1 && stop.text.trim() ? `${ordinal(position)} (last)` : ordinal(position);
    const pin = li.querySelector('.pin');
    pin.setAttribute('aria-pressed', String(stop.pinned));
    pin.title = stop.pinned ? `Pinned: always visited ${where}. Click to unpin.` : `Pin: always visit this stop ${where}, where it is in the list`;
    pin.setAttribute('aria-label', pin.title);
  });
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function renderTags(stop, li = rowFor(stop)) {
  if (!li) return;
  const box = li.querySelector('.tags');
  const input = box.querySelector('.tag-input');
  const chips = stop.tags.map((t) => {
    const chip = document.createElement('span');
    chip.className = 'tag';
    chip.textContent = t;
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'tag-x';
    x.dataset.tag = t;
    x.textContent = '×';
    x.setAttribute('aria-label', `Remove tag ${t}`);
    chip.append(x);
    return chip;
  });
  box.replaceChildren(...chips, input);
  input.hidden = stop.tags.length >= MAX_TAGS;
}

function renderTagSuggestions() {
  const all = cleanTags(state.stops.flatMap((s) => s.tags)).sort((a, b) => a.localeCompare(b));
  $('#tagSuggestions').replaceChildren(
    ...all.map((t) => {
      const o = document.createElement('option');
      o.value = t;
      return o;
    }),
  );
}

function rowFor(stop) {
  return stopsEl.querySelector(`li.stop[data-id="${stop.id}"]`);
}

function updateRow(stop, li = rowFor(stop)) {
  if (!li) return;
  const resolved = li.querySelector('.resolved');
  li.classList.toggle('error', !!stop.error);
  resolved.textContent = stop.error ? stop.error : stop.geo ? `📍 ${stop.geo.label}` : '';
  resolved.title = resolved.textContent;
}

function stopById(id) {
  return state.stops.find((s) => s.id === Number(id));
}

let stale = false;
function markStale() {
  if (!lastResult) return;
  stale = true;
  $('#sharePanel').hidden = true;
  setStatus('Stops or settings changed. Press “Find best route” to update.');
}

/** Pinned rows at the bottom of the list (e.g. a final destination) stay at the bottom. */
function insertionIndex() {
  let i = state.stops.length;
  while (i > 0 && state.stops[i - 1].pinned) i--;
  return i === 0 ? state.stops.length : i;
}

function addStop(text = '', geo = null, focus = true) {
  let stop = newStop(text, geo);
  const at = insertionIndex();
  const prev = state.stops[at - 1];
  // reuse an empty row just above instead of adding another one
  if (text && prev && !prev.text.trim() && !prev.pinned) {
    stop = { ...stop, time: prev.time, dwell: prev.dwell, tags: prev.tags };
    state.stops[at - 1] = stop;
  } else {
    state.stops.splice(at, 0, stop);
  }
  save();
  renderStops();
  drawPendingMarkers();
  if (focus) rowFor(stop)?.querySelector('.addr').focus();
  markStale();
}

function listChanged() {
  save();
  renderStops();
  drawPendingMarkers();
  markStale();
}

stopsEl.addEventListener('input', (e) => {
  const li = e.target.closest('li');
  const stop = li && stopById(li.dataset.id);
  if (!stop) return;
  if (e.target.classList.contains('addr')) {
    stop.text = e.target.value;
    stop.geo = null;
    stop.error = null;
    updateRow(stop, li);
    renderBadges(); // filling or emptying a row shifts the positions below it
  } else if (e.target.classList.contains('time')) {
    stop.time = e.target.value;
  } else if (e.target.classList.contains('dwell')) {
    stop.dwell = e.target.value;
  } else {
    return; // the tag box commits on Enter, comma or leaving the field
  }
  save();
  markStale();
});

stopsEl.addEventListener('click', (e) => {
  const li = e.target.closest('li');
  const stop = li && stopById(li.dataset.id);
  if (!stop) return;
  if (e.target.closest('.remove')) {
    state.stops = state.stops.filter((s) => s !== stop);
    if (!state.stops.length) state.stops.push(newStop());
    listChanged();
  } else if (e.target.closest('.pin')) {
    stop.pinned = !stop.pinned;
    save();
    renderBadges();
    drawPendingMarkers();
    markStale();
  } else if (e.target.closest('.tag-x')) {
    setTags(stop, stop.tags.filter((t) => t !== e.target.closest('.tag-x').dataset.tag));
    li.querySelector('.tag-input').focus();
  }
});

stopsEl.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t.classList.contains('addr') && e.key === 'Enter') {
    e.preventDefault();
    const next = t.closest('li').nextElementSibling?.querySelector('.addr');
    if (next) next.focus();
    else addStop();
  } else if (t.classList.contains('tag-input')) {
    const stop = stopById(t.closest('li').dataset.id);
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      commitTagInput(stop, t);
    } else if (e.key === 'Backspace' && !t.value && stop.tags.length) {
      e.preventDefault();
      setTags(stop, stop.tags.slice(0, -1));
    }
  } else if (t.classList.contains('handle') && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const stop = stopById(t.closest('li').dataset.id);
    const i = state.stops.indexOf(stop);
    const j = e.key === 'ArrowUp' ? i - 1 : i + 1;
    if (j < 0 || j >= state.stops.length) return;
    [state.stops[i], state.stops[j]] = [state.stops[j], state.stops[i]];
    listChanged();
    rowFor(stop)?.querySelector('.handle').focus();
  }
});

// a typed tag is kept when the field loses focus (pasting "a, b" adds both)
stopsEl.addEventListener('focusout', (e) => {
  if (!e.target.classList.contains('tag-input') || !e.target.value.trim()) return;
  const stop = stopById(e.target.closest('li')?.dataset.id);
  if (stop) commitTagInput(stop, e.target, false);
});

function commitTagInput(stop, input, keepFocus = true) {
  const typed = input.value.split(',');
  input.value = '';
  setTags(stop, [...stop.tags, ...typed]);
  if (keepFocus) rowFor(stop)?.querySelector('.tag-input').focus(); // re-rendering the chips drops focus
}

/** Tags don't change the route, so the plan stays current; only its labels are refreshed. */
function setTags(stop, tags) {
  const next = cleanTags(tags);
  if (next.join('\n') === stop.tags.join('\n')) return;
  stop.tags = next;
  save();
  renderTags(stop);
  renderTagSuggestions();
  if (lastResult?.stops.includes(stop)) {
    renderResults(lastResult);
    drawRoute(lastResult, { fit: false });
  }
}

// ---------- drag to reorder ----------

stopsEl.addEventListener('pointerdown', (e) => {
  const handle = e.target.closest('.handle');
  if (!handle || e.button !== 0) return;
  const li = handle.closest('li');
  const before = state.stops.map((s) => s.id).join();
  e.preventDefault();
  handle.focus();
  // capture on the list, which is never moved, so the drag survives the row moving
  stopsEl.setPointerCapture(e.pointerId);
  li.classList.add('dragging');
  const onMove = (ev) => {
    const others = [...stopsEl.children].filter((x) => x !== li);
    const next = others.find((x) => {
      const r = x.getBoundingClientRect();
      return ev.clientY < r.top + r.height / 2;
    }) ?? null;
    if (next !== li.nextElementSibling) stopsEl.insertBefore(li, next);
  };
  const onEnd = () => {
    stopsEl.removeEventListener('pointermove', onMove);
    stopsEl.removeEventListener('pointerup', onEnd);
    stopsEl.removeEventListener('pointercancel', onEnd);
    li.classList.remove('dragging');
    const ids = [...stopsEl.children].map((x) => Number(x.dataset.id));
    if (ids.join() === before) return;
    state.stops = ids.map(stopById);
    listChanged();
    rowFor(stopById(li.dataset.id))?.querySelector('.handle').focus();
  };
  stopsEl.addEventListener('pointermove', onMove);
  stopsEl.addEventListener('pointerup', onEnd);
  stopsEl.addEventListener('pointercancel', onEnd);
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
  state.stops = state.stops.filter((s) => s.text.trim() || s.pinned);
  state.stops.splice(insertionIndex(), 0, ...lines.map((l) => newStop(l)));
  $('#bulkText').value = '';
  $('#bulk').hidden = true;
  listChanged();
});

$('#clearAll').addEventListener('click', () => {
  if (state.stops.some((s) => s.text.trim()) && !confirm('Remove all stops?')) return;
  state.stops = [newStop(), newStop(), newStop()];
  lastResult = null;
  $('#results').hidden = true;
  save();
  renderStops();
  clearMap();
  setStatus('');
});

// ---------- settings ----------

const modeButtons = document.querySelectorAll('#travelMode button');
function renderSettings() {
  modeButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === state.mode)));
  $('#roundTrip').checked = state.roundTrip;
  $('#startTime').value = state.startTime;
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
$('#roundTrip').addEventListener('change', (e) => {
  state.roundTrip = e.target.checked;
  save();
  markStale();
});
$('#startTime').addEventListener('input', (e) => {
  state.startTime = e.target.value;
  save();
  markStale();
});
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

function popupHtml(title, lines, stop) {
  const tags = stop.tags.length ? `<div class="popup-tags">${tagChips(stop.tags)}</div>` : '';
  return `<strong>${escapeHtml(title)}</strong>${lines.map((l) => `<br>${l}`).join('')}${tags}<small>${escapeHtml(stop.geo.label)}</small>`;
}

/** Markers for stops that have been located but not yet optimized, labelled like their rows. */
function drawPendingMarkers() {
  if (!map) return;
  clearMap();
  const pts = [];
  const labels = rowLabels();
  state.stops.forEach((s, i) => {
    if (!s.geo) return;
    const { label } = labels[i];
    L.marker([s.geo.lat, s.geo.lon], { icon: numberedIcon(label, s.pinned ? 'pinned' : 'pending') })
      .bindPopup(popupHtml(s.text, [], s))
      .addTo(markerLayer);
    pts.push([s.geo.lat, s.geo.lon]);
  });
  fit(pts);
}

function drawRoute(res, { fit: refit = true } = {}) {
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

  res.sim.stops.forEach((st, k) => {
    if (st.isReturn) return; // round trip: the first stop is already drawn
    const stop = res.stops[st.index];
    const { label, cls } = seqLabel(res, k);
    const when = `${k === 0 ? 'Start' : 'Arrive'} ${fmtClock(res.clock(st.arrival))}`;
    L.marker([stop.geo.lat, stop.geo.lon], { icon: numberedIcon(label, cls), zIndexOffset: 1000 - k })
      .bindPopup(popupHtml(`${label}. ${stop.text}`, [when], stop))
      .addTo(markerLayer);
  });
  if (refit) fit(res.route.latlngs.length ? res.route.latlngs : res.stops.map((s) => [s.geo.lat, s.geo.lon]));
}

/** Route positions are numbered from 1; the first stop is green and, unless it's a round trip, the last is red. */
function seqLabel(res, k) {
  const st = res.sim.stops[k];
  if (k === 0 || st.isReturn) return { label: '1', cls: 'start' };
  if (k === res.order.length - 1 && !res.roundTrip) return { label: String(k + 1), cls: 'end' };
  return { label: String(k + 1), cls: '' };
}

// ---------- optimize ----------

function departureTime() {
  const now = new Date();
  if (!state.startTime) return now;
  const [h, m] = state.startTime.split(':').map(Number);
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
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/**
 * Plan the route. With `sharedOrder` (from a share link) the given visiting order is
 * used as-is instead of optimizing; travel times are still fetched fresh.
 */
async function run({ sharedOrder = null } = {}) {
  const stops = state.stops.filter((s) => s.text.trim());
  if (stops.length < 2) {
    setStatus('Add at least two addresses.', true);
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
      throw new Error(`No ${state.mode} route between “${stops[0].text}” and: ${unreachable.map((s) => s.text).join('; ')}`);
    }

    // 3. Optimize. A pinned stop keeps its place among the filled rows.
    setStatus('Finding the best order…');
    await nextFrame();
    const depart = departureTime();
    const pinned = stops.map((s) => s.pinned);
    const ctx = {
      dur: durations,
      pins: stops.map((s, i) => (s.pinned ? i : null)),
      roundTrip: state.roundTrip,
      targets: stops.map((s) => targetSeconds(s, depart)),
      service: stops.map((s) => minutesAt(s) * 60),
    };
    const useShared = sharedOrder && isValidOrder(sharedOrder, pinned);
    const result = useShared
      ? { order: sharedOrder, exact: null }
      : optimizeRoute(ctx, { timeBudgetMs: n > 30 ? 2500 : 1500 });
    const sim = simulate(ctx, result.order, distances);
    const baseline = simulate(ctx, [...Array(n).keys()], distances);

    // 4. Road geometry for the map.
    setStatus('Drawing the route…');
    const path = state.roundTrip ? [...result.order, result.order[0]] : result.order;
    const route = await fetchRoute(path.map((i) => stops[i].geo), state.mode);

    lastResult = {
      mode: state.mode,
      roundTrip: state.roundTrip,
      stops,
      order: result.order,
      exact: result.exact,
      free: pinned.filter((p) => !p).length,
      sim,
      baseline,
      route,
      depart,
      clock: (sec) => new Date(depart.getTime() + sec * 1000),
      targetsBeforeDeparture: ctx.targets.some((t) => t != null && t < 0),
      shared: !!useShared,
      // snapshot for share links, taken now so later edits don't leak into the link
      // (tags are read when sharing: they don't change the route)
      share: {
        mode: state.mode,
        roundTrip: state.roundTrip,
        startTime: hhmm(depart),
        defaultMinutes: state.serviceMin,
        // blank minutes stay blank (= default); anything else is stored as the value actually used
        stops: stops.map((s) => ({ text: s.text.trim(), time: s.time, dwell: String(s.dwell ?? '').trim() === '' ? '' : String(minutesAt(s)), pinned: s.pinned, geo: s.geo })),
        order: result.order,
      },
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

optimizeBtn.addEventListener('click', () => run());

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
    tile('Start', fmtClock(res.depart)),
    tile(res.roundTrip ? 'Back at start' : 'Done', `${fmtClock(res.clock(totalSpan))}<small style="font-weight:400;color:var(--muted)"> · ${fmtDuration(totalSpan)}</small>`),
  ];

  // How much better than the order the user typed? (Not meaningful for a route someone shared.)
  const min = (s) => Math.round(s / 60);
  if (res.shared || res.free < 2) {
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
    parts.push(`<div class="note warn">Some times are earlier than the start time (${fmtClock(res.depart)}). Times are for today.</div>`);
  }
  if (sim.wait >= 60) {
    parts.push(`<div class="note warn">Includes ${fmtDuration(sim.wait)} waiting for timed stops.</div>`);
  }
  const pinnedCount = res.stops.length - res.free;
  parts.push(
    `<div class="note" style="color:var(--muted);padding:0 2px">${
      res.shared
        ? 'This route was shared with you. Travel times were refreshed; press “Find best route” to re-optimize.'
        : res.free < 2
        ? 'Every stop is pinned, so this is the order you set.'
        : `${res.exact ? 'Best possible order: every order was checked.' : `Near-optimal order: with ${res.free} unpinned stops, checking every order would take too long, so a search heuristic was used.`}${
            pinnedCount ? ` ${pinnedCount} pinned stop${pinnedCount > 1 ? 's' : ''} kept in place.` : ''
          }`
    }</div>`,
  );
  $('#summary').innerHTML = parts.join('');

  const items = [];
  sim.stops.forEach((st, k) => {
    const stop = res.stops[st.index];
    const { label, cls } = seqLabel(res, k);
    if (k > 0) items.push(`<li class="it-leg">${res.mode === 'walking' ? '🚶' : '🚗'} ${fmtDuration(st.legDuration)} · ${fmtDistance(st.legDistance)}</li>`);
    const sub = [];
    if (st.isReturn) {
      sub.push(`Back ${fmtClock(res.clock(st.arrival))}`);
    } else {
      sub.push(`${k === 0 ? 'Start' : 'Arrive'} ${fmtClock(res.clock(st.arrival))}`);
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
    const pin = stop.pinned && !st.isReturn ? ' <span class="pin-mark" title="Pinned to this position">📌</span>' : '';
    const tags = stop.tags.length && !st.isReturn ? `<div class="it-tags">${tagChips(stop.tags)}</div>` : '';
    items.push(
      `<li class="it-stop ${cls === 'start' ? 'is-start' : cls === 'end' ? 'is-end' : ''}">
        <span class="badge">${label}</span>
        <div><div class="it-name" title="${escapeHtml(stop.geo.label)}">${escapeHtml(stop.text)}${pin}</div>
        ${tags}<div class="it-sub">${sub.join(' ')}</div></div>
      </li>`,
    );
  });
  $('#itinerary').innerHTML = items.join('');

  // Google Maps accepts at most 9 waypoints between origin and destination.
  const gm = $('#gmaps');
  const path = res.roundTrip ? [...res.order, res.order[0]] : res.order;
  const coords = path.map((i) => `${res.stops[i].geo.lat.toFixed(6)},${res.stops[i].geo.lon.toFixed(6)}`);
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
  const lines = [`Route (${res.mode}${res.roundTrip ? ', round trip' : ''}), starting ${fmtClock(res.depart)}`];
  res.sim.stops.forEach((st, k) => {
    const { label } = seqLabel(res, k);
    const stop = res.stops[st.index];
    if (st.isReturn) {
      lines.push(`Back to ${label}. ${stop.text} (${fmtClock(res.clock(st.arrival))})`);
      return;
    }
    let line = `${label}. ${stop.text}`;
    if (stop.tags.length) line += ` [${stop.tags.join(', ')}]`;
    const extras = [];
    if (st.late > 0) extras.push(`${fmtDuration(st.late)} late`);
    if (st.stay >= 60) extras.push(`stay ${fmtDuration(st.stay)}`);
    line += ` (${k === 0 ? 'start' : 'arrive'} ${fmtClock(res.clock(st.arrival))}${extras.length ? `, ${extras.join(', ')}` : ''})`;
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
  const res = lastResult;
  if (!res) return;
  const payload = buildPayload({ ...res.share, stops: res.share.stops.map((s, i) => ({ ...s, tags: res.stops[i].tags })) });
  const url = `${location.origin}${location.pathname}#r=${await encodeShare(payload)}`;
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
  const mine = state.stops.filter((s) => s.text.trim()).map((s) => s.text.trim());
  const theirs = shared.stops.map((s) => s.text);
  const same = mine.length === theirs.length && mine.every((t, i) => t === theirs[i]);
  if (mine.length && !same && !confirm('Open the shared route? It will replace the stops you have now.')) {
    setStatus('Shared route not opened.');
    return false;
  }
  state.mode = shared.mode;
  state.roundTrip = shared.roundTrip;
  state.startTime = shared.startTime;
  state.serviceMin = shared.defaultMinutes;
  state.stops = shared.stops.map((s) => ({ ...newStop(s.text, s.geo), time: s.time, dwell: s.dwell, pinned: s.pinned, tags: cleanTags(s.tags) }));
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
