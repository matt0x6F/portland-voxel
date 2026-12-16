"""Build stamps: what each stage of the citywide build was made from, so a change rebuilds only what it touches.

Every stage records, when it succeeds, a stamp: the hash of its code (its script and every module of scripts/ that
script imports, followed through their imports, plus the data files of scripts/ they name, e.g. part_parents.json),
its tracked inputs (the chunk's place in the city grid, a source file's fingerprint, an env var), and the tokens of
the upstream stages it read. Its own token changes each time it runs (or, for small outputs, is their content hash, so
a rerun that writes the same file changes nothing downstream). A stage is stale when any of that differs now; a stale
stage makes every stage that reads it stale in turn.

Chunk stages (data/chunks/<name>/stamps.json), in build order:
  osm       scripts/fetch_osm.sh (osm_pbf.py)    -> data/raw/osm_<name>.json
  lidar     scripts/fetch_lidar.py               -> data/raw/dsm_<name>.tif, dtm_<name>.tif
  ortho     scripts/fetch_ortho.py               -> data/raw/orto_<name>_r*c*.tif
  prep      scripts/prep.py       (lidar, ortho) -> data/prep_<name>.npz: ~1.3 GB, kept while its stamp holds
                                                    (KEEP_PREP, see build_city.sh), else made again when needed
  voxelize  scripts/voxelize.py   (osm, prep, lights) -> tiles, data/chunks/<name>/part.json, data/ground_<name>.npz
  places    scripts/places.py     (osm)          -> data/chunks/<name>/places.json
Citywide stages (data/chunks/stamps_city.json):
  lights    scripts/fetch_streetlights.py        -> data/raw/streetlights.npz, before the chunks (voxelize reads it)
  merge     scripts/merge_chunks.py   (every built chunk's voxelize, places) -> web/public/data/meta.json
  streets   scripts/streets.py        (every chunk's voxelize, lidar; the Oregon extract) -> streets.json
  transit   scripts/transit.py        (every chunk's voxelize, lidar; the extract, TriMet's GTFS) -> transit/
  climate   scripts/climate.py        (data/raw/climate/portland_daily.json) -> climate.json

Downloaded sources (the Oregon extract, TriMet's GTFS, PBOT's street lights) are pinned: build_city.sh fetches them
only when missing or asked (REFRESH), and their fingerprints are inputs, so a refresh rebuilds what reads them. A chunk's
OSM cut does not track the extract (a daily extract would rebuild the city every day): REBUILD=osm cuts it again.

usage (build_city.sh and build_chunk.sh call these; env: CHUNKS, REBUILD, KEEP_PREP):
  stamps.py plan             the plan, for people: which chunks run, from which stage, and why
  stamps.py todo-pre         citywide stages to run before the chunks (lights)
  stamps.py todo-chunks      chunks with anything to run, west and east alternating
  stamps.py todo-city        citywide stages to run now
  stamps.py stages CX,CY     the chunk's stages to run, in order
  stamps.py begin UNIT STAGE / record UNIT STAGE   around a stage (UNIT: CX,CY or city): what it was built from is
                             taken when it starts, so an edit made while it runs leaves it stale
  stamps.py adopt            stamp built chunks without stamps as made by the code now here (once, after a build
                             made before stamps existed)
  stamps.py prune-prep       delete prep npz files whose stamp no longer holds (all of them with KEEP_PREP=0)
"""
import ast
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
os.chdir(ROOT)
RAW, CHUNKS, WEB = Path("data/raw"), Path("data/chunks"), Path("web/public/data")
CITY_STAMPS = CHUNKS / "stamps_city.json"
PBF = RAW / "geofabrik/oregon-latest.osm.pbf"
GTFS = RAW / "gtfs/trimet.zip"
LIGHTS = RAW / "streetlights.npz"
DAILY = RAW / "climate/portland_daily.json"
PREP_GB = 1.3  # a chunk's prep npz, about

