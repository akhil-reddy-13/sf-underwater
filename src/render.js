// Scene: the terrain+water diorama, its side walls, rain, and the camera.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export const SLAB_BOTTOM = -160; // meters, bottom of the diorama block

const COMMON = /* glsl */ `
uniform sampler2D uTerrain, uWater;
uniform ivec2 uGrid;
uniform float uExag, uWetMin, uSea, uSurgeExag;
vec4 fetchT(ivec2 q) { return texelFetch(uTerrain, clamp(q, ivec2(0), uGrid - 1), 0); }
vec4 fetchW(ivec2 q) { return texelFetch(uWater, clamp(q, ivec2(0), uGrid - 1), 0); }
vec4 bilinT(vec2 c) {
  ivec2 i = ivec2(floor(c)); vec2 f = fract(c);
  return mix(mix(fetchT(i), fetchT(i + ivec2(1, 0)), f.x), mix(fetchT(i + ivec2(0, 1)), fetchT(i + ivec2(1, 1)), f.x), f.y);
}
vec4 bilinW(vec2 c) {
  ivec2 i = ivec2(floor(c)); vec2 f = fract(c);
  return mix(mix(fetchW(i), fetchW(i + ivec2(1, 0)), f.x), mix(fetchW(i + ivec2(0, 1)), fetchW(i + ivec2(1, 1)), f.x), f.y);
}
float surfB(vec2 c) {
  vec4 t = bilinT(c); vec4 w = bilinW(c);
  return max(t.r + w.r, t.g);
}
float surfaceAt(ivec2 q) {
  vec4 t = fetchT(q); vec4 w = fetchW(q);
  return w.r > uWetMin ? max(t.r + w.r, t.g) : t.g;
}
// value noise
float hash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
`;

const TERRAIN_VERT = COMMON + /* glsl */ `
varying vec2 vSt;
varying vec3 vWorld;
void main() {
  vec2 st = vec2(uv.x, 1.0 - uv.y);
  ivec2 q = ivec2(floor(st * vec2(uGrid - 1) + 0.5));
  float y = surfaceAt(q);
  // exaggerate surges on open water so a tsunami reads at map scale
  vec4 t0 = fetchT(q);
  if (t0.a > 0.5) {
    float depth = y - t0.g;
    y += max(y - uSea, 0.0) * uSurgeExag * smoothstep(2.0, 15.0, depth);
  }
  vec3 p = vec3(position.x, y * 0.001 * uExag, position.z);
  vSt = st;
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const TERRAIN_FRAG = COMMON + /* glsl */ `
uniform sampler2D uMap;
uniform float uTime, uStorm, uFlash, uCell, uWetGround;
uniform vec3 uSun, uSky, uFog;
uniform vec4 uCursor; // texel x, y, radius, mode(0 none, 1 rain, 2 wall)
uniform float uFogNear, uFogFar, uDebug, uRisk;
uniform sampler2D uSpill;
varying vec2 vSt;
varying vec3 vWorld;

