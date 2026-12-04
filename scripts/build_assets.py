"""Bake runtime assets into public/data/ from data-raw/.

  terrain.bin   int16 elevation, units of 2 cm, sim grid (row-major, north row first)
  cells.bin     uint8 per sim cell: building count (0-254)
  ocean.bin     uint8 per sim cell: 1 = open water connected to the map edge at today's sea level
  map.jpg       stylised basemap (hillshade + OSM) at 2x sim resolution
  meta.json     grid + georeference info
"""
import glob
import gzip
import json
import os
import sys
from collections import deque

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

sys.path.insert(0, os.path.dirname(__file__))
from config import SIM_DOWNSAMPLE, ZOOM, LAT_MAX, LAT_MIN, LON_MAX, LON_MIN, lonlat_to_px, meters_per_px, region_px  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..")
RAW = os.path.join(ROOT, "data-raw")
OUT = os.path.join(ROOT, "public", "data")
os.makedirs(OUT, exist_ok=True)

SS = 2  # supersampling for vector rasterisation


def ocean_fill(elev, level=0.0):
    """Cells at/below `level` connected to the map border (4-connectivity)."""
    h, w = elev.shape
    wet = elev <= level
    seen = np.zeros_like(wet)
    q = deque()
    for x in range(w):
        for y in (0, h - 1):
            if wet[y, x] and not seen[y, x]:
                seen[y, x] = True
                q.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if wet[y, x] and not seen[y, x]:
                seen[y, x] = True
                q.append((y, x))
    while q:
        y, x = q.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < h and 0 <= nx < w and wet[ny, nx] and not seen[ny, nx]:
                seen[ny, nx] = True
                q.append((ny, nx))
    return seen


def gauss(a, sigma):
    r = int(3 * sigma)
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    p = np.pad(a, r, mode="edge")
    p = np.apply_along_axis(lambda v: np.convolve(v, k, "valid"), 0, p)
    return np.apply_along_axis(lambda v: np.convolve(v, k, "valid"), 1, p).astype(np.float32)


def spill_levels(elev):
    """Priority-flood: for each cell, the lowest sea level at which water from the map edge reaches it."""
    import heapq
    h, w = elev.shape
    flat = elev.ravel().astype(np.float64)
    level = np.full(h * w, np.inf)
    heap = []
    for x in range(w):
        for y in (0, h - 1):
            i = y * w + x
            if level[i] == np.inf:
                level[i] = flat[i]; heap.append((flat[i], i))
    for y in range(h):
        for x in (0, w - 1):
            i = y * w + x
            if level[i] == np.inf:
                level[i] = flat[i]; heap.append((flat[i], i))
    heapq.heapify(heap)
    done = np.zeros(h * w, bool)
    pop, push = heapq.heappop, heapq.heappush
    while heap:
        lv, i = pop(heap)
        if done[i]:
            continue
        done[i] = True
        y, x = divmod(i, w)
        for j in ((i - 1) if x > 0 else -1, (i + 1) if x < w - 1 else -1, (i - w) if y > 0 else -1, (i + w) if y < h - 1 else -1):
            if j < 0 or done[j]:
                continue
            nl = max(flat[j], lv)
            if nl < level[j]:
                level[j] = nl
                push(heap, (nl, j))
    return level.reshape(h, w).astype(np.float32)


def hillshade(elev, mpp, az=315, alt=40, z=2.0):
    gy, gx = np.gradient(elev * z, mpp)
    slope = np.pi / 2 - np.arctan(np.hypot(gx, gy))
    aspect = np.arctan2(-gx, gy)
    azr, altr = np.radians(360 - az + 90), np.radians(alt)
    hs = np.sin(altr) * np.sin(slope) + np.cos(altr) * np.cos(slope) * np.cos(azr - aspect)
    return np.clip(hs, 0, 1)


def load_ways(prefix):
    ways = []
    for f in sorted(glob.glob(os.path.join(RAW, "osm", prefix + "_*.json"))):
        with open(f) as fh:
            for el in json.load(fh)["elements"]:
                if el.get("type") == "way" and "geometry" in el:
                    ways.append(el)
    # dedupe across chunk borders
    return list({w["id"]: w for w in ways}.values())


