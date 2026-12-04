// Conversions between lon/lat, sim texel coords (cell centers), and the grid.
export function makeGeo(meta) {
  const n = 256 * 2 ** meta.zoom;
  const [ox, oy] = meta.originPx;
  const d = meta.down;
  return {
    lonLatToTexel(lon, lat) {
      const x = (lon + 180) / 360 * n;
      const s = Math.sin(lat * Math.PI / 180);
      const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
      return [(x - ox) / d - 0.5, (y - oy) / d - 0.5];
    },
    texelToLonLat(tx, ty) {
      const x = (tx + 0.5) * d + ox, y = (ty + 0.5) * d + oy;
      const lon = x / n * 360 - 180;
      const m = Math.PI * (1 - 2 * y / n);
      const lat = Math.atan(Math.sinh(m)) * 180 / Math.PI;
      return [lon, lat];
    },
    inside(lon, lat) {
      const [a, b, c, e] = meta.bbox;
      return lon >= a && lon <= c && lat >= b && lat <= e;
    },
  };
}
