#!/bin/sh
# One chunk of the citywide map: OSM cut, lidar, ortho, resample, voxelise (tiles into the city pyramid, part.json,
# palette merged under its lock), search places. Every working file is the chunk's own (scripts/aoi.py), so
# build_city.sh runs several of these side by side. Log: data/debug/build_<name>.log.
#
# Only the stages whose stamp is stale run (scripts/stamps.py: their code, inputs or upstream stages changed), and each
# is stamped when it succeeds, so a failed chunk starts again from the stage that failed. REBUILD=voxelize (any
# stage names, comma separated, or 1 for all) runs those whatever their stamps say.
# The prep npz (~1.3 GB) is kept for the next build unless KEEP_PREP=0, so a voxelize-only change skips prep.
#
# usage: sh scripts/build_chunk.sh cx,cy
set -e
cd "$(dirname "$0")/.."
c=$1
name="c${c%,*}_${c#*,}"
export PYTHONPATH=scripts CHUNK=$c NO_PBF_REFRESH=1
log="data/debug/build_$name.log"
mkdir -p data/debug
stamp() { uv run python scripts/stamps.py "$@"; }
STAGES=$(stamp stages "$c" 2>"$log.why") || { cat "$log.why"; exit 1; }
if [ -z "$STAGES" ]; then echo "chunk $c: current"; rm -f "$log.why"; exit 0; fi
has() { case " $STAGES " in *" $1 "*) return 0;; esac; return 1; }
# begin takes the stage's stamp (its code and inputs as they are now), record writes it once the stage succeeded
run() { st=$1; shift; has "$st" || return 0; stamp begin "$c" "$st" && "$@" && stamp record "$c" "$st"; }
(
  echo "=== chunk $c ($name) $(date +%H:%M:%S): $STAGES"
  sed 's/^/  /' "$log.why"; rm -f "$log.why"
  uv run python scripts/aoi.py || exit 1
  run osm sh scripts/fetch_osm.sh || exit 1
  run lidar uv run python scripts/fetch_lidar.py || exit 1
  run ortho uv run python scripts/fetch_ortho.py || exit 1
  run prep uv run python scripts/prep.py || exit 1
  if has voxelize; then
    stamp begin "$c" voxelize || exit 1
    uv run python scripts/voxelize.py > "data/debug/voxelize_$name.log" 2>&1 || { tail -30 "data/debug/voxelize_$name.log"; exit 1; }
    grep -E "^chunk |chunk tiles|green-space|low buildings|yards from" "data/debug/voxelize_$name.log" || true
    stamp record "$c" voxelize || exit 1
  fi
  run places uv run python scripts/places.py || exit 1
  [ "${KEEP_PREP:-1}" != 0 ] || rm -f "data/prep_$name.npz"  # made again from the cached rasters when needed
  echo "=== chunk $c done $(date +%H:%M:%S)"
) > "$log" 2>&1 || { echo "chunk $c FAILED (see $log)"; exit 1; }
echo "chunk $c done $(date +%H:%M:%S): $STAGES"