def main():
    x0, y0, w, h = region_px()
    elev = np.load(os.path.join(RAW, "elev_z13.npy")).astype(np.float32)
    assert elev.shape == (h, w), (elev.shape, w, h)
    mpp = meters_per_px()

    # ---- sim grid -------------------------------------------------------
    d = SIM_DOWNSAMPLE
    sw, sh = w // d, h // d
    sim = elev.reshape(sh, d, sw, d).mean(axis=(1, 3))
    # Bathymetry here is stitched from several surveys with visible straight seams. Smooth the
    # seafloor (only below -3 m, fading in) so the seams don't show through the water.
    deep = np.clip((-sim - 3.0) / 4.0, 0, 1)
    blurred = gauss(sim, 8.0)
    sim = sim * (1 - deep) + np.minimum(blurred, -3.0) * deep
    ocean = ocean_fill(sim, 0.83)  # today's average high tide (MHHW) above MSL
    q = np.clip(np.round(sim * 50), -32000, 32000).astype("<i2")
    print("sim grid", sw, sh, "cell m", mpp * d, "ocean frac", ocean.mean())

    def to_px(lon, lat, scale):
        X, Y = lonlat_to_px(lon, lat)
        return (X - x0) * scale, (Y - y0) * scale

    # ---- buildings per cell --------------------------------------------
    buildings = load_ways("buildings")
    counts = np.zeros((sh, sw), np.int32)
    for b in buildings:
        g = b["geometry"]
        lon = sum(p["lon"] for p in g) / len(g)
        lat = sum(p["lat"] for p in g) / len(g)
        px, py = to_px(lon, lat, 1.0 / d)
        ix, iy = int(px), int(py)
        if 0 <= ix < sw and 0 <= iy < sh:
            counts[iy, ix] += 1
    # one gzipped blob: int16 terrain | uint8 ocean mask | uint8 building counts | int16 spill level
    spill = spill_levels(sim)
    sq = np.clip(np.round(spill * 50), -32000, 32000).astype("<i2")
    blob = (q.tobytes() + ocean.astype(np.uint8).tobytes() + np.clip(counts, 0, 254).astype(np.uint8).tobytes()
            + sq.tobytes())
    with open(os.path.join(OUT, "grid.dat"), "wb") as fh:
        fh.write(gzip.compress(blob, 9, mtime=0))
    for old in ("terrain.bin", "ocean.bin", "cells.bin"):
        if os.path.exists(os.path.join(OUT, old)):
            os.remove(os.path.join(OUT, old))
    print("buildings", len(buildings), "in grid", int(counts.sum()))

    # ---- basemap --------------------------------------------------------
    def draw_map(out_scale, name):
        S = SS * out_scale  # z13 px -> drawing px (supersampled)
        W, H = w * S, h * S
        land_full = ~np.kron(ocean, np.ones((d, d), bool))
        hs = hillshade(elev, mpp)

        def C(hexs):
            hexs = hexs.lstrip("#")
            return tuple(int(hexs[i:i + 2], 16) for i in (0, 2, 4))

        # land: warm paper, slight hypsometric tint on hills
        e = np.clip(elev, 0, 600) / 600
        land_rgb = np.stack([
            236 - 40 * e, 231 - 22 * e, 218 - 46 * e
        ], -1)
        # seafloor (seen through water): lighter in shallows
        dep = np.clip(-elev, 0, 60) / 60
        sea_rgb = np.stack([196 - 120 * dep, 205 - 110 * dep, 196 - 80 * dep], -1)
        # blur the seafloor so seams between bathymetry sources don't show through the water
        sea_img = Image.fromarray(np.clip(sea_rgb, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(18))
        sea_rgb = np.asarray(sea_img).astype(np.float64)
        base = np.where(land_full[..., None], land_rgb, sea_rgb)
        hs = np.where(land_full, hs, 0.72)  # no hillshade on the seafloor
        shade = (0.55 + 0.6 * hs)[..., None]
        base = np.clip(base * shade, 0, 255).astype(np.uint8)
        img = Image.fromarray(base).resize((W, H), Image.BICUBIC)
        drw = ImageDraw.Draw(img, "RGBA")

        def poly(way):
            return [to_px(p["lon"], p["lat"], S) for p in way["geometry"]]

        green_cols = {
            "park": "#bcd7a4", "garden": "#bcd7a4", "golf_course": "#c3dca8", "nature_reserve": "#b1cf98",
            "grass": "#c6dcab", "meadow": "#c9ddae", "recreation_ground": "#c6dcab", "cemetery": "#bccfa8",
            "forest": "#9fc28b", "wood": "#9fc28b", "scrub": "#b6c993", "grassland": "#c9d9a6",
            "beach": "#f3e6c0", "sand": "#f3e6c0",
        }
        for wy in load_ways("green"):
            t = wy.get("tags", {})
            kind = t.get("leisure") or t.get("landuse") or t.get("natural")
            col = green_cols.get(kind)
            pts = poly(wy)
            if col and len(pts) >= 3:
                drw.polygon(pts, fill=C(col) + (150,))

        for b in buildings:
            pts = poly(b)
            if len(pts) >= 3:
                drw.polygon(pts, fill=(196, 186, 172, 235), outline=(160, 150, 138, 255))

        road_style = {
            "motorway": (3.4, "#efbb78"), "trunk": (3.0, "#f3cb8e"), "motorway_link": (1.8, "#efbb78"),
            "trunk_link": (1.8, "#f3cb8e"), "primary": (2.5, "#f8e2ad"), "primary_link": (1.6, "#f8e2ad"),
            "secondary": (2.1, "#ffffff"), "secondary_link": (1.4, "#ffffff"), "tertiary": (1.8, "#ffffff"),
            "residential": (1.15, "#fbfaf6"), "unclassified": (1.15, "#fbfaf6"), "living_street": (1.0, "#fbfaf6"),
        }
        order = ["living_street", "unclassified", "residential", "tertiary", "secondary_link", "secondary",
                 "primary_link", "primary", "trunk_link", "motorway_link", "trunk", "motorway"]
        roads = load_ways("roads")
        by_kind = {}
        for r in roads:
            by_kind.setdefault(r["tags"].get("highway"), []).append(r)
        for kind in order:
            wdt, col = road_style[kind]
            for r in by_kind.get(kind, []):
                if r["tags"].get("tunnel") == "yes":
                    continue
                pts = poly(r)
                drw.line(pts, fill=(150, 140, 125, 120), width=int(round(wdt * S + 0.9 * S)), joint="curve")
            for r in by_kind.get(kind, []):
                if r["tags"].get("tunnel") == "yes":
                    continue
                drw.line(poly(r), fill=C(col) + (255,), width=int(round(wdt * S)), joint="curve")
        for r in load_ways("rail"):
            drw.line(poly(r), fill=(150, 120, 130, 200), width=int(1.4 * S))

        img = img.resize((w * out_scale, h * out_scale), Image.LANCZOS).filter(ImageFilter.UnsharpMask(1.2, 40, 2))
        img.save(os.path.join(OUT, name), quality=84 if out_scale > 1 else 86, optimize=True, progressive=True)
        print("wrote", name, img.size)


    draw_map(1, "map.jpg")      # 1632 x 3090, works everywhere
    draw_map(2, "map@2x.jpg")   # 3264 x 6180, for GPUs with 8k textures

    meta = {
        "w": sw, "h": sh, "cell": mpp * d, "zoom": ZOOM, "originPx": [x0, y0], "down": d,
        "bbox": [LON_MIN, LAT_MIN, LON_MAX, LAT_MAX], "heightUnit": 0.02,
        "buildings": int(counts.sum()), "mapSize": [w, h],
    }
    with open(os.path.join(OUT, "meta.json"), "w") as fh:
        json.dump(meta, fh, indent=1)
    print(meta)


if __name__ == "__main__":
    main()
