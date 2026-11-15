"""The AOI's trees, from OSM natural=tree with their tags. Every tree gets a stable id, "osm:<node id>"."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from aoi import D, W  # noqa: E402


def _num(v):
    try:
        return float(str(v).replace(",", ".").split()[0])
    except (ValueError, IndexError, TypeError):
        return None


def load(osm_trees):
    """osm_trees: [(oid, tags, Point(col, row))] from voxelize's OSM reader. Returns a list of dicts with grid x, y."""
    out = []
    n_osm = 0
    for oid, tg, p in osm_trees:
        if not (0 <= p.x < W and 0 <= p.y < D):
            continue
        out.append(dict(id=f"osm:{oid}", src="osm", x=float(p.x), y=float(p.y), species=tg.get("species") or tg.get("genus"),
                        species_pl=tg.get("species:pl"), trunk_cm=_num(tg.get("circumference")) and _num(tg.get("circumference")) * 100,
                        height=_num(tg.get("height")), leaf_type=tg.get("leaf_type"), osm=oid))
        n_osm += 1
    return out, dict(osm=n_osm)


CONIFER = ("Pinus", "Picea", "Abies", "Taxus", "Thuja", "Larix", "Pseudotsuga", "Juniperus", "Chamaecyparis", "Metasequoia")


def is_conifer(t):
    sp = t.get("species") or ""
    return sp.startswith(CONIFER) or t.get("leaf_type") == "needleleaved"


def attach_crowns(trees):
    """Portland has no crown map to join the trees to (Warsaw's Mapa Koron Drzew had one); voxelize.py still asks."""
    return 0
