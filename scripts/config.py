"""Shared region config for the build-time data scripts."""
import math

# Region: San Francisco + the coast down to Half Moon Bay, plus the bay shore.
LON_MIN, LON_MAX = -122.56, -122.28
LAT_MIN, LAT_MAX = 37.42, 37.84

# Source zoom for terrain + map texture (~15 m/px here). Sim runs at half that (~30 m).
ZOOM = 13
SIM_DOWNSAMPLE = 2
TILE = 256


def lonlat_to_px(lon, lat, z=ZOOM):
    """Global Web Mercator pixel coords at zoom z."""
    n = TILE * 2 ** z
    x = (lon + 180.0) / 360.0 * n
    s = math.sin(math.radians(lat))
    y = (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * n
    return x, y


def region_px():
    x0, y0 = lonlat_to_px(LON_MIN, LAT_MAX)
    x1, y1 = lonlat_to_px(LON_MAX, LAT_MIN)
    x0, y0 = int(math.floor(x0)), int(math.floor(y0))
    w = int(math.ceil(x1)) - x0
    h = int(math.ceil(y1)) - y0
    # make divisible by downsample
    w -= w % SIM_DOWNSAMPLE
    h -= h % SIM_DOWNSAMPLE
    return x0, y0, w, h


def meters_per_px(z=ZOOM):
    lat = (LAT_MIN + LAT_MAX) / 2
    return 156543.03392 * math.cos(math.radians(lat)) / 2 ** z