# stage: (entry script, deps as (unit, stage), unit "" = the same chunk, "city" = citywide; or "*" = every built chunk)
CHUNK_STAGES = {
    "osm": ("fetch_osm.sh", []),
    "lidar": ("fetch_lidar.py", []),
    "ortho": ("fetch_ortho.py", []),
    "prep": ("prep.py", [("", "lidar"), ("", "ortho")]),
    "voxelize": ("voxelize.py", [("", "osm"), ("", "prep"), ("city", "lights")]),
    "places": ("places.py", [("", "osm")]),
}
CITY_STAGES = {
    "lights": ("fetch_streetlights.py", []),
    "merge": ("merge_chunks.py", [("*", "voxelize"), ("*", "places")]),
    "streets": ("streets.py", [("*", "voxelize"), ("*", "lidar")]),
    "transit": ("transit.py", [("*", "voxelize"), ("*", "lidar")]),
    "climate": ("climate.py", []),
}
TRANSIENT = {"prep"}  # outputs that may be deleted: made again only when a stage that reads them runs
CONTENT_TOKEN = {"osm", "places", "lights"}  # small outputs: the token is their hash


def sha(b):
    return hashlib.sha256(b).hexdigest()[:12]


def fingerprint(p):
    """A source file's identity: its hash, or size and mtime past 64 MB (the Oregon extract), None if missing."""
    p = Path(p)
    if not p.exists():
        return None
    st = p.stat()
    return sha(p.read_bytes()) if st.st_size < 64 << 20 else f"{st.st_size}:{int(st.st_mtime)}"


# --- code: a script and what it pulls in from scripts/ ---------------------------------------------------------------

_DATA_FILES = None


def local_deps(path):
    """scripts/ files that `path` reads as code: the modules it imports (even inside functions), the scripts a shell
    script runs, and the data files of scripts/ it names (part_parents.json, window_counts.json)."""
    global _DATA_FILES
    if _DATA_FILES is None:
        _DATA_FILES = [p for p in SCRIPTS.iterdir() if p.is_file() and p.suffix not in (".py", ".sh", ".pyc")]
    src = path.read_text()
    names = set()
    if path.suffix == ".py":
        for node in ast.walk(ast.parse(src)):
            if isinstance(node, ast.Import):
                names |= {a.name.split(".")[0] for a in node.names}
            elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
                names.add(node.module.split(".")[0])
        out = {SCRIPTS / f"{n}.py" for n in names}
    else:  # shell: scripts it runs, and modules its inline python imports
        out = {SCRIPTS / m for m in re.findall(r"scripts/(\w+\.(?:py|sh))", src)}
        out |= {SCRIPTS / f"{m}.py" for m in re.findall(r"\b(?:from|import) (\w+)", src)}
    out = {p for p in out if p.exists() and p != path}
    return out | {p for p in _DATA_FILES if p.name in src}


_CODE = {}


def code(entry):
    """{path: hash} over the entry script and everything it reads from scripts/, transitively."""
    if entry not in _CODE:
        seen, todo = set(), [SCRIPTS / entry]
        while todo:
            p = todo.pop()
            if p in seen:
                continue
            seen.add(p)
            if p.suffix in (".py", ".sh"):
                todo += local_deps(p)
        _CODE[entry] = {str(p.relative_to(ROOT)): sha(p.read_bytes()) for p in sorted(seen)}
    return _CODE[entry]


# --- the grid, units, outputs, inputs --------------------------------------------------------------------------------

GRID = json.loads((RAW / "city_grid.json").read_text())
ALL_CHUNKS = sorted((c for c in GRID["chunks"] if c["land"] > 0), key=lambda c: (c["cx"], c["cy"]))
NAME = {f"{c['cx']},{c['cy']}": f"c{c['cx']}_{c['cy']}" for c in ALL_CHUNKS}


def unit_name(unit):
    return "city" if unit == "city" else NAME[unit]


