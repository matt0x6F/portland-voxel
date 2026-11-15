"""Quadtree of streamable voxel tiles for the viewer (web/src/stream.ts).

Level s in (1, 2, 4, 8) has cells of s x s x s metres; every node holds N x N cells (N = 128, so a node spans
128 * s metres) plus a 1-cell apron on each side for face culling and AO at the node edge.

Node file  tiles/{s}/{nx}_{ny}.bin, gzip of:
  counts  uint16[(N+2)^2]   runs per column (apron included, row-major, row = south)
  ground  uint8 [(N+2)^2]   ground level in metres (z of the first free voxel at level 1), for the facade shader
  runs    uint16[3 * sum]   (z0, len, palette) per run, z in cells of the level, bottom -> top
  detail  uint16[4 * n]     (x, y, z, palette) 1 m voxels in metres from the node's corner (levels 2 and 4)

Foliage at level 1 is its own file, loaded after every building (web/src/city.ts): tiles/1f/{nx}_{ny}.bin, the same
format, holding only trees, trunks and grass (`fol_ids`, `grass_ids`); in tiles/1/ trees and trunks are left out and
grass is bare earth (`bare_id`), the surface the grass is then drawn on.

Coarser levels (s > 1): a cell is solid when at least a quarter (a third at s = 2) of its block is; its colour
is the topmost voxel in the block, so roofs stay roofs and the street stays paving when seen from above.
Thin things (spires, masts, cable stays, parapets, street lamps: one voxel across) would vanish in a coarse block or
swell to its size (an 8 m lamp-coloured cube per lamp), a visible jump when the viewer swaps levels: where their block
is empty they ride along as `detail`, 1 m voxels at true size (levels 2 and 4; at 8 m cells a 1 m line is under half a
pixel). Clock faces colour their whole block.
"""
import gzip

import numpy as np
from scipy import ndimage

N = 128
LEVELS = (1, 2, 4, 8)


