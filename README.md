# Route Optimizer

Enter any number of addresses in any order and get the fastest route that visits them all, drawn on a map.

- **Driving or walking.** Travel times come from real road and footpath networks.
- **Timed stops.** Give any stop a "Be there at" time. The route is planned to arrive on time, and you wait if you're early. If not every time can be met, the planner keeps total lateness as low as possible and flags the late stops.
- **Pinned stops.** Pin 📌 any number of stops to keep them at their place in the list: a pinned stop that is 3rd in the list (counting filled rows) is always the 3rd stop on the route. Pin the top row to start there and the bottom row to finish there. Unpinned stops are put in the fastest order around the pinned ones; with nothing pinned, the route may start and end anywhere. Drag a row's badge (or focus it and press ↑/↓) to move it. New stops are added above any pinned rows at the bottom of the list, so a pinned final stop stays last.
- **Round trip.** Tick **Round trip** to come back to the first stop at the end.
- **Start time.** **Start at** is when the route begins at its first stop (blank = now).
- **Tags.** Give any stop one or more tags (type and press Enter or comma; Backspace removes the last one). Tags you have used are suggested as you type. They show in the itinerary, map pop-ups, copied itinerary and share links, and editing them doesn't require re-planning.
- **Minutes at each stop.** Each stop has its own "min here" field. A blank field uses the default minutes per stop, including at the first stop (set your starting point to 0 if you don't spend time there). The time spent at each stop is included when the planner checks whether you can make later timed stops.
- **Map.** Shows the numbered stops and the road route. Click the map to add a stop.
- **Share links.** After a route is planned, **Share link** copies a URL that holds the whole route, pins and tags included. Opening it shows the same stops in the same order, with travel times refreshed. Links made before pinning existed still open (their start becomes a pinned first stop, and a final destination a pinned last stop).
- **Extras.** Paste a list of addresses (one per line), copy the itinerary as text, open the route in Google Maps (up to 11 stops), and pick up where you left off: stops are saved in your browser.

It's a static site: HTML, CSS, and JavaScript ES modules, with no build step and no dependencies.

## Running locally

ES modules don't load from `file://`, so serve the folder over HTTP:

```sh
npm start          # http://localhost:5173  (zero-dependency Node server, bound to localhost)
npm test           # solver unit tests (node:test)
```

Any static server works, for example `python3 -m http.server`.

## How it works

1. **Geocoding**: each address goes to [Nominatim](https://nominatim.org) (OpenStreetMap). Lookups are spaced at least 1.1 s apart to follow its usage policy, and results are cached in `localStorage`. You can also type `lat, lng` directly.
2. **Travel times**: a single OSRM `table` request to the [FOSSGIS routing servers](https://routing.openstreetmap.de) (`routed-car` or `routed-foot`) returns the full time and distance matrix. One-way streets are handled because the matrix is asymmetric.
3. **Optimization** (`js/solver.js`): this is a travelling-salesman problem with arrival-time targets and fixed positions for pinned stops; only the unpinned stops are reordered. The objective, in priority order:
   1. minimize total lateness;
   2. finish as early as possible (this includes waiting time);
   3. minimize travel time.
   - **Up to 15 unpinned stops**: an exact dynamic-programming search over subsets of stops (Held–Karp, extended to handle arrival times and pins), so the result is the best possible order. If it can't finish within the time budget (this can happen with 14–15 stops on a round trip with timed stops), it falls back to the search below and says so.
   - **More unpinned stops**: several starting tours, improved by local search (2-opt, or-opt, swaps) and then by iterated local search with double-bridge kicks, within a time budget of about 1.5 to 2.5 s.
4. **Map**: an OSRM `route` request returns the road geometry, which is drawn with [Leaflet](https://leafletjs.com) on OpenStreetMap tiles.

5. **Share links** (`js/share.js`): the stops, settings and optimized order are packed as compact JSON, compressed with `deflate-raw`, base64url-encoded, and put in the URL fragment (`#r=…`). The app needs no server to do this. On open, the link is checked and loaded in place of the recipient's stops; they're asked first if they already have different stops. The route is redrawn in the shared order without re-optimizing. Tags are taken when the link is made; other edits after planning are not included until you plan again. A 100-stop route makes a link of about 3–4 KB.

Limits: up to 100 stops (the public OSRM table limit). Times apply to today's date.

## Project layout

```
index.html        page markup
css/styles.css    styles (responsive; the map stacks on top on phones)
js/app.js         UI, state, map rendering
js/services.js    Nominatim + OSRM clients
js/share.js       share-link encoding/decoding
js/solver.js      route optimizer (pure, also runs in Node)
test/             solver and share-link tests
server.js         local dev server only (not needed in production)
.nojekyll         tells GitHub Pages to serve files as-is
```

## Hosting on GitHub Pages

Every path in the site is relative, so it works from a project subpath such as `https://<user>.github.io/route-optimizer/`.

1. Push this folder to a GitHub repository.
2. In the repository, open **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to *Deploy from a branch*, choose `main` and `/ (root)`, and save.
4. The site is live at `https://<user>.github.io/<repo>/` within a minute or two.

## Data and usage notes

- Share links contain the addresses and coordinates of the route, so anyone who has the link can read them. The part after `#` is never sent to the web server (GitHub Pages doesn't receive it), but opening the link makes the recipient's browser look up routes with the same OpenStreetMap services.
- The addresses you enter are sent to public OpenStreetMap services (Nominatim, FOSSGIS OSRM, and the OSM tile server). Google receives them only if you click "Open in Google Maps". Don't enter locations that are sensitive or restricted.
- The public servers are free, best-effort, and meant for light use. For heavy or commercial use, self-host OSRM and Nominatim, or switch `js/services.js` to a paid provider.
