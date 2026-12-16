# Portland in voxels

All of Portland, Oregon (374 km², the West Hills to East Portland past I-205) at 1 m voxels, adapted from Piotr
Migdał's [Warsaw in voxels](https://p.migdal.pl/warsaw-vibe-voxel/) (MIT). East Portland, so often left out, is built
at the same fidelity as downtown, greenery included.

- **Data:** DOGAMI/OLC Metro 2014 lidar (NOAA Entwine), Oregon's 2022 orthophoto (OSIP), OpenStreetMap, TriMet's GTFS.
- **Build:** `sh scripts/build_city.sh` builds the city in 4 km chunks into one tile pyramid (hours; ~9 GB of RAM per
  chunk), places the street names (`scripts/streets.py`) and lays TriMet's timetable on the streets
  (`scripts/transit.py`). The viewer streams it by distance (`web/src/lod.ts`). Incremental: each stage is stamped
  with the code and inputs it was built from (`scripts/stamps.py`), so a change rebuilds only the stages and chunks it
  touches; `DRY_RUN=1` prints the plan, `REBUILD=voxelize` forces a stage.
- **Live:** Portland's clock: the sun, the lights and every MAX train, streetcar and bus where the timetable puts it.
- **Deploy:** the app on a Cloudflare Worker, the ~1.1 GB of tiles in R2 (`scripts/deploy_site.sh`).

## Run the viewer

```sh
cd web && pnpm install && pnpm dev     # http://localhost:5173  (?view=overview&hour=22.6&tilt=0&ui=0)
```

## Streaming (web/src/stream.ts)

The city is a quadtree of tiles (`web/public/data/tiles/{1,2,4,8,16,32}/x_y.bin`): 128 × 128 cells of 1 to 32 m.
The 16 and 32 m levels are downsampled from the 8 m one when the chunks are merged (`scripts/merge_chunks.py`), so
Portland zoomed out is ~50 tiles and 1.5 M quads instead of 560 tiles and 16.5 M (fully loaded in under 1 s, not
13 s; 60 fps instead of ~40 at 2× pixel ratio). The viewer loads the whole map at 32 m up front (0.9 MB), then refines what is in view until a
cell of the coarser level would span more than ~3 px (`?err=` to experiment), with full 1 m detail around wherever
you walk or ride. Tiles are meshed in workers; a parent stays on screen until its children are ready, so there are
no holes; hidden tiles are dropped beyond 150 MB. The traffic simulation runs within ~900 m of the camera.

## How the data is fused (scripts/)

| Source | Used for |
|---|---|
| **DOGAMI / OLC Metro lidar, 2014** (`scripts/fetch_lidar.py`; DSM 0.5 m, DTM 1 m) | Building heights and roof shapes, tree crowns, ground relief |
| **Oregon Statewide Imagery Program orthophoto, 2022** (`scripts/fetch_ortho.py`) | Roof colours, green roofs, foliage tones, grass OSM doesn't map |
| **OpenStreetMap** (the daily Geofabrik extract for Oregon, `scripts/fetch_osm.sh`) | Footprints and 3D parts, facade and roof colours and materials, road and sidewalk surfaces, rail, trees, street lamps, fountains, names |
| **TriMet GTFS** (`scripts/transit.py`) | MAX, streetcar and bus vehicles on the timetable |

Cross-checks that run at build time, logged to `data/debug/`:
- **LiDAR vs OSM height, for each building part.** OSM wins only for thin spires the LiDAR under-samples, or where the
  LiDAR sees nothing tall (built after the flight); elsewhere LiDAR wins.
- **Misregistered footprints.** Where the LiDAR tower is taller than the OSM part under it, the facade comes from the
  nearest OSM part tall enough to explain it.
- **Vegetation.** A cell counts as a tree only if it is LiDAR-high, ortho-green or near an OSM tree, and not a
  building's wall edge.
- **Trees planted after the flight.** OSM trees with no LiDAR crown become young voxel trees.

Labels: every named park, nature park, garden, urban farm, golf course and natural area becomes a label sized by its
acreage, and the biggest get camera presets (`scripts/landmarks_portland.py`); street names run along the streets
(`scripts/streets.py`); search covers every named street, building, station, stop and venue (`scripts/places.py`).

## Sources

- **Lidar:** DOGAMI / Oregon Lidar Consortium Portland Metro 2014, via [NOAA Digital Coast](https://coast.noaa.gov/digitalcoast/) Entwine Point Tiles.
- **Orthophoto:** the Oregon Statewide Imagery Program 2022.
- **[OpenStreetMap](https://www.openstreetmap.org/)**: © OpenStreetMap contributors, under the [ODbL](https://opendatacommons.org/licenses/odbl/), read from the [Geofabrik](https://download.geofabrik.de/north-america/us/oregon.html) daily extract for Oregon.
- **[TriMet](https://developer.trimet.org/)** schedules (GTFS) and live vehicle data.
- **Weather:** [Open-Meteo](https://open-meteo.com/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)), its historical archive (ERA5) for what each day of the year is like (`scripts/climate.py`); the [NWS](https://www.weather.gov/) for the live weather.
- **Lit windows at night** (`scripts/window_stats.py`, `scripts/windows.py`): counts made for Warsaw in voxels on 268 facades in dated night photos of Warsaw from [Wikimedia Commons](https://commons.wikimedia.org/wiki/Category:Night_in_Warsaw) (`scripts/window_counts.json`). Per building type (from OSM), the median share of lit windows by clock time and weekday or weekend, how much buildings of a type differ, whether they light whole floors, and the colour of the light. Portland has no survey of its own yet.

Software:
- **Viewer:** [three.js](https://threejs.org/), [postprocessing](https://github.com/pmndrs/postprocessing), [N8AO](https://github.com/N8python/n8ao) and [Vite](https://vite.dev/).
- **Data pipeline:** [NumPy](https://numpy.org/), [SciPy](https://scipy.org/), [Shapely](https://shapely.readthedocs.io/), [rasterio](https://rasterio.readthedocs.io/), [pyproj](https://pyproj4.github.io/pyproj/) and [Pillow](https://python-pillow.org/).
- The look follows the MagicaVoxel renders by [ephtracy](https://ephtracy.github.io/).

## License

The code is under the [MIT license](LICENSE), © 2026 Piotr Migdał. The generated data in `web/public/data` derives from OpenStreetMap, so it is under the ODbL (© OpenStreetMap contributors).
