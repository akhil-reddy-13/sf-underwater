# SF Underwater

A real-physics flood simulator for San Francisco and the coast down to Half Moon Bay. You can raise the sea, summon an atmospheric river, send a tsunami, or paint seawalls, and the water flows over real terrain in real time on your GPU.

**Live: https://sf-underwater.vercel.app**

**Hold the Line** is the game mode. Years tick by and the sea rises, with storm surges, atmospheric rivers and tsunamis along the way. You spend a budget building seawalls where the orange low ground is about to flood. San Francisco falls when 10,000 buildings flood, and your score is the year that happens. The sandbox has scenarios, sea and rain sliders, a cloudburst brush, a water bomb, address search ("your place floods at +X m"), and a cinematic mode for screen recording.

Everything runs client-side in WebGL2, so it's a free static site with no backend and no compute bill.

## How it works

- **Terrain**: AWS Terrain Tiles (Terrarium), zoom 13 (~15 m), including bathymetry. Averaged to a ~30 m sim grid of 816 × 1,545 cells (1.26M cells).
- **Water**: a depth-aware "virtual pipes" shallow-water solver (`src/sim.js`). Each cell trades water with its four neighbours according to the difference in surface height. The pipe cross-section is the depth of water above the higher bed, so waves travel at √(g·h), with Manning bed friction. It runs as two fragment-shader passes per step, about 16 steps per frame (roughly 500× real time on an M-series laptop).
- **Boundaries**: the map's edge ring of ocean cells is held at the current sea level, and the west edge also carries the tsunami signal. Water reaches everything else physically.
- **Datum**: the slider's 0 m is today's average high tide (MHHW ≈ +0.83 m above MSL at the Golden Gate), matching how NOAA presents sea-level-rise maps.
- **Stats**: GPU reduction passes count flooded land cells and OSM building centroids. Probes read the water depth at landmarks and at your pin.
- **Rendering**: three.js, with a custom terrain/water shader (depth absorption, Fresnel, glints, flow foam, whitecaps), a diorama "slab" side wall, and procedural rain and thunder.

## Develop

```bash
npm install
npm run dev          # http://localhost:5173
```

The baked assets in `public/data/` are committed. To regenerate them (this needs Python 3 with numpy and Pillow):

```bash
python3 scripts/fetch_terrain.py   # terrain tiles -> data-raw/
python3 scripts/fetch_osm.py       # Overpass: roads, buildings, parks, rail -> data-raw/osm/
python3 scripts/build_assets.py    # -> public/data/{grid.dat,map.jpg,meta.json}
```

## Deploy (free)

It's a plain Vite static build: `npm run build` produces `dist/`. On Vercel, import the repo and it auto-detects Vite (build `npm run build`, output `dist`).

## Data and credits

- Elevation: [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Mapzen; USGS 3DEP, NOAA, GEBCO and others).
- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL.
- Geocoding: [Photon](https://photon.komoot.io) by komoot.

This is a toy model for intuition, not a hazard map. For real planning, use [NOAA's Sea Level Rise Viewer](https://coast.noaa.gov/slr/) or [Our Coast, Our Future](https://ourcoastourfuture.org).
