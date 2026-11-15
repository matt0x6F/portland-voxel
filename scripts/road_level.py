"""The ground under the roads, levelled where the bare-earth DTM jumps along them.

Round Portland's interchanges the DTM keeps fragments of what stood on the ground when it was flown: a viaduct's pier
footings and abutments, the toes of ramps, a deck crossing low over a ramp. A road painted onto them broke into 1-2 m
stairs and 5-9 m spikes along its length (rubble, from the street). A road does not jump. Along every road way on the
ground the DTM is sampled each metre; where two neighbouring samples on its centre line stand 1.5 m or more apart, its
profile (the median across the carriageway) is smoothed the way the bridge decks are -- what stands on it knocked down,
then a 25 m running median and a 15 m mean -- and the road's own cells take it, wherever it moved the road a metre or
more and round the jumps, fading back to their own ground over 8 m. Gentle slopes and the terrain beside the road keep
their height, but for a 4 m apron round the moved cells that eases ground that stood level with them (no new walls).
"""
import numpy as np
import rasterio.features
from affine import Affine
from scipy import ndimage
from scipy.spatial import cKDTree

JUMP = 1.5  # m between neighbouring 1 m samples of the DTM along a way's centre line
NEAR, FADE = 8, 8  # levelled within NEAR m of a jump, fading back to the ground over the next FADE m
APRON = 4  # m round the levelled cells over which their change eases out


def _cells(poly, D, W):
    minx, miny, maxx, maxy = poly.bounds
    c0, r0 = max(int(np.floor(minx)), 0), max(int(np.floor(miny)), 0)
    c1, r1 = min(int(np.ceil(maxx)), W), min(int(np.ceil(maxy)), D)
    if c0 >= c1 or r0 >= r1:
        return np.zeros(0, int), np.zeros(0, int)
    m = rasterio.features.rasterize([(poly, 1)], out_shape=(r1 - r0, c1 - c0), transform=Affine.translation(c0, r0),
                                    dtype=np.uint8)
    rr, cc = np.nonzero(m)
    return rr + r0, cc + c0


