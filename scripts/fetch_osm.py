"""Download OpenStreetMap roads, buildings, parks and inland water for the region via Overpass.

Cached as JSON chunks in data-raw/osm/. (c) OpenStreetMap contributors, ODbL.
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(__file__))
from config import LAT_MAX, LAT_MIN, LON_MAX, LON_MIN  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..")
OUT = os.path.join(ROOT, "data-raw", "osm")
os.makedirs(OUT, exist_ok=True)
ENDPOINTS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]

QUERIES = {
    "roads": 'way["highway"~"^(motorway|trunk|primary|secondary|tertiary|residential|unclassified|living_street|motorway_link|trunk_link|primary_link|secondary_link)$"]({bb});',
    "buildings": 'way["building"]({bb});',
    "green": '(way["leisure"~"^(park|golf_course|garden|nature_reserve)$"]({bb});way["landuse"~"^(grass|forest|meadow|cemetery|recreation_ground)$"]({bb});way["natural"~"^(wood|scrub|grassland|beach|sand)$"]({bb}););',
    "rail": 'way["railway"~"^(rail|light_rail|subway)$"]["tunnel"!="yes"]({bb});',
}
CHUNKS = {"roads": (2, 3), "buildings": (3, 6), "green": (1, 2), "rail": (1, 1)}


def run(name, q):
    path = os.path.join(OUT, name + ".json")
    if os.path.exists(path):
        return
    body = "[out:json][timeout:300];" + q + "out geom;"
    for attempt in range(12):
        url = ENDPOINTS[attempt % len(ENDPOINTS)]
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": body}).encode(),
                                         headers={"User-Agent": "sf-underwater-build/1.0"})
            with urllib.request.urlopen(req, timeout=360) as r:
                data = r.read()
            json.loads(data)
            with open(path, "wb") as f:
                f.write(data)
            print("ok", name, len(data) // 1024, "KB", flush=True)
            return
        except Exception as e:  # noqa: BLE001
            print("retry", name, url, e, flush=True)
            time.sleep(15 + 5 * attempt)
    raise SystemExit("failed " + name)


def main():
    for kind, q in QUERIES.items():
        nx, ny = CHUNKS[kind]
        for i in range(nx):
            for j in range(ny):
                lo0 = LON_MIN + (LON_MAX - LON_MIN) * i / nx
                lo1 = LON_MIN + (LON_MAX - LON_MIN) * (i + 1) / nx
                la0 = LAT_MIN + (LAT_MAX - LAT_MIN) * j / ny
                la1 = LAT_MIN + (LAT_MAX - LAT_MIN) * (j + 1) / ny
                bb = f"{la0},{lo0},{la1},{lo1}"
                run(f"{kind}_{i}_{j}", q.format(bb=bb))
                time.sleep(2)


if __name__ == "__main__":
    main()
