"""PBOT's street light inventory, citywide -> data/raw/streetlights.npz

The Street Lights layer of PortlandMaps' PBOT_Assets service (layer 207, also published as COP_OpenData_Transportation
258): one point per light, ~66 k, updated weekly. Stored in Web Mercator like the ortho and the lidar, so the server's
reprojection to EPSG:32610 involves no datum shift.

What the attributes mean, as checked against the data:
  Rotation       the compass bearing the mast arm points, clockwise from north: poles whose address ends ", NS" (north
                 side of the street) point 180, ", ES" 270, ", SS" 0, ", WS" 90. The lamp hangs at
                 pole + arm * (sin r, cos r) (true vs UTM grid north differ by ~0.3 deg here: ~3 cm on a 6 m arm).
  MastArmLength  feet; 0 = no arm (a post-top or a wall pack: the lamp is over the pole). Real arms run to 28 ft;
                 the odd 40 or 814 is a typo and read as unknown.
  LampHeight     feet; filled on only ~1 in 7 lights. Real ones run 3 (bollards) to 45; 90-303 are typos.
  ColorTemp      "4000K" / "3000K" / "2700K" / "OTHER" / null
  Lumen, Watts   strings ("3000", "29W")
  LuminaireType  28 names, in two spellings ("Cobrahead" / "COBRAHEAD"): upper-cased here
  LIP            not an LED flag: "Converted" / "Planned" / "OH" / "UG" mixed with project numbers ("470"); not kept

Gaps are filled per luminaire type from the lights of that type that have the value (median; the most common colour
temperature), else from the lights with or without an arm (a post-top acorn with no recorded height takes the other
post-tops', ~5.8 m, not a cobrahead's ~9.8 m), else from all lights. Every filled value is flagged in `inferred`, so
a later step can tell the city's numbers from ours.

Most of the ~9.5 k lights with no colour temperature are PGE's own (5.7 k, with no wattage or type either); the rest
include HADCO decoratives drawing 170 W, likely still high-pressure sodium. Both are filled with their type's usual
LED colour (4000 K cobraheads, 3000 K decoratives) and flagged INF_CCT: a renderer that wants sodium orange for the
unconverted ones should key on that bit, not trust the filled value.

The whole layer is cached as data/raw/streetlights/pbot.json (all attributes, EPSG:32610) and fetched again when older
than a week, or with REFRESH=1; the npz is rebuilt from the cache on every run.

Output arrays (n lights, EPSG:32610 metres):
  x, y          pole            lx, ly    lamp (pole + arm along the bearing)
  bearing       deg cw from north           arm_m, height_m    float32
  cct           K, uint16                   lumen, watts       uint32 / uint16
  type          uint8 index into `types` ("" = unknown)   owner   uint8 index into `owners` (PDXTRANS, PGE, ODOT, ...)
  inferred      uint8 bits: 1 type unknown, 2 arm, 4 height, 8 cct, 16 lumen, 32 watts filled in here
  asset_id      PBOT asset id, e.g. "2430-0020827"

usage: PYTHONPATH=scripts uv run python scripts/fetch_streetlights.py
"""
import json
import os
import re
import time
from collections import Counter
from pathlib import Path

import numpy as np
import requests

from aoi import EPSG, RAW

LAYER = "https://www.portlandmaps.com/arcgis/rest/services/Public/PBOT_Assets/MapServer/207"
CACHE = Path(RAW) / "streetlights" / "pbot.json"
OUT = Path(RAW) / "streetlights.npz"
MAX_AGE = 7 * 86400
BATCH = 1000  # objectIds per query, under the layer's maxRecordCount of 2000
FT = 0.3048
MAX_ARM_FT, MAX_HEIGHT_FT = 30, 50  # longer or taller is a typo in the inventory (814 ft arm, 303 ft lamp)
UA = {"User-Agent": "portland-voxel/0.1"}
INF_TYPE, INF_ARM, INF_HEIGHT, INF_CCT, INF_LUMEN, INF_WATTS = 1, 2, 4, 8, 16, 32


def query(**params):
    for k in range(5):
        try:
            # POST: a thousand objectIds do not fit in a URL
            d = requests.post(f"{LAYER}/query", data=dict(f="json", **params), headers=UA, timeout=120).json()
            if "error" in d:
                raise RuntimeError(d["error"])
            return d
        except (requests.RequestException, RuntimeError, ValueError) as e:
            if k == 4:
                raise
            print("  retry", e)
            time.sleep(5 * (k + 1))


def fetch():
    ids = sorted(query(where="1=1", returnIdsOnly="true")["objectIds"])
    print(f"{len(ids)} street lights, {(len(ids) + BATCH - 1) // BATCH} queries")
    feats = []
    for k in range(0, len(ids), BATCH):
        d = query(objectIds=",".join(map(str, ids[k:k + BATCH])), outFields="*", outSR=EPSG, returnGeometry="true")
        feats += [dict(x=f["geometry"]["x"], y=f["geometry"]["y"], a=f["attributes"])
                  for f in d["features"] if f.get("geometry")]
        print(f"  {len(feats)}", end="\r", flush=True)
        time.sleep(0.3)  # polite to the city's server
    print()
    missing = len(ids) - len(feats)
    assert missing < 0.01 * len(ids), f"{missing} of {len(ids)} lights came back without a point"
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    part = CACHE.with_suffix(".part")
    part.write_text(json.dumps(dict(fetched=time.strftime("%Y-%m-%dT%H:%M:%S%z"), layer=LAYER, epsg=EPSG,
                                    features=feats)))
    part.rename(CACHE)


