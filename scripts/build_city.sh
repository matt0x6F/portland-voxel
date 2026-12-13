#!/bin/sh
# Citywide build: Portland in 4096 m chunks (scripts/city_grid.py), each built by scripts/build_chunk.sh into the one
# tile pyramid in web/public/data/tiles, JOBS at a time (default 2: a chunk peaks at ~8-9 GB, more in the West Hills,
# on a 36 GB machine), then merged (scripts/merge_chunks.py) and the street names placed (scripts/streets.py) and
# TriMet's timetable laid on the streets (scripts/transit.py). Chunks share one palette, merged under a lock at export.
#
# Incremental: every stage is stamped with what it was built from (scripts/stamps.py: its code and the modules of
# scripts/ it imports, its inputs, the stages it read), and only stale stages run, each chunk from its first stale
# stage. The plan (which chunks, from which stage, why; which citywide steps) is printed before anything is built.
# A failed chunk does not stop the others, and starts again from the stage that failed next time.
#
# usage: sh scripts/build_city.sh                    whatever is stale
#        DRY_RUN=1 sh scripts/build_city.sh          the plan only: builds, fetches and deletes nothing
#        CHUNKS="5,4 6,4" sh scripts/build_city.sh   only these chunks (the citywide steps still run if stale)
#        REBUILD=voxelize sh scripts/build_city.sh   run these stages whatever their stamps say (and what reads them):
#                                                    osm lidar ortho prep voxelize places, lights merge streets
#                                                    transit climate; REBUILD=1 for all
#        REFRESH=osm,gtfs,lights                     fetch these sources again (the Oregon extract, TriMet's GTFS,
#                                                    PBOT's street lights; REFRESH=1 for all), then rebuild what
#                                                    reads them. Otherwise sources are fetched only when missing.
#                                                    The chunks' OSM cuts are not redone by a new extract: REBUILD=osm
#        KEEP_PREP=0                                 delete each chunk's prep npz once voxelized (default: kept, so a
#                                                    voxelize-only change skips prep; ~1.3 GB a chunk, ~50 GB in all)
#        ADOPT=1 sh scripts/build_city.sh            stamp chunks built before stamps existed as built by the code
#                                                    here now (once; then the plan)
#        JOBS=3 sh scripts/build_city.sh             three chunks at a time
set -e
cd "$(dirname "$0")/.."
export PYTHONPATH=scripts
JOBS=${JOBS:-2}
KEEP_PREP=${KEEP_PREP:-1}
export JOBS KEEP_PREP CHUNKS REBUILD REFRESH
mkdir -p data/raw data/debug data/cache data/chunks web/public/data
[ -s data/raw/city_grid.json ] || uv run --with osmium python scripts/city_grid.py
stamp() { uv run python scripts/stamps.py "$@"; }
want() { case ",$REFRESH," in *,1,*|*,all,*|*",$1,"*) return 0;; esac; return 1; }
fetch() {  # fetch <file> <url>: when missing or REFRESH names it (not in a dry run)
  if [ -n "$DRY_RUN" ]; then echo "  (would fetch $1)"; return 0; fi
  mkdir -p "$(dirname "$1")"
  curl -sS -L -A "portland-voxel/0.1" -o "$1.part" "$2" && mv "$1.part" "$1"
}
# the sources the citywide steps read: fetched here once, not by chunks racing each other
P=data/raw/geofabrik/oregon-latest.osm.pbf
if [ ! -s $P ] || want osm; then fetch $P https://download.geofabrik.de/north-america/us/oregon-latest.osm.pbf; fi
G=data/raw/gtfs/trimet.zip
if [ ! -s $G ] || want gtfs; then fetch $G https://developer.trimet.org/schedule/gtfs.zip; fi
[ -z "$ADOPT" ] || stamp adopt
stamp plan
[ -z "$DRY_RUN" ] || exit 0

# PBOT's street light inventory, citywide: read by every chunk's voxelize, which reruns if the lights differ
if [ -n "$(stamp todo-pre)" ]; then
  stamp begin city lights
  REFRESH=$(want lights && echo 1 || true) uv run python scripts/fetch_streetlights.py
  stamp record city lights
fi
TODO=$(stamp todo-chunks)  # again: after the lights, and west and east alternating
stamp prune-prep
status=0
if [ -n "$TODO" ]; then
  echo "building $(echo $TODO | wc -w | tr -d ' ') chunks, $JOBS at a time: $TODO"
  printf '%s\n' $TODO | xargs -P "$JOBS" -I{} sh scripts/build_chunk.sh {} || status=$?
fi
for st in $(stamp todo-city); do
  echo "city $st $(date +%H:%M:%S)"
  stamp begin city $st
  case $st in
    merge) uv run python scripts/merge_chunks.py ;;
    streets) uv run --with osmium python scripts/streets.py ;;  # street names along the streets, over the merged city
    transit) uv run --with osmium --with pandas python scripts/transit.py ;;  # vehicles on the streets by the clock
    climate) uv run python scripts/climate.py ;;
  esac
  stamp record city $st
done
[ $status -eq 0 ] || { echo "some chunks failed: see data/debug/build_c*.log"; exit $status; }
echo "build done $(date +%H:%M:%S)"
