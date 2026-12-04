"""Download AWS Terrain Tiles (Terrarium encoding) for the region and mosaic them.

Output: data-raw/elev_z13.npy (float32 meters, includes bathymetry).
"""
import io
import os
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
from config import ZOOM, TILE, region_px  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..")
CACHE = os.path.join(ROOT, "data-raw", "tiles")
os.makedirs(CACHE, exist_ok=True)
URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"


def get_tile(x, y):
    path = os.path.join(CACHE, f"{ZOOM}_{x}_{y}.png")
    if not os.path.exists(path):
        with urllib.request.urlopen(URL.format(z=ZOOM, x=x, y=y), timeout=30) as r:
            data = r.read()
        with open(path, "wb") as f:
            f.write(data)
    img = np.asarray(Image.open(path).convert("RGB")).astype(np.float64)
    return x, y, img[..., 0] * 256 + img[..., 1] + img[..., 2] / 256 - 32768


def main():
    x0, y0, w, h = region_px()
    tx0, ty0 = x0 // TILE, y0 // TILE
    tx1, ty1 = (x0 + w - 1) // TILE, (y0 + h - 1) // TILE
    coords = [(x, y) for x in range(tx0, tx1 + 1) for y in range(ty0, ty1 + 1)]
    print(f"region {w}x{h}px, {len(coords)} tiles")
    mosaic = np.zeros(((ty1 - ty0 + 1) * TILE, (tx1 - tx0 + 1) * TILE), np.float32)
    with ThreadPoolExecutor(8) as ex:
        for x, y, e in ex.map(lambda c: get_tile(*c), coords):
            mosaic[(y - ty0) * TILE:(y - ty0 + 1) * TILE, (x - tx0) * TILE:(x - tx0 + 1) * TILE] = e
    ox, oy = x0 - tx0 * TILE, y0 - ty0 * TILE
    elev = mosaic[oy:oy + h, ox:ox + w]
    np.save(os.path.join(ROOT, "data-raw", "elev_z13.npy"), elev)
    print("elev range", elev.min(), elev.max())


if __name__ == "__main__":
    main()
