// Thin clients for the free OpenStreetMap services the app relies on.
//   Geocoding: Nominatim (https://nominatim.org) — max 1 request/second, results cached locally.
//   Routing:   OSRM instances run by FOSSGIS (https://routing.openstreetmap.de) — car and foot profiles.

const NOMINATIM = 'https://nominatim.openstreetmap.org';
const ROUTERS = {
  driving: { base: 'https://routing.openstreetmap.de/routed-car', profile: 'driving' },
  walking: { base: 'https://routing.openstreetmap.de/routed-foot', profile: 'foot' },
};
export const MAX_STOPS = 100; // OSRM table service limit on the public servers

// ---------- geocoding ----------

const CACHE_KEY = 'route-optimizer.geocache.v1';
let cache = {};
try {
  cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
} catch {
  cache = {};
}
function saveCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* storage full or unavailable: caching is best effort */
  }
}

// Serialise Nominatim calls and keep them ≥1.1s apart, per its usage policy.
let queue = Promise.resolve();
let lastCall = 0;
function throttled(fn) {
  const run = queue.then(async () => {
    const waitMs = lastCall + 1100 - Date.now();
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    lastCall = Date.now();
    return fn();
  });
  queue = run.catch(() => {});
  return run;
}

const LATLNG = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

/** Geocode free text (or a "lat, lng" pair). Resolves to {lat, lon, label} or throws. */
export async function geocode(query) {
  const q = query.trim();
  const m = q.match(LATLNG);
  if (m) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon, label: `${lat}, ${lon}` };
  }
  const key = q.toLowerCase();
  if (cache[key]) return cache[key];

  const url = `${NOMINATIM}/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`;
  const res = await throttled(() => fetch(url, { headers: { Accept: 'application/json' } }));
  if (!res.ok) throw new Error(`Geocoder error (${res.status})`);
  const data = await res.json();
  if (!data.length) throw new Error('Address not found');
  const hit = { lat: Number(data[0].lat), lon: Number(data[0].lon), label: data[0].display_name };
  cache[key] = hit;
  saveCache();
  return hit;
}

/** Reverse geocode a map click into a readable address (falls back to coordinates). */
export async function reverseGeocode(lat, lon) {
  const fallback = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  try {
    const url = `${NOMINATIM}/reverse?format=jsonv2&lat=${lat}&lon=${lon}`;
    const res = await throttled(() => fetch(url, { headers: { Accept: 'application/json' } }));
    if (!res.ok) return fallback;
    const data = await res.json();
    return data.display_name || fallback;
  } catch {
    return fallback;
  }
}

// ---------- routing ----------

function coordString(points) {
  return points.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
}

async function osrm(mode, service, points, query) {
  const r = ROUTERS[mode];
  if (!r) throw new Error(`Unknown travel mode: ${mode}`);
  const url = `${r.base}/${service}/v1/${r.profile}/${coordString(points)}?${query}`;
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new Error('Could not reach the routing server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.code !== 'Ok') {
    throw new Error(`Routing failed: ${data?.message || data?.code || res.status}`);
  }
  return data;
}

/** Travel-time (s) and distance (m) matrices between all points. Unroutable pairs become Infinity. */
export async function fetchMatrix(points, mode) {
  const data = await osrm(mode, 'table', points, 'annotations=duration,distance');
  const fix = (m) => m.map((row) => row.map((v) => (v == null ? Infinity : v)));
  return { durations: fix(data.durations), distances: fix(data.distances) };
}

/** Road geometry ([lat, lon] pairs) for visiting points in the given order. */
export async function fetchRoute(points, mode) {
  const data = await osrm(mode, 'route', points, 'overview=full&geometries=geojson&steps=false');
  const route = data.routes[0];
  return {
    latlngs: route.geometry.coordinates.map(([lon, lat]) => [lat, lon]),
    duration: route.duration,
    distance: route.distance,
  };
}