def level(g, dtm, base, ways, keep, lower_only):
    """g: ground (int voxels, z in [0, g)); dtm: metres; ways: (line, half width, polygon) of every road way on the
    ground; keep: cells that may change (not buildings or water); lower_only: cells under a bridge deck, where the
    ground may drop but not rise (the deck stands only where it clears the ground). Returns the new g, the levelled
    cells and counts."""
    D, W = g.shape
    tsum = np.zeros((D, W), np.float32)  # sum of weight * smoothed height, over the ways levelling a cell
    wsum = np.zeros((D, W), np.float32)
    wmax = np.zeros((D, W), np.float32)
    # each cell belongs to the road whose centre line is nearest: where roads at two levels run side by side (a ramp
    # under the street it climbs to, a frontage road on the bank over the freeway) their buffers overlap, and the
    # lower one's profile cut a trench along the upper road
    lab = rasterio.features.rasterize([(ln, i + 1) for i, (ln, _, _) in enumerate(ways)], out_shape=(D, W),
                                      transform=Affine.identity(), all_touched=True, dtype=np.int32)
    _, (ir, ic) = ndimage.distance_transform_edt(lab == 0, return_indices=True)
    owner = lab[ir, ic]
    del lab, ir, ic
    n_ways = 0
    for i, (line, hw, poly) in enumerate(ways):
        n = max(2, int(line.length) + 1)
        P = np.array([line.interpolate(v).coords[0] for v in np.linspace(0, line.length, n)])
        r, c = np.clip(P[:, 1].astype(int), 0, D - 1), np.clip(P[:, 0].astype(int), 0, W - 1)
        jump = np.abs(np.diff(dtm[r, c])) >= JUMP
        if not jump.any():
            continue
        # the road's height: the median of the DTM across the carriageway's middle (0.4 of its width either side)
        # and a metre along -- a footing under one edge or the median strip is outvoted by the lanes
        T = np.gradient(P, axis=0)
        T /= np.maximum(np.linalg.norm(T, axis=1, keepdims=True), 1e-6)
        a, b = np.meshgrid([-1.0, 0.0, 1.0], np.linspace(-0.8 * hw, 0.8 * hw, int(1.6 * hw) + 1))
        a, b = a.ravel(), b.ravel()
        X = P[:, :1] + T[:, :1] * a - T[:, 1:] * b
        Y = P[:, 1:] + T[:, 1:] * a + T[:, :1] * b
        h = np.median(dtm[np.clip(Y.astype(int), 0, D - 1), np.clip(X.astype(int), 0, W - 1)], axis=1)
        # knock down what stands on the road, as on the decks: a deck crossing over it or a pier footing, up to ~30 m
        # along the road (a running median keeps a plateau half its window long: a 25 m one kept the 13-25 m decks
        # over the ramps, and smoothed them into humps). A climb or a dip that runs one way is its own median: a
        # ramp, an underpass keep their shape
        s = h.copy()
        for win in (61, 31, 15):
            hs = ndimage.median_filter(s, min(win, n), mode="nearest")
            s = np.where(s > hs + 0.6, hs, s)
        s = ndimage.uniform_filter1d(ndimage.median_filter(s, min(25, n), mode="nearest"), min(15, n), mode="nearest")
        # levelled: round the jumps, and wherever the smoothing moved the road a metre or more (the whole of a
        # plateau, not its ends)
        near = np.abs(s - h) >= 1.0
        near[:-1] |= jump
        near[1:] |= jump
        dist = ndimage.distance_transform_edt(~near)
        wt = np.clip((NEAR + FADE - dist) / FADE, 0, 1)
        rr, cc = _cells(poly, D, W)
        if not len(rr):
            continue
        k = cKDTree(P).query(np.column_stack([cc + 0.5, rr + 0.5]))[1]
        w_ = wt[k].astype(np.float32)
        m = (w_ > 0) & (owner[rr, cc] == i + 1)
        rr, cc, w_, k = rr[m], cc[m], w_[m], k[m]
        if not len(rr):
            continue
        n_ways += 1
        np.add.at(tsum, (rr, cc), w_ * s[k])
        np.add.at(wsum, (rr, cc), w_)
        np.maximum.at(wmax, (rr, cc), w_)
    lev = (wmax > 0) & keep
    g0 = g
    g = g.copy()
    t = tsum[lev] / wsum[lev]
    new = np.round(wmax[lev] * t + (1 - wmax[lev]) * (g0[lev] + base) - base).astype(g.dtype)
    g[lev] = np.where(lower_only[lev], np.minimum(new, g0[lev]), new)
    # the apron: each cell near the levelled ones takes the change of the nearest, fading out over APRON m -- if it
    # stood level with it before (the rest of a footing the road crossed); a wall that was there stays a wall
    moved = lev & (g != g0)
    d, (ir, ic) = ndimage.distance_transform_edt(~moved, return_indices=True)
    ap = ~lev & keep & (d < APRON) & moved.any() & (np.abs(g0 - g0[ir, ic]) <= 1)
    dz = np.round((g[ir, ic] - g0[ir, ic])[ap] * (1 - d[ap] / APRON)).astype(g.dtype)
    new = g0[ap] + dz
    g[ap] = np.where(lower_only[ap], np.minimum(new, g0[ap]), new)
    return g, lev, dict(ways=n_ways, cells=int(lev.sum()), moved=int(moved.sum()), apron=int((g[ap] != g0[ap]).sum()))


def steps(g, ways, core=None):
    """Ground steps of 2 m or more between neighbouring 1 m samples along the ways' centre lines (within core, (row,
    col, rows, cols), when given: a chunk's own part, not its margin)."""
    r0, c0, nr, nc = core or (0, 0) + g.shape
    n = 0
    for line, _, _ in ways:
        P = np.array([line.interpolate(v).coords[0] for v in np.linspace(0, line.length, max(2, int(line.length) + 1))])
        r, c = P[:, 1].astype(int), P[:, 0].astype(int)
        k = (r >= r0) & (r < r0 + nr) & (c >= c0) & (c < c0 + nc)
        n += int((np.abs(np.diff(g[r[k], c[k]].astype(int))) >= 2).sum())
    return n