def stamps_file(unit):
    return CITY_STAMPS if unit == "city" else CHUNKS / NAME[unit] / "stamps.json"


_STAMPS = {}


def stamps(unit):
    if unit not in _STAMPS:
        f = stamps_file(unit)
        _STAMPS[unit] = json.loads(f.read_text()) if f.exists() else {}
    return _STAMPS[unit]


def save(unit, data):
    f = stamps_file(unit)
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_name(f".{f.name}.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=1, sort_keys=True))
    os.replace(tmp, f)
    _STAMPS[unit] = data


def outputs(unit, stage):
    if unit == "city":
        return {"lights": [LIGHTS], "merge": [WEB / "meta.json"], "streets": [WEB / "streets.json"],
                "transit": [WEB / "transit/index.json"], "climate": [WEB / "climate.json"]}[stage]
    n = NAME[unit]
    return {"osm": [RAW / f"osm_{n}.json"], "lidar": [RAW / f"dsm_{n}.tif", RAW / f"dtm_{n}.tif"],
            "ortho": sorted(RAW.glob(f"orto_{n}_r*c*.tif")) or [RAW / f"orto_{n}_r0c0.tif"],
            "prep": [Path(f"data/prep_{n}.npz")], "voxelize": [CHUNKS / n / "part.json", Path(f"data/ground_{n}.npz")],
            "places": [CHUNKS / n / "places.json"]}[stage]


def missing(unit, stage):
    return [str(p) for p in outputs(unit, stage) if not p.exists()]


def inputs(unit, stage):
    """Tracked inputs other than code and upstream stages."""
    lidar = os.environ.get("LIDAR", "2014")
    if unit != "city":
        cx, cy = (int(v) for v in unit.split(","))
        entry = next(c for c in GRID["chunks"] if (c["cx"], c["cy"]) == (cx, cy))
        where = sha(json.dumps([entry, {k: v for k, v in GRID.items() if k != "chunks"}], sort_keys=True).encode())
        return {"osm": {"grid": where}, "lidar": {"grid": where, "LIDAR": lidar}, "ortho": {"grid": where},
                "prep": {"grid": where}, "voxelize": {"grid": where, "LIDAR": lidar}, "places": {"grid": where}}[stage]
    grid = fingerprint(RAW / "city_grid.json")
    return {"lights": {}, "merge": {"grid": grid}, "streets": {"grid": grid, "pbf": fingerprint(PBF)},
            "transit": {"grid": grid, "pbf": fingerprint(PBF), "gtfs": fingerprint(GTFS)},
            "climate": {"daily": fingerprint(DAILY)}}[stage]


def stage_def(unit, stage):
    return (CITY_STAGES if unit == "city" else CHUNK_STAGES)[stage]


def built_chunks():
    """Chunks merge_chunks.py would join: those with a part.json."""
    return [u for u, n in NAME.items() if (CHUNKS / n / "part.json").exists()]


def dep_units(unit, stage, chunks_built):
    out = []
    for du, ds in stage_def(unit, stage)[1]:
        if du == "*":
            out += [(u, ds) for u in chunks_built]
        else:
            out.append((unit if du == "" else du, ds))
    return out


def dep_key(unit, du, ds):
    return ds if du == unit else f"{unit_name(du)}/{ds}"


def token(unit, stage):
    r = stamps(unit).get(stage)
    return r and r["token"]


# --- what to run ------------------------------------------------------------------------------------------------------

def forced():
    v = os.environ.get("REBUILD", "").strip().lower()
    if v in ("", "0", "no"):
        return set()
    if v in ("1", "all", "yes"):
        return set(CHUNK_STAGES) | set(CITY_STAGES)
    names = set(re.split(r"[,\s]+", v)) - {""}
    bad = names - set(CHUNK_STAGES) - set(CITY_STAGES)
    if bad:
        sys.exit(f"REBUILD: no stage {', '.join(sorted(bad))} (stages: {', '.join([*CHUNK_STAGES, *CITY_STAGES])}; "
                 "or REBUILD=1 for all)")
    return names


def selected():
    """Units CHUNKS names (all chunks with land by default)."""
    v = os.environ.get("CHUNKS", "").split()
    if not v:
        return list(NAME)
    bad = [u for u in v if u not in NAME]
    if bad:
        sys.exit(f"CHUNKS: {' '.join(bad)} not in the city grid (chunks with land: {' '.join(NAME)})")
    return v


def refresh(source):
    v = os.environ.get("REFRESH", "").strip().lower()
    return source in re.split(r"[,\s]+", v) or v in ("1", "all")


def why_stale(unit, stage, running, chunks_built, force):
    """Why `stage` of `unit` must run (a short reason), or None. `running`: {(unit, stage)} already set to run."""
    if stage in force:
        return f"REBUILD={os.environ['REBUILD']}"
    if stage == "lights" and refresh("lights"):
        return f"REFRESH={os.environ['REFRESH']}"
    rec = stamps(unit).get(stage)
    if rec is None:
        if unit != "city" and (CHUNKS / NAME[unit] / "part.json").exists() and (stage in TRANSIENT or not missing(unit, stage)):
            return "built before stamps; ADOPT=1 stamps it as built by this code"
        return "not built"
    now = code(stage_def(unit, stage)[0])
    changed = sorted(Path(f).name for f in set(now) | set(rec["code"]) if now.get(f) != rec["code"].get(f))
    if changed:
        return "code changed: " + ", ".join(changed)
    inp = inputs(unit, stage)
    changed = sorted(k for k in set(inp) | set(rec["inputs"]) if inp.get(k) != rec["inputs"].get(k))
    if changed:
        return "input changed: " + ", ".join(changed)
    deps = dep_units(unit, stage, chunks_built)
    runs = [dep_key(unit, du, ds) for du, ds in deps if (du, ds) in running]
    if runs:
        return "re-runs after " + short(runs)
    keys = {dep_key(unit, du, ds): token(du, ds) for du, ds in deps}
    changed = sorted(k for k in set(keys) | set(rec["deps"]) if keys.get(k) != rec["deps"].get(k))
    if changed:
        return "rebuilt since: " + short(changed)
    if stage not in TRANSIENT and missing(unit, stage):
        return "output missing: " + ", ".join(missing(unit, stage))
    return None


def short(keys):
    """Dep keys for people: 'c1_2/voxelize, c1_3/voxelize, ...' as 'voxelize of 38 chunks'."""
    by = {}
    for k in keys:
        u, _, s = k.rpartition("/")
        by.setdefault(s, []).append(u)
    out = []
    for s, us in by.items():
        if len(us) > 3:
            out.append(f"{s} of {len(us)} chunks")
        else:
            out += [f"{u}/{s}" if u else s for u in us]
    return ", ".join(out)


def plan_chunk(unit, running, chunks_built, force):
    """[(stage, reason)] to run for one chunk, in order. Adds them to `running`."""
    todo = []
    for stage in CHUNK_STAGES:
        r = why_stale(unit, stage, running, chunks_built, force)
        if r:
            todo.append((stage, r))
            running.add((unit, stage))
    # a deleted prep npz is made again only for a voxelize that runs
    for stage, (_, deps) in CHUNK_STAGES.items():
        if (unit, stage) in running:
            for du, ds in deps:
                if du == "" and ds in TRANSIENT and (unit, ds) not in running and missing(unit, ds):
                    todo.append((ds, f"npz deleted, made again for {stage}"))
                    running.add((unit, ds))
    order = list(CHUNK_STAGES)
    return sorted(todo, key=lambda t: order.index(t[0]))


def plan_all():
    """(city_pre, {unit: [(stage, reason)]}, city_post): the whole plan, as of now."""
    force, running = forced(), set()
    built = built_chunks()
    pre = []
    r = why_stale("city", "lights", running, built, force)
    if r:  # not in `running`: chunks follow it only if the lights it writes differ (its token is their hash)
        pre.append(("lights", r))
    chunks = {}
    for u in selected():
        t = plan_chunk(u, running, built, force)
        if t:
            chunks[u] = t
    after = sorted(set(built) | set(chunks), key=list(NAME).index)
    post = []
    for stage in list(CITY_STAGES)[1:]:
        r = why_stale("city", stage, running, after, force)
        if r:
            post.append((stage, r))
            running.add(("city", stage))
    return pre, chunks, post


def ordered(units):
    """West and east alternate, so a tall West Hills chunk builds beside a flat eastern one, not another hill."""
    cs = sorted(units, key=lambda u: tuple(int(v) for v in u.split(",")))
    return [cs[i // 2] if i % 2 == 0 else cs[-1 - i // 2] for i in range(len(cs))]


def prep_files():
    return sorted(Path("data").glob("prep_c*_*.npz"))


def keep_prep():
    return os.environ.get("KEEP_PREP", "1") not in ("0", "", "no")


def causes(todo):
    """Why a chunk runs, for people: each stage's own reason, not the ones that only follow an upstream rerun."""
    out, seen = [], set()
    for s, r in todo:
        if not r.startswith("re-runs after") and r not in seen:
            seen.add(r)
            out.append(f"{s} {r}")
    return "; ".join(out)


def cmd_plan():
    pre, chunks, post = plan_all()
    force = os.environ.get("REBUILD")
    print(f"plan{f' (REBUILD={force})' if force else ''}{' (CHUNKS=' + os.environ['CHUNKS'] + ')' if os.environ.get('CHUNKS') else ''}:")
    for s, r in pre:
        print(f"  city {s}: {r}" + ("  (then every chunk's voxelize, if the street lights it writes differ)"
                                     if s == "lights" else ""))
    if not chunks:
        print("  chunks: all current")
    else:
        # chunks that run the same stages for the same first reason, together
        groups = {}
        for u, t in chunks.items():
            groups.setdefault((tuple(s for s, _ in t), causes(t)), []).append(NAME[u])
        n = len(chunks)
        jobs = os.environ.get("JOBS", "2")
        print(f"  {n} chunk{'s' * (n > 1)} to build, {jobs} at a time:")
        for (stages, reason), names in sorted(groups.items(), key=lambda g: -len(g[1])):
            print(f"    {len(names)} from {stages[0]}: {reason}")
            print(f"      runs {' '.join(stages)}: {' '.join(names)}")
        current = len(selected()) - n
        if current:
            print(f"  {current} chunk{'s' * (current > 1)} current")
    for s, r in post:
        print(f"  city {s}: {r}")
    current = [s for s in list(CITY_STAGES)[1:] if s not in dict(post)]
    if current:
        print(f"  city current: {' '.join(current)}")
    files = prep_files()
    gb = sum(p.stat().st_size for p in files) / 1e9
    print(f"  prep npz kept: {len(files)}, {gb:.1f} GB on disk ({'KEEP_PREP=1: kept while its stamp holds, ~' if keep_prep() else 'KEEP_PREP=0: deleted after each chunk; all would be ~'}"
          f"{PREP_GB * len(NAME):.0f} GB for {len(NAME)} chunks)")
    for name, p, days in (("Oregon extract", PBF, 1), ("TriMet GTFS", GTFS, 7)):
        if p.exists():
            age = (time.time() - p.stat().st_mtime) / 86400
            if age > days:
                print(f"  note: {name} is {age:.0f} days old (REFRESH={'osm' if p == PBF else 'gtfs'} fetches it again)")
    if not (pre or chunks or post):
        print("nothing to do")


def cmd_todo_pre():
    pre, _, _ = plan_all()
    print(" ".join(s for s, _ in pre))


def cmd_todo_chunks():
    _, chunks, _ = plan_all()
    print(" ".join(ordered(chunks)))


def cmd_todo_city():
    _, _, post = plan_all()
    print(" ".join(s for s, _ in post))


def cmd_stages(unit):
    force, running = forced(), set()
    t = plan_chunk(unit, running, built_chunks(), force)
    for s, r in t:
        print(f"{s}: {r}", file=sys.stderr)
    print(" ".join(s for s, _ in t))


def snapshot(unit, stage):
    return dict(code=code(stage_def(unit, stage)[0]), inputs=inputs(unit, stage),
                at=time.strftime("%Y-%m-%dT%H:%M:%S"))


def cmd_begin(unit, stage):
    f = CHUNKS / ("" if unit == "city" else NAME[unit]) / f".pending_{stage}.json"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(snapshot(unit, stage)))


def record(unit, stage, snap):
    deps = dep_units(unit, stage, built_chunks())
    rec = dict(snap, deps={dep_key(unit, du, ds): token(du, ds) for du, ds in deps})
    if stage in CONTENT_TOKEN and not missing(unit, stage):
        rec["token"] = sha(b"".join(p.read_bytes() for p in outputs(unit, stage)))
    else:
        rec["token"] = sha(f"{unit} {stage} {time.time()} {os.getpid()}".encode())
    data = dict(stamps(unit))
    data[stage] = rec
    save(unit, data)


def cmd_record(unit, stage):
    f = CHUNKS / ("" if unit == "city" else NAME[unit]) / f".pending_{stage}.json"
    snap = json.loads(f.read_text()) if f.exists() else snapshot(unit, stage)
    record(unit, stage, snap)
    f.unlink(missing_ok=True)


def cmd_adopt():
    """Stamp what is built and has no stamp as built by this code. Outputs must exist (prep's may be deleted)."""
    n = 0
    if "lights" not in stamps("city") and not missing("city", "lights"):
        record("city", "lights", snapshot("city", "lights"))
    for u in built_chunks():
        done = []
        for stage in CHUNK_STAGES:
            if stage in stamps(u):
                continue
            if stage not in TRANSIENT and missing(u, stage):
                print(f"adopt {NAME[u]}: {stage} has no output ({', '.join(missing(u, stage))}): left unstamped")
                continue
            record(u, stage, snapshot(u, stage))
            done.append(stage)
        if done:
            n += 1
    for stage in list(CITY_STAGES)[1:]:
        if stage not in stamps("city") and not missing("city", stage):
            record("city", stage, snapshot("city", stage))
    print(f"adopt: stamped {n} chunk{'s' * (n != 1)} as built by the code in {ROOT.name} now; "
          "if they were built by other code, REBUILD the stages that differ")


def cmd_prune_prep():
    """Delete prep npz files that no longer match their stamp (or all of them, with KEEP_PREP=0)."""
    freed = 0
    by_name = {v: k for k, v in NAME.items()}
    for p in prep_files():
        u = by_name.get(p.stem[len("prep_"):])
        rec = u and stamps(u).get("prep")
        stale = not keep_prep() or not rec or why_stale(u, "prep", set(), [], set()) is not None
        if stale:
            freed += p.stat().st_size
            p.unlink()
            print(f"prep: deleted {p} ({'KEEP_PREP=0' if not keep_prep() else 'its stamp no longer holds'})")
    if freed:
        print(f"prep: freed {freed / 1e9:.1f} GB")


if __name__ == "__main__":
    a = sys.argv[1:]
    {"plan": cmd_plan, "todo-pre": cmd_todo_pre, "todo-chunks": cmd_todo_chunks, "todo-city": cmd_todo_city, "stages": cmd_stages,
     "begin": cmd_begin, "record": cmd_record, "adopt": cmd_adopt, "prune-prep": cmd_prune_prep}[a[0]](*a[1:])