def downsample(vol, s, face_ids=(), need=None):
    H, D, W = vol.shape
    Hs, Ds, Ws = -(-H // s), -(-D // s), -(-W // s)
    out = np.zeros((Hs, Ds, Ws), np.uint16)
    need = need or (max(2, (s ** 3 * 3) // 8) if s == 2 else s ** 3 // 4)
    band = max(1, 256 // s)  # block rows per pass: bounded memory on the 4 x 3 km volume
    for rb in range(0, Ds, band):
        r0, r1 = rb * s, min((rb + band) * s, D)
        sub = vol[:, r0:r1, :]
        pad = ((0, Hs * s - H), (0, (-(r1 - r0)) % s), (0, Ws * s - W))
        sub = np.pad(sub, pad)
        hb, db, wb = sub.shape[0] // s, sub.shape[1] // s, sub.shape[2] // s
        blk = sub.reshape(hb, s, db, s, wb, s)
        occ = (blk != 0).sum((1, 3, 5), dtype=np.int32)
        # colour: the topmost non-empty voxel in the block (scan the s layers from the top)
        col = np.zeros((hb, db, wb), np.uint16)
        for dz in range(s - 1, -1, -1):
            layer = blk[:, dz]  # (hb, db, s, wb, s)
            for dy in range(s):
                for dx in range(s):
                    v = layer[:, :, dy, :, dx]
                    col = np.where((col == 0) & (v != 0), v, col)
        res = np.where(occ >= need, col, 0)
        # a thin surface (ground or roof in the block's bottom layer) is too sparse to keep its own block, which
        # left the block below showing what lies under it (brown soil along the plazas): that block wears it instead
        up = np.zeros_like(col)
        up[:-1] = np.where(res[1:] == 0, col[1:], 0)
        res = np.where((res != 0) & (up != 0), up, res)
        if len(face_ids):  # markings on a wall (the PKiN clock faces) colour the whole block, not just its top voxel
            fv = blk.max((1, 3, 5), where=np.isin(blk, face_ids), initial=0)
            res = np.where((res != 0) & (fv > 0), fv, res)
        out[:, rb:rb + db, :] = res
    return out


def column_runs(vol_win):
    """vol_win (H, R, C) -> counts (R*C,), runs (n, 3) bottom -> top, row-major columns."""
    H = vol_win.shape[0]
    cols = vol_win.reshape(H, -1).T
    n = cols.shape[0]
    b = np.zeros((n, H + 1), bool)
    b[:, 0] = True
    b[:, 1:H] = cols[:, 1:] != cols[:, :-1]
    b[:, H] = True
    fi = np.flatnonzero(b)
    ci, zi = fi // (H + 1), fi % (H + 1)
    same = ci[:-1] == ci[1:]
    s_ci, s_z0, s_z1 = ci[:-1][same], zi[:-1][same], zi[1:][same]
    val = cols[s_ci, s_z0]
    k = val != 0
    s_ci, s_z0, s_z1, val = s_ci[k], s_z0[k], s_z1[k], val[k]
    counts = np.bincount(s_ci, minlength=n)
    return counts.astype(np.uint16), np.stack([s_z0, s_z1 - s_z0, val], 1).astype(np.uint16)


def thin_voxels(vol, skip_ids, keep_ids, note, most=9, band=96):
    """Voxels of thin things -- spires, poles, cable stays: lines one voxel across -- found in 3D: at most `most` of
    the 27 voxels around them are solid (a roof edge has 12 or more), and all of `keep_ids` (lamp heads). Foliage and
    trunks (`skip_ids`) excepted: the canopy is drawn by the coarse tiles anyway. -> (z, r, c, palette) arrays."""
    H, D, W = vol.shape
    skip = np.zeros(65536, bool); skip[list(skip_ids)] = True
    keep = np.zeros(65536, bool); keep[list(keep_ids)] = True
    out = [[], [], [], []]
    for r0 in range(0, D, band):
        a, b = max(r0 - 1, 0), min(r0 + band + 1, D)
        sub = vol[:, a:b]
        solid = ((sub != 0) & ~skip[sub]).astype(np.uint8)
        p = np.pad(solid, 1)
        cnt = p[:-2] + p[1:-1] + p[2:]                          # along z
        cnt = cnt[:, :-2] + cnt[:, 1:-1] + cnt[:, 2:]           # along rows
        cnt = cnt[:, :, :-2] + cnt[:, :, 1:-1] + cnt[:, :, 2:]  # along columns
        thin = ((solid == 1) & (cnt <= most)) | keep[sub]
        thin[:, :r0 - a] = False; thin[:, r0 - a + band:] = False  # the halo rows belong to the next band
        z, r, c = np.nonzero(thin)
        out[0].append(z); out[1].append(r + a); out[2].append(c); out[3].append(sub[z, r, c])
    z, r, c, v = (np.concatenate(x) for x in out)
    note(f"thin structures: {len(z)} voxels one voxel across")
    return z.astype(np.int64), r.astype(np.int64), c.astype(np.int64), v.astype(np.uint16)


def export(vol, g, out, note, keep_ids=(), skip_ids=(), face_ids=(), fol_ids=(), grass_ids=(), bare_id=0):
    """vol (H, D, W) level-1 voxels, g (D, W) ground level -> node files; returns the manifest for meta.json."""
    D, W = g.shape
    info = dict(N=N, levels=[], bytes=0)
    tz, tr, tc, tv = thin_voxels(vol, skip_ids, keep_ids, note)
    for s in LEVELS:
        vs = vol if s == 1 else downsample(vol, s, np.array(sorted(face_ids), np.uint16))
        gs = g if s == 1 else g[::s, ::s]  # ground metres at the block's corner column (shader only)
        Hs, Ds, Ws = vs.shape
        nx, ny = -(-Ws // N), -(-Ds // N)
        (out / str(s)).mkdir(parents=True, exist_ok=True)
        split = s == 1 and len(fol_ids)
        if split:
            (out / "1f").mkdir(parents=True, exist_ok=True)
            is_fol = np.zeros(65536, bool); is_fol[list(fol_ids)] = True; is_fol[list(grass_ids)] = True
            is_grass = np.zeros(65536, bool); is_grass[list(grass_ids)] = True
        tot, nruns, ndet, ftot = 0, 0, 0, 0
        if 1 < s < 8:  # thin voxels whose coarse block is empty (at 8 m cells a 1 m pole is under half a pixel)
            lost = vs[tz // s, tr // s, tc // s] == 0
            dz, dr, dc, dv = tz[lost], tr[lost], tc[lost], tv[lost]
            dnode = (dr // s // N) * nx + dc // s // N
        for ty in range(ny):
            for tx in range(nx):
                r0, c0 = ty * N - 1, tx * N - 1
                win = np.zeros((Hs, N + 2, N + 2), np.uint16)
                gw = np.zeros((N + 2, N + 2), np.uint8)
                rr0, rr1, cc0, cc1 = max(r0, 0), min(r0 + N + 2, Ds), max(c0, 0), min(c0 + N + 2, Ws)
                if rr0 < rr1 and cc0 < cc1:
                    win[:, rr0 - r0:rr1 - r0, cc0 - c0:cc1 - c0] = vs[:, rr0:rr1, cc0:cc1]
                    gw[rr0 - r0:rr1 - r0, cc0 - c0:cc1 - c0] = np.clip(gs[rr0:rr1, cc0:cc1], 0, 255)
                top = int(np.nonzero(win.reshape(Hs, -1).any(1))[0].max()) + 1 if win.any() else 1
                win = win[:top]
                if split:
                    f = is_fol[win]
                    fol = np.where(f, win, 0).astype(np.uint16)
                    win = np.where(f, np.where(is_grass[win], bare_id, 0), win).astype(np.uint16)
                    fc, fr = column_runs(fol)
                    with gzip.GzipFile(out / "1f" / f"{tx}_{ty}.bin", "wb", compresslevel=9, mtime=0) as fh:
                        fh.write(fc.tobytes() + gw.tobytes() + fr.tobytes())
                    ftot += (out / "1f" / f"{tx}_{ty}.bin").stat().st_size
                counts, runs = column_runs(win)
                blob = counts.tobytes() + gw.tobytes() + runs.tobytes()
                if 1 < s < 8:
                    k = dnode == ty * nx + tx
                    det = np.stack([dc[k] - tx * N * s, dr[k] - ty * N * s, dz[k], dv[k]], 1).astype(np.uint16)
                    blob += det.tobytes(); ndet += len(det)
                with gzip.GzipFile(out / str(s) / f"{tx}_{ty}.bin", "wb", compresslevel=9, mtime=0) as fh:  # mtime 0: rebuilds of unchanged nodes stay byte-identical
                    fh.write(blob)
                tot += (out / str(s) / f"{tx}_{ty}.bin").stat().st_size
                nruns += len(runs)
        info["levels"].append(dict(s=s, nx=nx, ny=ny))
        info["bytes"] += tot
        note(f"tiles level {s}: {nx}x{ny} nodes, {nruns} runs, {ndet} detail voxels, {tot / 2 ** 20:.1f} MB gz"
             + (f", foliage {ftot / 2 ** 20:.1f} MB gz" if split else ""))
        del vs
    return info


def export_chunk(vol, g, out, core, origin, dz, note, keep_ids=(), skip_ids=(), face_ids=(), fol_ids=(), grass_ids=(),
                 bare_id=0):
    """The nodes (every level) over one chunk's core, named by their index in the city grid (scripts/city_grid.py).

    core = (r0, c0, rows, cols): the core in the chunk's window (the window is the core plus a margin, so each node's
    1-cell apron holds the neighbouring chunk's real voxels and the seams cull and shade like any other node edge).
    origin = (gy, gx): the core's corner in city metres, a multiple of the coarsest node span.
    dz: the chunk's base above the city's, a multiple of 8 m, added to every z -- one vertical datum for all chunks,
    while each chunk's volume only spans its own heights; the coarse levels' z-blocks stay aligned across chunks.
    Returns the levels' node counts over the core, for the merge (scripts/merge_chunks.py)."""
    H, D, W = vol.shape
    R0, C0, NR, NC = core
    gy, gx = origin
    big = N * max(LEVELS)
    assert dz % max(LEVELS) == 0 and gy % big == 0 and gx % big == 0 and NR % big == 0 and NC % big == 0, \
        (dz, origin, core)
    assert R0 >= max(LEVELS) and C0 >= max(LEVELS) and R0 + NR + max(LEVELS) <= D and C0 + NC + max(LEVELS) <= W, \
        "the margin must hold every level's apron"
    face = np.array(sorted(face_ids), np.uint16)
    fol = np.zeros(65536, bool); fol[list(fol_ids)] = True; fol[list(grass_ids)] = True
    grass = np.zeros(65536, bool); grass[list(grass_ids)] = True
    info = dict(N=N, levels=[], bytes=0)
    for s in LEVELS:
        span = N * s
        (out / str(s)).mkdir(parents=True, exist_ok=True)
        if s == 1 and len(fol_ids):
            (out / "1f").mkdir(parents=True, exist_ok=True)
        tot = nruns = ndet = 0
        for ky in range(NR // span):
            for kx in range(NC // span):
                a, c = R0 + ky * span - s, C0 + kx * span - s  # 1 m window: the node and its one-cell apron
                ty, tx = gy // span + ky, gx // span + kx      # the node's index in the city grid
                w1 = vol[:, a:a + span + 2 * s, c:c + span + 2 * s]
                win = w1 if s == 1 else downsample(w1, s, face)
                gw = np.clip(g[a:a + span + 2 * s:s, c:c + span + 2 * s:s].astype(np.int32) + dz, 0, 255).astype(np.uint8)
                Hs = win.shape[0]
                top = int(np.nonzero(win.reshape(Hs, -1).any(1))[0].max()) + 1 if win.any() else 1
                win = win[:top]
                if s == 1 and len(fol_ids):
                    f = fol[win]
                    fv = np.where(f, win, 0).astype(np.uint16)
                    win = np.where(f, np.where(grass[win], bare_id, 0), win).astype(np.uint16)
                    fc, fr = column_runs(fv)
                    fr[:, 0] += dz
                    with gzip.GzipFile(out / "1f" / f"{tx}_{ty}.bin", "wb", compresslevel=9, mtime=0) as fh:
                        fh.write(fc.tobytes() + gw.tobytes() + fr.tobytes())
                    tot += (out / "1f" / f"{tx}_{ty}.bin").stat().st_size
                counts, runs = column_runs(win)
                runs[:, 0] += dz // s
                blob = counts.tobytes() + gw.tobytes() + runs.tobytes()
                if 1 < s < 8:
                    tz, tr, tc, tv = thin_voxels(np.ascontiguousarray(w1), skip_ids, keep_ids, lambda *x: None)
                    k = (tr >= s) & (tr < s + span) & (tc >= s) & (tc < s + span)
                    tz, tr, tc, tv = tz[k], tr[k], tc[k], tv[k]
                    lost = win[np.minimum(tz // s, win.shape[0] - 1), tr // s, tc // s] == 0 if len(tz) else k[:0]
                    lost |= (tz // s) >= win.shape[0]
                    det = np.stack([tc[lost] - s, tr[lost] - s, tz[lost] + dz, tv[lost]], 1).astype(np.uint16)
                    blob += det.tobytes()
                    ndet += len(det)
                with gzip.GzipFile(out / str(s) / f"{tx}_{ty}.bin", "wb", compresslevel=9, mtime=0) as fh:
                    fh.write(blob)
                tot += (out / str(s) / f"{tx}_{ty}.bin").stat().st_size
                nruns += len(runs)
        info["levels"].append(dict(s=s, nx=NC // span, ny=NR // span))
        info["bytes"] += tot
        note(f"chunk tiles level {s}: {NC // span}x{NR // span} nodes, {nruns} runs, {ndet} detail voxels, "
             f"{tot / 2 ** 20:.1f} MB gz")
    return info


def export_region(vol, g, out, box, note, keep_ids=(), skip_ids=(), face_ids=(), fol_ids=(), grass_ids=(), bare_id=0):
    """Rewrite only the nodes (every level) over box = (r0, r1, c0, c1) of the 1 m grid, from the same volume the
    full export would see (scripts/patch.py); each node is built from its own 1 m window, so the result matches
    export() except thin-voxel detail exactly at a window's edge."""
    H, D, W = vol.shape
    R0, R1, C0, C1 = box
    face = np.array(sorted(face_ids), np.uint16)
    fol = np.zeros(65536, bool); fol[list(fol_ids)] = True; fol[list(grass_ids)] = True
    grass = np.zeros(65536, bool); grass[list(grass_ids)] = True
    n = 0
    for s in LEVELS:
        span = N * s
        for ty in range(max(R0 - s, 0) // span, min(R1 + s, D - 1) // span + 1):
            for tx in range(max(C0 - s, 0) // span, min(C1 + s, W - 1) // span + 1):
                a, c = ty * span - s, tx * span - s  # 1 m window: the node and its one-cell apron, aligned to s
                w1 = np.zeros((H, span + 2 * s, span + 2 * s), np.uint16)
                g1 = np.zeros((span + 2 * s, span + 2 * s), g.dtype)
                ra, rb, ca, cb = max(a, 0), min(a + span + 2 * s, D), max(c, 0), min(c + span + 2 * s, W)
                w1[:, ra - a:rb - a, ca - c:cb - c] = vol[:, ra:rb, ca:cb]
                g1[ra - a:rb - a, ca - c:cb - c] = g[ra:rb, ca:cb]
                win = w1 if s == 1 else downsample(w1, s, face)
                gw = np.clip(g1[::s, ::s], 0, 255).astype(np.uint8)
                Hs = win.shape[0]
                top = int(np.nonzero(win.reshape(Hs, -1).any(1))[0].max()) + 1 if win.any() else 1
                win = win[:top]
                if s == 1 and len(fol_ids):
                    f = fol[win]
                    fv = np.where(f, win, 0).astype(np.uint16)
                    win = np.where(f, np.where(grass[win], bare_id, 0), win).astype(np.uint16)
                    fc, fr = column_runs(fv)
                    with gzip.GzipFile(out / "1f" / f"{tx}_{ty}.bin", "wb", compresslevel=9, mtime=0) as fh:
                        fh.write(fc.tobytes() + gw.tobytes() + fr.tobytes())
                counts, runs = column_runs(win)
                blob = counts.tobytes() + gw.tobytes() + runs.tobytes()
                if 1 < s < 8:
                    tz, tr, tc, tv = thin_voxels(w1, skip_ids, keep_ids, lambda *x: None)
                    full = downsample(w1, s, face)
                    k = (tr >= s) & (tr < s + span) & (tc >= s) & (tc < s + span)
                    tz, tr, tc, tv = tz[k], tr[k], tc[k], tv[k]
                    lost = full[tz // s, tr // s, tc // s] == 0
                    det = np.stack([tc[lost] - s, tr[lost] - s, tz[lost], tv[lost]], 1).astype(np.uint16)
                    blob += det.tobytes()
                with gzip.GzipFile(out / str(s) / f"{tx}_{ty}.bin", "wb", compresslevel=9, mtime=0) as fh:
                    fh.write(blob)
                n += 1
    note(f"tiles: {n} nodes rewritten over rows {R0}-{R1}, cols {C0}-{C1}")


COARSE = (16, 32)


def read_node(path):
    """A node file -> counts (S*S,), ground (S, S), runs (n, 3), S = N + 2 (apron included); detail is left out."""
    S = N + 2
    b = gzip.decompress(path.read_bytes())
    counts = np.frombuffer(b, np.uint16, S * S)
    ground = np.frombuffer(b, np.uint8, S * S, S * S * 2).reshape(S, S)
    runs = np.frombuffer(b, np.uint16, 3 * int(counts.sum(dtype=np.int64)), S * S * 3).reshape(-1, 3)
    return counts, ground, runs


def export_coarse(out, W, D, chunks, note, base=8):
    """Levels coarser than the chunks' (COARSE: 16 and 32 m cells) over the whole city, from the `base` level's nodes
    in out/{base}/. Zoomed out, the city at 8 m is ~560 nodes and 16 M quads (25 fps on an M-series Mac), its cells a
    fraction of a pixel; at 32 m it is ~50 nodes and a tenth of the quads. A 32 m node spans 4096 m, a whole chunk,
    so these are built here on the merged city (scripts/merge_chunks.py) rather than per chunk.
    The rule is the one from 1 m: a cell is solid when a quarter of its base blocks are, coloured by the topmost.
    No detail voxels (a 1 m line in a 16 m cell is under a tenth of a pixel). Only nodes over a built chunk are
    written, like the viewer asks for (web/src/lod.ts: built). Returns ([dict(s, nx, ny)], bytes written)."""
    S, Wb, Db = N + 2, -(-W // base), -(-D // base)
    nodes = []
    for f in sorted((out / str(base)).glob("*_*.bin")):
        tx, ty = map(int, f.stem.split("_"))
        nodes.append((tx, ty, *read_node(f)))
    Hb = max((int((r[:, 0] + r[:, 1]).max()) for *_, r in nodes if len(r)), default=1)
    vol = np.zeros((Hb, Db, Wb), np.uint16)
    g = np.zeros((Db, Wb), np.uint8)
    for tx, ty, counts, ground, runs in nodes:
        col = np.repeat(np.arange(S * S), counts)
        r, c = col // S - 1 + ty * N, col % S - 1 + tx * N  # the apron is the neighbour's: inner columns only
        k = (col // S >= 1) & (col // S <= N) & (col % S >= 1) & (col % S <= N) & (r < Db) & (c < Wb)
        r, c, run = r[k], c[k], runs[k]
        ln = run[:, 1].astype(np.int64)
        i = np.repeat(np.arange(len(run)), ln)
        z = run[i, 0] + (np.arange(len(i)) - np.repeat(np.cumsum(ln) - ln, ln))
        vol[z, r[i], c[i]] = run[i, 2]
        gr = ground[1:N + 1, 1:N + 1]
        r0, c0 = ty * N, tx * N
        g[r0:r0 + N, c0:c0 + N] = gr[:max(0, min(N, Db - r0)), :max(0, min(N, Wb - c0))]
    note(f"coarse tiles: the {base} m level, {len(nodes)} nodes, as {Hb} x {Db} x {Wb} cells")
    levels, tot = [], 0
    for s in COARSE:
        f = s // base
        vs = downsample(vol, f, need=f ** 3 // 4)
        gs = g[::f, ::f]
        Hs, Ds, Ws = vs.shape
        span = N * s
        nx, ny = -(-W // span), -(-D // span)
        (out / str(s)).mkdir(parents=True, exist_ok=True)
        n = size = runs_n = 0
        for ty in range(ny):
            for tx in range(nx):
                x0, y0 = tx * span, ty * span
                if not any(x0 < x + w and x0 + span > x and y0 < y + h and y0 + span > y for x, y, w, h in chunks):
                    continue
                r0, c0 = ty * N - 1, tx * N - 1
                win = np.zeros((Hs, S, S), np.uint16)
                gw = np.zeros((S, S), np.uint8)
                rr0, rr1, cc0, cc1 = max(r0, 0), min(r0 + S, Ds), max(c0, 0), min(c0 + S, Ws)
                if rr0 < rr1 and cc0 < cc1:
                    win[:, rr0 - r0:rr1 - r0, cc0 - c0:cc1 - c0] = vs[:, rr0:rr1, cc0:cc1]
                    gw[rr0 - r0:rr1 - r0, cc0 - c0:cc1 - c0] = gs[rr0:rr1, cc0:cc1]
                top = int(np.nonzero(win.reshape(Hs, -1).any(1))[0].max()) + 1 if win.any() else 1
                counts, runs = column_runs(win[:top])
                with gzip.GzipFile(out / str(s) / f"{tx}_{ty}.bin", "wb", compresslevel=9, mtime=0) as fh:
                    fh.write(counts.tobytes() + gw.tobytes() + runs.tobytes())
                size += (out / str(s) / f"{tx}_{ty}.bin").stat().st_size
                n += 1
                runs_n += len(runs)
        levels.append(dict(s=s, nx=nx, ny=ny))
        tot += size
        note(f"tiles level {s}: {n} of {nx}x{ny} nodes, {runs_n} runs, {size / 2 ** 20:.1f} MB gz")
        del vs
    return levels, tot