def num(v, unit="", hi=None, zero=False):
    """'3000', '29W', '4000K', 12, None -> float, or None for junk, 0 (unless zero) and anything over hi."""
    if v is None:
        return None
    m = re.fullmatch(rf"\s*(\d+(?:\.\d+)?)\s*{unit}\s*", str(v), re.I)
    if not m:
        return None
    f = float(m.group(1))
    return f if (f > 0 or zero) and (hi is None or f <= hi) else None


def fill(vals, keys, bit, inferred, stat):
    """Fill the Nones in vals from the known values sharing a key: keys[k] is a list of keys for light k, most
    specific first (None skips a level); the first key with at least 10 known values wins, else all lights."""
    groups = {}
    for v, ks in zip(vals, keys):
        if v is not None:
            for key in ks:
                groups.setdefault(key, []).append(v)
    known = {key: stat(vs) for key, vs in groups.items() if key is not None and len(vs) >= 10}
    overall = stat([v for v in vals if v is not None])
    out = np.empty(len(vals))
    for k, (v, ks) in enumerate(zip(vals, keys)):
        if v is None:
            v = next((known[key] for key in ks if key in known), overall)
            inferred[k] |= bit
        out[k] = v
    return out


def mode(vs):
    return Counter(vs).most_common(1)[0][0]


def main():
    if os.environ.get("REFRESH") or not CACHE.exists() or time.time() - CACHE.stat().st_mtime > MAX_AGE:
        fetch()
    cache = json.loads(CACHE.read_text())
    feats = cache["features"]
    n = len(feats)
    A = [f["a"] for f in feats]
    inferred = np.zeros(n, np.uint8)

    types = [(a["LuminaireType"] or "").strip().upper() for a in A]
    types = ["" if t in ("UNKNOWN",) else t for t in types]
    for k, t in enumerate(types):
        if not t:
            inferred[k] |= INF_TYPE
    by_type = [[t or None] for t in types]
    # no arm is a real 0, not a gap
    arm = fill([num(a["MastArmLength"], hi=MAX_ARM_FT, zero=True) for a in A], by_type, INF_ARM, inferred, np.median)
    # height: then by whether the lamp is on an arm, so post-tops of a type with no heights get post-top heights
    by_mount = [[t or None, "arm" if r > 0 else "post"] for t, r in zip(types, arm)]
    height = fill([num(a["LampHeight"], hi=MAX_HEIGHT_FT) for a in A], by_mount, INF_HEIGHT, inferred, np.median)
    arm, height = arm * FT, height * FT
    cct = fill([num(a["ColorTemp"], "K") for a in A], by_mount, INF_CCT, inferred, mode)
    lumen = fill([num(a["Lumen"]) for a in A], by_mount, INF_LUMEN, inferred, np.median)
    watts = fill([num(a["Watts"], "W") for a in A], by_mount, INF_WATTS, inferred, np.median)

    x = np.array([f["x"] for f in feats])
    y = np.array([f["y"] for f in feats])
    bearing = np.array([float(a["Rotation"] or 0) % 360 for a in A])
    b = np.radians(bearing)
    type_names = sorted(set(types))
    owners = [(a["Owner"] or "").strip().upper() for a in A]
    owner_names = sorted(set(owners))

    np.savez_compressed(
        OUT, x=x, y=y, lx=x + arm * np.sin(b), ly=y + arm * np.cos(b),
        bearing=bearing.astype(np.float32), arm_m=arm.astype(np.float32), height_m=height.astype(np.float32),
        cct=cct.astype(np.uint16), lumen=lumen.astype(np.uint32), watts=watts.astype(np.uint16),
        type=np.array([type_names.index(t) for t in types], np.uint8), types=np.array(type_names),
        owner=np.array([owner_names.index(o) for o in owners], np.uint8), owners=np.array(owner_names),
        inferred=inferred,
        asset_id=np.array([a["AssetID"] or "" for a in A]), fetched=cache["fetched"])

    print(f"{OUT}: {n} lights, fetched {cache['fetched']}")
    print(f"  x {x.min():.0f}..{x.max():.0f}  y {y.min():.0f}..{y.max():.0f} (EPSG:{EPSG})")
    for name, bit in (("type", INF_TYPE), ("arm", INF_ARM), ("height", INF_HEIGHT), ("cct", INF_CCT),
                      ("lumen", INF_LUMEN), ("watts", INF_WATTS)):
        print(f"  {name:6} filled in {np.count_nonzero(inferred & bit):6}")
    print("  cct", sorted(Counter(cct.astype(int)).items(), key=lambda kv: -kv[1])[:5])
    print("  types", Counter(types).most_common(6))


if __name__ == "__main__":
    main()