void main() {
  vec2 c = vSt * vec2(uGrid - 1);
  vec4 t = bilinT(c);
  vec4 w = bilinW(c);
  vec3 land = texture2D(uMap, (c + 0.5) / vec2(uGrid)).rgb;
  float h = w.r;
  float ground = t.g;
  float surface = t.r + h;
  float depth = max(surface - ground, 0.0);
  bool ocean = t.a > 0.5 && ground < 0.0;

  // land: baked hillshade; dim + wet-look in storms
  vec3 col = land;
  col *= mix(1.0, 0.82, uWetGround * (1.0 - step(0.5, t.a)));

  // game: low ground that the sea will reach soon glows orange
  if (uRisk > -50.0 && t.a < 0.5 && h < uWetMin + 0.05) {
    float sp = texelFetch(uSpill, clamp(ivec2(floor(c + 0.5)), ivec2(0), uGrid - 1), 0).r;
    if (sp < uRisk && sp > ground - 0.5) {
      float near = 1.0 - smoothstep(0.0, 1.2, sp - (uRisk - 1.2));
      col = mix(col, vec3(1.0, 0.52, 0.16), (0.3 + 0.12 * sin(uTime * 3.0)) * (0.5 + 0.5 * near));
    }
  }

  // ---- water ----
  float wet = smoothstep(uWetMin, uWetMin + 0.2, h);
  if (wet > 0.001) {
    // smooth (bilinear) surface gradient so lighting doesn't show the 30 m grid
    float sx = (surfB(c + vec2(1, 0)) - surfB(c - vec2(1, 0))) / (2.0 * uCell);
    float sy = (surfB(c + vec2(0, 1)) - surfB(c - vec2(0, 1))) / (2.0 * uCell);
    float fw = length(fwidth(vWorld.xz)) * 1000.0; // meters per pixel
    float detail = 1.0 - smoothstep(5.0, 16.0, fw);
    vec2 vel = w.gb;
    float speed = length(vel);
    vec2 wp = vWorld.xz * 6.0;
    vec2 flow = vel * uTime * 0.004;
    vec2 wa = wp * 3.0 + vec2(uTime * 0.21, uTime * 0.13) - flow * 30.0;
    vec2 wb = wp * 7.0 - vec2(uTime * 0.17, -uTime * 0.23) - flow * 60.0;
    // gradient of two octaves of noise -> ripple normal
    float e = 0.15;
    float n1 = (noise(wa + vec2(e, 0)) - noise(wa - vec2(e, 0))) + 0.5 * (noise(wb + vec2(e, 0)) - noise(wb - vec2(e, 0)));
    float n2 = (noise(wa + vec2(0, e)) - noise(wa - vec2(0, e))) + 0.5 * (noise(wb + vec2(0, e)) - noise(wb - vec2(0, e)));
    n1 = n1 * 1.5 + 0.5; n2 = n2 * 1.5 + 0.5;
    float ripple = ((ocean ? 0.18 : 0.07) + 0.25 * smoothstep(0.3, 3.0, speed)) * mix(0.12, 1.0, detail);
    float heap0 = surface - uSea;
    float relief = uExag * 6.0 * (ocean ? 1.0 + uSurgeExag * smoothstep(0.5, 3.0, heap0) : 1.0) * mix(0.3, 1.0, detail);
    vec3 n = normalize(vec3(-sx * relief + (n1 - 0.5) * ripple, 1.0, -sy * relief + (n2 - 0.5) * ripple));

    vec3 deepC, shallowC;
    float absorb;
    if (ocean) {
      deepC = vec3(0.035, 0.14, 0.26); shallowC = vec3(0.20, 0.52, 0.58); absorb = 5.0;
    } else {
      deepC = vec3(0.03, 0.20, 0.52); shallowC = vec3(0.18, 0.62, 0.95); absorb = 1.6;
    }
    float a = 1.0 - exp(-depth / absorb);
    vec3 seen = land * mix(vec3(0.75, 0.9, 1.0), vec3(1.0), 0.0);
    vec3 wc = mix(seen * shallowC * 1.6, deepC, a);
    if (!ocean) wc = mix(wc, shallowC, 0.35 * (1.0 - a));

    vec3 V = normalize(cameraPosition - vWorld);
    float fres = pow(1.0 - max(dot(n, V), 0.0), 4.0);
    vec3 R = reflect(-V, n);
    float spec = pow(max(dot(R, normalize(uSun)), 0.0), 70.0) * (1.0 - uStorm * 0.85) * mix(0.25, 1.0, detail);
    wc = mix(wc, uSky, 0.15 + 0.55 * fres);
    wc += vec3(1.0, 0.95, 0.85) * spec * 0.9;

    // foam: fast, shallow flow + surf line. Faded out when the pattern would alias.
    float foamN = noise(wp * 5.0 - flow * 40.0 + uTime * 0.05) * noise(wp * 2.0 + vec2(uTime * 0.07, 0.0));
    float fast = ocean ? smoothstep(2.5, 6.0, speed) * smoothstep(8.0, 1.0, depth) : smoothstep(1.0, 3.5, speed) * smoothstep(6.0, 1.0, depth);
    float foam = fast * smoothstep(0.12, 0.45, foamN);
    if (ocean) {
      float band = sin(depth * 2.2 - uTime * 1.6 + n1 * 4.0);
      foam = max(foam, smoothstep(3.0, 0.3, depth) * smoothstep(0.6, 1.0, band) * 0.75);
    }
    // surges: heaped-up water turns turbid, steep wave fronts break into whitecaps
    float heap = surface - uSea;
    wc = mix(wc, vec3(0.33, 0.58, 0.66), smoothstep(0.5, 8.0, heap) * 0.45);
    float steep = length(vec2(sx, sy));
    foam = max(foam, smoothstep(0.006, 0.025, steep) * smoothstep(1.0, 3.0, heap) * (0.5 + 0.5 * smoothstep(0.15, 0.45, foamN)));
    // far away the noise would alias into speckle: fall back to a soft, even whitening
    foam = mix(clamp(fast * 0.25 + smoothstep(0.004, 0.03, length(vec2(sx, sy))) * smoothstep(1.0, 3.0, heap) * 0.4, 0.0, 0.4), foam, detail);
    if (uDebug == 1.0) foam = 0.0;
    if (uDebug == 3.0) { gl_FragColor = vec4(vec3(clamp(heap * 0.1 + 0.5, 0.0, 1.0)), 1.0); return; }
    wc = mix(wc, vec3(0.93, 0.97, 1.0), clamp(foam, 0.0, 0.85));

    col = mix(col, wc, wet);
  }

  // lighting mood
  col *= mix(1.0, 0.62, uStorm);
  col += uFlash * vec3(0.55, 0.6, 0.75);

  // brush cursor
  if (uCursor.w > 0.5) {
    float d = length(c - uCursor.xy) / uCursor.z;
    float ring = smoothstep(0.08, 0.0, abs(d - 1.0)) + 0.12 * step(d, 1.0);
    vec3 rc = uCursor.w > 1.5 ? vec3(1.0, 0.65, 0.2) : vec3(0.4, 0.8, 1.0);
    col = mix(col, rc, clamp(ring, 0.0, 1.0) * 0.8);
  }

  float dist = length(cameraPosition - vWorld);
  col = mix(col, uFog, smoothstep(uFogNear, uFogFar, dist));
  gl_FragColor = vec4(col, 1.0);
}`;

const SKIRT_VERT = COMMON + /* glsl */ `
attribute vec2 st;
attribute float top;
attribute float shade;
varying float vY, vGround, vSurf, vShade;
varying vec3 vWorld;
void main() {
  ivec2 q = ivec2(floor(st * vec2(uGrid - 1) + 0.5));
  vec4 t = fetchT(q); vec4 w = fetchW(q);
  float ground = t.g;
  float surf = w.r > uWetMin ? t.r + w.r : ground;
  float y = top > 0.5 ? max(surf, ground) : ${SLAB_BOTTOM.toFixed(1)};
  vY = y; vGround = ground; vSurf = surf; vShade = shade;
  vec3 p = vec3(position.x, y * 0.001 * uExag, position.z);
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const SKIRT_FRAG = /* glsl */ `
uniform float uStorm;
uniform vec3 uFog;
uniform float uFogNear, uFogFar;
varying float vY, vGround, vSurf, vShade;
varying vec3 vWorld;
void main() {
  vec3 col;
  if (vY > vGround + 0.05) {
    float d = clamp((vSurf - vY) / 60.0, 0.0, 1.0);
    col = mix(vec3(0.16, 0.5, 0.78), vec3(0.03, 0.12, 0.3), d);
  } else {
    float k = clamp((vGround - vY) / 160.0, 0.0, 1.0);
    float strata = 0.06 * sin(vY * 0.35) + 0.04 * sin(vY * 1.3);
    col = mix(vec3(0.47, 0.38, 0.29), vec3(0.2, 0.16, 0.14), k) * (1.0 + strata);
  }
  col *= vShade * mix(1.0, 0.65, uStorm);
  float dist = length(cameraPosition - vWorld);
  col = mix(col, uFog, smoothstep(uFogNear, uFogFar, dist));
  gl_FragColor = vec4(col, 1.0);
}`;

const RAIN_VERT = /* glsl */ `
attribute float seed;
uniform float uTime, uSize, uLen;
uniform vec3 uCenter;
varying float vA;
void main() {
  vec3 p = position;
  float fall = mod(p.y - uTime * (0.9 + 0.2 * seed), 1.0);
  vec3 wp = uCenter + vec3(p.x - 0.5, fall - 0.5, p.z - 0.5) * vec3(uSize, uSize * 0.7, uSize);
  wp.y -= seed * uLen; // second vertex of each pair is offset down
  wp.x += seed * uLen * 0.12;
  vA = 1.0 - seed;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;
const RAIN_FRAG = /* glsl */ `
uniform float uOpacity;
varying float vA;
void main() { gl_FragColor = vec4(0.78, 0.86, 0.98, uOpacity * (0.35 + 0.65 * vA)); }`;

export class World {
  constructor(canvas, grid, sim, mapTex) {
    this.grid = grid;
    this.sim = sim;
    const renderer = sim.r;
    this.renderer = renderer;
    this.Wkm = (grid.w - 1) * grid.cell / 1000;
    this.Hkm = (grid.h - 1) * grid.cell / 1000;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.05, 400);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.minDistance = 0.6;
    this.controls.maxDistance = 90;
    this.controls.screenSpacePanning = false;
    this.controls.zoomToCursor = true;

    const u = (v) => ({ value: v });
    this.uniforms = {
      uTerrain: u(sim.terrainTex), uWater: u(sim.waterTex), uMap: u(mapTex),
      uGrid: u(new THREE.Vector2(grid.w, grid.h)), uExag: u(2.2), uWetMin: u(0.06),
      uTime: u(0), uStorm: u(0), uFlash: u(0), uCell: u(grid.cell), uWetGround: u(0), uSea: u(0), uSurgeExag: u(3.0),
      uSun: u(new THREE.Vector3(-0.5, 0.75, -0.45)), uSky: u(new THREE.Vector3(0.72, 0.82, 0.92)),
      uFog: u(new THREE.Vector3(0.07, 0.09, 0.12)), uFogNear: u(60), uFogFar: u(160),
      uCursor: u(new THREE.Vector4()), uDebug: u(0), uRisk: u(-100), uSpill: u(null),
    };

    const spillTex = new THREE.DataTexture(grid.spill, grid.w, grid.h, THREE.RedFormat, THREE.FloatType);
    spillTex.needsUpdate = true;
    this.uniforms.uSpill.value = spillTex;

    // terrain mesh at sim resolution (half on small screens)
    const mobile = Math.min(window.innerWidth, window.innerHeight) < 600 || /Mobi|Android/i.test(navigator.userAgent);
    const step = mobile ? 2 : 1;
    const geo = new THREE.PlaneGeometry(this.Wkm, this.Hkm, Math.floor((grid.w - 1) / step), Math.floor((grid.h - 1) / step));
    geo.rotateX(-Math.PI / 2);
    this.terrainMat = new THREE.ShaderMaterial({ vertexShader: TERRAIN_VERT, fragmentShader: TERRAIN_FRAG, uniforms: this.uniforms });
    this.terrain = new THREE.Mesh(geo, this.terrainMat);
    this.terrain.frustumCulled = false;
    this.scene.add(this.terrain);

    this.scene.add(this.buildSkirt());
    this.scene.add(this.buildShadow());
    this.rain = this.buildRain();
    this.scene.add(this.rain);

    this.home();
  }

  buildSkirt() {
    const { w, h } = this.grid;
    const pos = [], st = [], top = [], shade = [], idx = [];
    const side = (n, f, s) => {
      const base = pos.length / 3;
      for (let i = 0; i < n; i++) {
        const [u, v] = f(i / (n - 1));
        const x = (u - 0.5) * this.Wkm, z = (v - 0.5) * this.Hkm;
        for (const tp of [1, 0]) { pos.push(x, 0, z); st.push(u, v); top.push(tp); shade.push(s); }
        if (i < n - 1) {
          const a = base + i * 2;
          idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
        }
      }
    };
    side(w, (t) => [t, 1], 1.0); // south (faces camera by default)
    side(h, (t) => [1, 1 - t], 0.78); // east
    side(w, (t) => [1 - t, 0], 0.6); // north
    side(h, (t) => [0, t], 0.85); // west
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('st', new THREE.Float32BufferAttribute(st, 2));
    g.setAttribute('top', new THREE.Float32BufferAttribute(top, 1));
    g.setAttribute('shade', new THREE.Float32BufferAttribute(shade, 1));
    g.setIndex(idx);
    const m = new THREE.ShaderMaterial({
      vertexShader: SKIRT_VERT, fragmentShader: SKIRT_FRAG, uniforms: this.uniforms, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(g, m);
    mesh.frustumCulled = false;
    return mesh;
  }

  buildShadow() {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const x = c.getContext('2d');
    const gr = x.createRadialGradient(64, 64, 10, 64, 64, 64);
    gr.addColorStop(0, 'rgba(0,0,0,0.55)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = gr; x.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    const m = new THREE.Mesh(new THREE.PlaneGeometry(this.Wkm * 1.9, this.Hkm * 1.5),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    m.position.y = (SLAB_BOTTOM * 0.001 * 2.2) - 0.6;
    this.shadow = m;
    return m;
  }

  buildRain() {
    const N = 4500;
    const pos = new Float32Array(N * 2 * 3), seed = new Float32Array(N * 2);
    for (let i = 0; i < N; i++) {
      const x = Math.random(), y = Math.random(), z = Math.random();
      for (let k = 0; k < 2; k++) { pos.set([x, y, z], (i * 2 + k) * 3); seed[i * 2 + k] = k; }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
    this.rainU = { uTime: { value: 0 }, uSize: { value: 5 }, uLen: { value: 0.1 }, uCenter: { value: new THREE.Vector3() }, uOpacity: { value: 0 } };
    const m = new THREE.ShaderMaterial({ vertexShader: RAIN_VERT, fragmentShader: RAIN_FRAG, uniforms: this.rainU, transparent: true, depthWrite: false });
    const l = new THREE.LineSegments(g, m);
    l.frustumCulled = false;
    l.visible = false;
    return l;
  }

  setExag(e) {
    this.uniforms.uExag.value = e;
    this.shadow.position.y = SLAB_BOTTOM * 0.001 * e - 0.6;
  }

  home() {
    // looking north-east over the city from above the Pacific
    this.flyTo(this.texelToWorld(430, 420, 0), 21, 0.92, -0.5, true);
  }

  flyTo(target, dist, polar, azimuth, instant = false) {
    const t = target.clone();
    // portrait screens need to back off to fit the same view
    if (this.camera.aspect < 1) dist *= Math.min(2.4, Math.pow(1 / this.camera.aspect, 0.8));
    const off = new THREE.Vector3(
      Math.sin(polar) * Math.sin(azimuth), Math.cos(polar), Math.sin(polar) * Math.cos(azimuth),
    ).multiplyScalar(dist);
    const pos = t.clone().add(off);
    if (instant) {
      this.controls.target.copy(t); this.camera.position.copy(pos); this.controls.update();
      this.anim = null;
      return;
    }
    this.anim = { t0: performance.now(), dur: 1600, fromT: this.controls.target.clone(), fromP: this.camera.position.clone(), toT: t, toP: pos };
  }

  texelToWorld(tx, ty, elev) {
    return new THREE.Vector3(
      (tx / (this.grid.w - 1) - 0.5) * this.Wkm,
      elev * 0.001 * this.uniforms.uExag.value,
      (ty / (this.grid.h - 1) - 0.5) * this.Hkm,
    );
  }

  worldToTexel(x, z) {
    return [(x / this.Wkm + 0.5) * (this.grid.w - 1), (z / this.Hkm + 0.5) * (this.grid.h - 1)];
  }

  /** ray-march against the CPU height mirror; returns texel coords or null */
  pick(ndcX, ndcY, heightAt) {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const o = ray.ray.origin, d = ray.ray.direction;
    const ex = this.uniforms.uExag.value * 0.001;
    let prev = 0;
    const maxT = 300;
    let stepT = 0.02;
    for (let t = 0; t < maxT; t += stepT) {
      const x = o.x + d.x * t, y = o.y + d.y * t, z = o.z + d.z * t;
      const [tx, ty] = this.worldToTexel(x, z);
      stepT = Math.max(0.01, t * 0.004);
      if (tx < 0 || ty < 0 || tx > this.grid.w - 1 || ty > this.grid.h - 1) { prev = t; continue; }
      if (y <= heightAt(tx, ty) * ex) {
        // refine
        let a = prev, b = t;
        for (let i = 0; i < 12; i++) {
          const m = (a + b) / 2;
          const [mx, my] = this.worldToTexel(o.x + d.x * m, o.z + d.z * m);
          if (o.y + d.y * m <= heightAt(mx, my) * ex) b = m; else a = m;
        }
        return this.worldToTexel(o.x + d.x * b, o.z + d.z * b);
      }
      prev = t;
    }
    return null;
  }

  resize(w, h, offsetX = 0) {
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // shift the projection centre so the map isn't hidden under the side panel
    if (offsetX) this.camera.setViewOffset(w, h, offsetX, 0, w, h); else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
  }

  render(time, rainAmt) {
    if (this.anim) {
      const k = Math.min(1, (performance.now() - this.anim.t0) / this.anim.dur);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      this.controls.target.lerpVectors(this.anim.fromT, this.anim.toT, e);
      this.camera.position.lerpVectors(this.anim.fromP, this.anim.toP, e);
      if (k >= 1) this.anim = null;
    }
    this.controls.update();
    this.uniforms.uTerrain.value = this.sim.terrainTex;
    this.uniforms.uWater.value = this.sim.waterTex;
    this.uniforms.uTime.value = time;
    this.uniforms.uSea.value = this.sim.sea;
    const dist = this.camera.position.distanceTo(this.controls.target);
    this.uniforms.uFogNear.value = dist * 2.2;
    this.uniforms.uFogFar.value = dist * 5 + 30;

    this.rain.visible = rainAmt > 0.01;
    if (this.rain.visible) {
      const ru = this.rainU;
      ru.uTime.value = time * 1.6;
      const center = this.camera.position.clone().lerp(this.controls.target, 0.7);
      ru.uCenter.value.copy(center);
      ru.uSize.value = dist * 0.6;
      ru.uLen.value = dist * 0.02;
      ru.uOpacity.value = Math.min(0.2, 0.05 + rainAmt * 0.15);
    }
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, this.camera);
  }
}
