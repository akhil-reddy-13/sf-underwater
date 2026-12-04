// GPU shallow-water simulation ("virtual pipes" model, depth-aware so waves travel at sqrt(g*h)).
// Every cell is ~30 m. State lives in float render targets and is ping-ponged each step.
import * as THREE from 'three';

const G = 9.81;
export const OCEAN_FLOOR_CLAMP = -30; // sim treats deeper ocean as 30 m deep (keeps timestep sane)

const VERT = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const HEAD = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
out vec4 outColor;
uniform ivec2 uSize;
ivec2 clampP(ivec2 p) { return clamp(p, ivec2(0), uSize - 1); }
`;

// terrain RT:  r = sim bed (clamped ocean), g = true elevation, b = buildings in cell, a = ocean-at-start mask
// water RT:    r = depth h, g = vx, b = vy, a = max depth reached this run
// flux RT:     r = left, g = right, b = up(north, y-1), a = down(south, y+1)   [m^3/s]

const FLUX_FRAG = HEAD + /* glsl */ `
uniform sampler2D uTerrain, uWater, uFlux;
uniform float uDt, uCell, uManning;
float surf(ivec2 p, out float b) {
  b = texelFetch(uTerrain, p, 0).r;
  return b + texelFetch(uWater, p, 0).r;
}
float pipe(float H0, float b0, ivec2 q, bool inside, float f, float h0) {
  if (!inside) return 0.0;
  float bn; float Hn = surf(q, bn);
  float dH = H0 - Hn;
  // depth of water in the pipe = water above the higher of the two beds
  float hp = max(max(H0, Hn) - max(b0, bn), 0.0);
  if (hp < 1e-4) return 0.0;
  f += uDt * G_ * hp * dH;
  float u = abs(f) / (uCell * hp);
  // Manning friction (implicit) + a weak linear drag so basin-scale sloshing dies out
  f /= 1.0 + uDt * (G_ * uManning * uManning * u / pow(max(hp, 0.02), 1.3333) + 1.0 / 1200.0);
  return max(f, 0.0);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float b0; float H0 = surf(p, b0);
  float h0 = H0 - b0;
  vec4 f = texelFetch(uFlux, p, 0);
  f.r = pipe(H0, b0, p + ivec2(-1, 0), p.x > 0, f.r, h0);
  f.g = pipe(H0, b0, p + ivec2(1, 0), p.x < uSize.x - 1, f.g, h0);
  f.b = pipe(H0, b0, p + ivec2(0, -1), p.y > 0, f.b, h0);
  f.a = pipe(H0, b0, p + ivec2(0, 1), p.y < uSize.y - 1, f.a, h0);
  float out_ = (f.r + f.g + f.b + f.a) * uDt;
  float vol = h0 * uCell * uCell;
  if (out_ > vol) f *= vol / max(out_, 1e-9);
  outColor = f;
}`.replace(/G_/g, G.toFixed(3));

const WATER_FRAG = HEAD + /* glsl */ `
uniform sampler2D uTerrain, uWater, uFlux;
uniform float uDt, uCell, uRain, uDrain, uSea, uWest, uBrushRain;
uniform vec3 uBrush; // texel x, texel y, radius (texels); radius<=0 = off
uniform vec3 uBomb;
uniform float uBombAmt;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 t = texelFetch(uTerrain, p, 0);
  vec4 w = texelFetch(uWater, p, 0);
  vec4 f = texelFetch(uFlux, p, 0);
  float inL = p.x > 0 ? texelFetch(uFlux, p + ivec2(-1, 0), 0).g : 0.0;
  float inR = p.x < uSize.x - 1 ? texelFetch(uFlux, p + ivec2(1, 0), 0).r : 0.0;
  float inU = p.y > 0 ? texelFetch(uFlux, p + ivec2(0, -1), 0).a : 0.0;
  float inD = p.y < uSize.y - 1 ? texelFetch(uFlux, p + ivec2(0, 1), 0).b : 0.0;
  float area = uCell * uCell;
  float h = w.r + uDt * ((inL + inR + inU + inD) - (f.r + f.g + f.b + f.a)) / area;

  bool land = t.a < 0.5;
  if (land) {
    float r = uRain;
    if (uBrush.z > 0.0) {
      float d = length(vec2(p) - uBrush.xy) / uBrush.z;
      r += uBrushRain * max(0.0, 1.0 - d * d);
    }
    h += r * uDt;
    h = max(h - uDrain * uDt, 0.0);
  }
  // water bomb: an instant column of water dropped anywhere
  if (uBomb.z > 0.0) {
    float d = length(vec2(p) - uBomb.xy) / uBomb.z;
    h += uBombAmt * max(0.0, 1.0 - d * d);
  }
  h = max(h, 0.0);

  // open-ocean boundary: the edge ring of the map is held at sea level (the Pacific + the Bay)
  bool edge = p.x < 3 || p.y < 3 || p.x > uSize.x - 4 || p.y > uSize.y - 4;
  if (edge && t.a > 0.5) {
    float level = p.x < 3 ? uWest : uSea;
    h = max(level - t.r, 0.0);
  }

  // cell velocity (for foam / flow rendering)
  float hv = max(h, 0.05);
  float qx = 0.5 * ((inL - f.r) + (f.g - inR));
  float qy = 0.5 * ((inU - f.b) + (f.a - inD));
  vec2 v = vec2(qx, qy) / (uCell * hv);
  v *= min(1.0, smoothstep(0.0, 0.1, h));
  outColor = vec4(h, v, max(w.a, land ? h : 0.0));
}`;

const WALL_FRAG = HEAD + /* glsl */ `
uniform sampler2D uTerrain, uOrig;
uniform vec3 uBrush;
uniform float uAmount, uMaxAbove;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 t = texelFetch(uTerrain, p, 0);
  float d = length(vec2(p) - uBrush.xy) / uBrush.z;
  float k = d < 1.0 ? 1.0 - smoothstep(0.6, 1.0, d) : 0.0;
  float orig = texelFetch(uOrig, p, 0).g;
  float target = max(orig, 0.0) + uMaxAbove;
  float ng = t.g + (uAmount * k);
  ng = min(ng, max(target, t.g));
  float delta = ng - t.g;
  t.g = ng;
  t.r += delta;
  outColor = t;
}`;

const COPY_FRAG = HEAD + /* glsl */ `
uniform sampler2D uSrc;
void main() { outColor = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0); }`;

const INIT_WATER_FRAG = HEAD + /* glsl */ `
uniform sampler2D uTerrain;
uniform float uSea;
void main() {
  vec4 t = texelFetch(uTerrain, ivec2(gl_FragCoord.xy), 0);
  outColor = vec4(t.a > 0.5 ? max(uSea - t.r, 0.0) : 0.0, 0.0, 0.0, 0.0);
}`;

// stats: sum over 8x8 blocks. stage 0 reads sim state; later stages sum the previous level.
const STATS0_FRAG = HEAD + /* glsl */ `
uniform sampler2D uTerrain, uWater;
uniform ivec2 uSrcSize;
uniform float uWet;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 8;
  vec4 acc = vec4(0.0);
  for (int j = 0; j < 8; j++) for (int i = 0; i < 8; i++) {
    ivec2 q = base + ivec2(i, j);
    if (q.x >= uSrcSize.x || q.y >= uSrcSize.y) continue;
    vec4 t = texelFetch(uTerrain, q, 0);
    if (t.a > 0.5) continue; // started as ocean
    float h = texelFetch(uWater, q, 0).r;
    acc.b += 1.0; // land cells
    if (h > uWet) { acc.r += 1.0; acc.g += t.b; }
    if (h > 1.0) acc.a += 1.0;
  }
  outColor = acc;
}`;

const SUM_FRAG = HEAD + /* glsl */ `
uniform sampler2D uSrc;
uniform ivec2 uSrcSize;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 8;
  vec4 acc = vec4(0.0);
  for (int j = 0; j < 8; j++) for (int i = 0; i < 8; i++) {
    ivec2 q = base + ivec2(i, j);
    if (q.x < uSrcSize.x && q.y < uSrcSize.y) acc += texelFetch(uSrc, q, 0);
  }
  outColor = acc;
}`;

const PROBE_FRAG = HEAD + /* glsl */ `
uniform sampler2D uTerrain, uWater, uProbes;
uniform ivec2 uGrid;
void main() {
  vec2 c = texelFetch(uProbes, ivec2(int(gl_FragCoord.x), 0), 0).xy;
  ivec2 q = clamp(ivec2(floor(c + 0.5)), ivec2(0), uGrid - 1);
  vec4 t = texelFetch(uTerrain, q, 0);
  vec4 w = texelFetch(uWater, q, 0);
  outColor = vec4(w.r, t.r + w.r, t.g, w.a);
}`;

function rt(w, h, type) {
  return new THREE.WebGLRenderTarget(w, h, {
    type, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
  });
}

export class Sim {
  constructor(renderer, grid) {
    this.r = renderer;
    this.W = grid.w; this.H = grid.h; this.cell = grid.cell;
    const gl = renderer.getContext();
    this.floatOK = !!gl.getExtension('EXT_color_buffer_float');
    const type = this.floatOK ? THREE.FloatType : THREE.HalfFloatType;
    this.type = type;

    // static initial terrain
    const N = this.W * this.H;
    const tdata = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
      const e = grid.elev[i];
      tdata[i * 4] = Math.max(e, OCEAN_FLOOR_CLAMP);
      tdata[i * 4 + 1] = e;
      tdata[i * 4 + 2] = grid.buildings[i];
      tdata[i * 4 + 3] = grid.ocean[i];
    }
    this.origTex = new THREE.DataTexture(tdata, this.W, this.H, THREE.RGBAFormat, THREE.FloatType);
    this.origTex.needsUpdate = true;

    const mk = () => rt(this.W, this.H, type);
    this.terrain = [mk(), mk()];
    this.water = [mk(), mk()];
    this.flux = [mk(), mk()];

    this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.scene = new THREE.Scene();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);

    const size = new THREE.Vector2(this.W, this.H);
    const mat = (frag, uniforms) => new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: frag,
      uniforms: { uSize: { value: size.clone() }, ...uniforms }, depthTest: false, depthWrite: false,
    });
    const u = (v) => ({ value: v });
    this.m = {
      flux: mat(FLUX_FRAG, { uTerrain: u(null), uWater: u(null), uFlux: u(null), uDt: u(1), uCell: u(this.cell), uManning: u(0.035) }),
      water: mat(WATER_FRAG, {
        uTerrain: u(null), uWater: u(null), uFlux: u(null), uDt: u(1), uCell: u(this.cell),
        uRain: u(0), uDrain: u(0), uSea: u(0), uWest: u(0), uBrush: u(new THREE.Vector3()), uBrushRain: u(0),
        uBomb: u(new THREE.Vector3()), uBombAmt: u(0),
      }),
      wall: mat(WALL_FRAG, { uTerrain: u(null), uOrig: u(this.origTex), uBrush: u(new THREE.Vector3()), uAmount: u(0), uMaxAbove: u(8) }),
      copy: mat(COPY_FRAG, { uSrc: u(null) }),
      init: mat(INIT_WATER_FRAG, { uTerrain: u(null), uSea: u(0) }),
      stats0: mat(STATS0_FRAG, { uTerrain: u(null), uWater: u(null), uSrcSize: u(size.clone()), uWet: u(0.15) }),
      sum: mat(SUM_FRAG, { uSrc: u(null), uSrcSize: u(new THREE.Vector2()) }),
      probe: mat(PROBE_FRAG, { uTerrain: u(null), uWater: u(null), uProbes: u(null), uGrid: u(size.clone()) }),
    };

    // stats pyramid
    this.statsLevels = [];
    let sw = this.W, sh = this.H;
    while (sw > 4 || sh > 4) {
      sw = Math.ceil(sw / 8); sh = Math.ceil(sh / 8);
      this.statsLevels.push(rt(sw, sh, THREE.FloatType));
    }
    this.statsBuf = new Float32Array(4 * this.statsLevels.at(-1).width * this.statsLevels.at(-1).height);

    this.maxProbes = 64;
    this.probeData = new Float32Array(this.maxProbes * 4);
    this.probeTex = new THREE.DataTexture(this.probeData, this.maxProbes, 1, THREE.RGBAFormat, THREE.FloatType);
    this.probeRT = rt(this.maxProbes, 1, THREE.FloatType);
    this.probeBuf = new Float32Array(this.maxProbes * 4);

    this.time = 0;
    this.sea = 0; // current forcing level (m)
    this.reset();
  }

  pass(material, target) {
    this.quad.material = material;
    this.r.setRenderTarget(target);
    this.r.render(this.scene, this.cam);
  }

  reset(sea = 0) {
    this.m.copy.uniforms.uSrc.value = this.origTex;
    this.pass(this.m.copy, this.terrain[0]);
    this.pass(this.m.copy, this.terrain[1]);
    this.resetWater(sea);
  }

  resetWater(sea = 0) {
    this.m.init.uniforms.uTerrain.value = this.terrain[0].texture;
    this.m.init.uniforms.uSea.value = sea;
    this.pass(this.m.init, this.water[0]);
    this.pass(this.m.init, this.water[1]);
    this.r.setRenderTarget(this.flux[0]); this.r.setClearColor(0x000000, 0); this.r.clear();
    this.r.setRenderTarget(this.flux[1]); this.r.clear();
    this.r.setRenderTarget(null);
    this.time = 0;
    this.sea = sea;
  }

  get terrainTex() { return this.terrain[0].texture; }
  get waterTex() { return this.water[0].texture; }

  maxStableDt(depth) {
    return Math.min(3.0, 0.42 * this.cell / Math.sqrt(G * Math.max(depth, 1)));
  }

  /** advance one step of dt seconds. opts: rain, drain (m/s), sea, west (m), brush {x,y,r,rain} */
  step(dt, o) {
    const fu = this.m.flux.uniforms, wu = this.m.water.uniforms;
    fu.uTerrain.value = this.terrain[0].texture; fu.uWater.value = this.water[0].texture; fu.uFlux.value = this.flux[0].texture; fu.uDt.value = dt;
    this.pass(this.m.flux, this.flux[1]);
    [this.flux[0], this.flux[1]] = [this.flux[1], this.flux[0]];

    wu.uTerrain.value = this.terrain[0].texture; wu.uWater.value = this.water[0].texture; wu.uFlux.value = this.flux[0].texture;
    wu.uDt.value = dt; wu.uRain.value = o.rain; wu.uDrain.value = o.drain; wu.uSea.value = o.sea; wu.uWest.value = o.west;
    if (o.brush) { wu.uBrush.value.set(o.brush.x, o.brush.y, o.brush.r); wu.uBrushRain.value = o.brush.rain; }
    else wu.uBrush.value.set(0, 0, 0);
    if (o.bomb) { wu.uBomb.value.set(o.bomb.x, o.bomb.y, o.bomb.r); wu.uBombAmt.value = o.bomb.amt; }
    else wu.uBomb.value.set(0, 0, 0);
    this.pass(this.m.water, this.water[1]);
    [this.water[0], this.water[1]] = [this.water[1], this.water[0]];
    this.time += dt;
  }

  wall(x, y, r, amount) {
    const u = this.m.wall.uniforms;
    u.uTerrain.value = this.terrain[0].texture; u.uBrush.value.set(x, y, r); u.uAmount.value = amount;
    this.pass(this.m.wall, this.terrain[1]);
    [this.terrain[0], this.terrain[1]] = [this.terrain[1], this.terrain[0]];
  }

  stats() {
    const s0 = this.m.stats0.uniforms;
    s0.uTerrain.value = this.terrain[0].texture; s0.uWater.value = this.water[0].texture;
    this.pass(this.m.stats0, this.statsLevels[0]);
    for (let i = 1; i < this.statsLevels.length; i++) {
      const src = this.statsLevels[i - 1];
      this.m.sum.uniforms.uSrc.value = src.texture;
      this.m.sum.uniforms.uSrcSize.value.set(src.width, src.height);
      this.pass(this.m.sum, this.statsLevels[i]);
    }
    const last = this.statsLevels.at(-1);
    this.r.readRenderTargetPixels(last, 0, 0, last.width, last.height, this.statsBuf);
    this.r.setRenderTarget(null);
    const out = [0, 0, 0, 0];
    for (let i = 0; i < this.statsBuf.length; i += 4) for (let k = 0; k < 4; k++) out[k] += this.statsBuf[i + k];
    const a = this.cell * this.cell / 1e6;
    return { floodedKm2: out[0] * a, buildings: out[1], landKm2: out[2] * a, deepKm2: out[3] * a };
  }

  /** probes: array of [texelX, texelY] -> [{h, surface, ground, maxH}] */
  probe(points) {
    const n = Math.min(points.length, this.maxProbes);
    for (let i = 0; i < n; i++) { this.probeData[i * 4] = points[i][0]; this.probeData[i * 4 + 1] = points[i][1]; }
    this.probeTex.needsUpdate = true;
    const u = this.m.probe.uniforms;
    u.uTerrain.value = this.terrain[0].texture; u.uWater.value = this.water[0].texture; u.uProbes.value = this.probeTex;
    this.pass(this.m.probe, this.probeRT);
    this.r.readRenderTargetPixels(this.probeRT, 0, 0, this.maxProbes, 1, this.probeBuf);
    this.r.setRenderTarget(null);
    const res = [];
    for (let i = 0; i < n; i++) {
      const b = this.probeBuf;
      res.push({ h: b[i * 4], surface: b[i * 4 + 1], ground: b[i * 4 + 2], maxH: b[i * 4 + 3] });
    }
    return res;
  }
}
