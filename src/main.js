import * as THREE from 'three';
import { Sim, OCEAN_FLOOR_CLAMP } from './sim.js';
import { World } from './render.js';
import { makeGeo } from './geo.js';
import { PLACES, SCENARIOS } from './places.js';
import { Sound } from './audio.js';

const $ = (id) => document.getElementById(id);
const fmt = new Intl.NumberFormat('en-US');
const MMH = 1 / 3.6e6; // mm/h -> m/s
// Sea level on the slider is measured from today's average high tide (MHHW), which at the
// Golden Gate is ~0.83 m above mean sea level (the terrain datum).
const DATUM = 0.83;

// ---------------------------------------------------------------- loading
async function load(hiRes) {
  let done = 0;
  const total = 3;
  const tick = () => { done++; $('loadBar').style.width = (done / total * 100) + '%'; };
  const meta = await (await fetch('/data/meta.json')).json(); tick();
  const gridP = fetch('/data/grid.dat').then(async (res) => {
    if (!res.ok) throw new Error('grid ' + res.status);
    const raw = res.body.pipeThrough(new DecompressionStream('gzip'));
    const buf = await new Response(raw).arrayBuffer();
    tick();
    return buf;
  });
  const loadTex = (url) => new Promise((res, rej) => new THREE.TextureLoader().load(url, res, undefined, rej));
  const mapP = (hiRes ? loadTex('/data/map@2x.jpg').catch(() => loadTex('/data/map.jpg')) : loadTex('/data/map.jpg'))
    .then((t) => { tick(); return t; });
  const [buf, map] = await Promise.all([gridP, mapP]);
  const N = meta.w * meta.h;
  const terr = new Int16Array(buf, 0, N);
  const ocean = new Uint8Array(buf, N * 2, N);
  const cells = new Uint8Array(buf, N * 3, N);
  const spillQ = new Int16Array(buf.slice(N * 4, N * 6));
  const spill = new Float32Array(N);
  for (let i = 0; i < N; i++) spill[i] = spillQ[i] * meta.heightUnit;
  const elev = new Float32Array(N);
  for (let i = 0; i < N; i++) elev[i] = terr[i] * meta.heightUnit;
  map.flipY = false;
  map.colorSpace = THREE.NoColorSpace;
  map.anisotropy = 8;
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  return { meta, grid: { w: meta.w, h: meta.h, cell: meta.cell, elev, ocean, buildings: cells, spill }, map };
}

// ---------------------------------------------------------------- app
const state = {
  seaTarget: 0, rain: 0, tool: 'look', paused: false, speed: 16, drain: 8,
  tsunami: null, tsunamiAmp: 10, pin: null, scenario: 'today', started: false,
};

function seaFromSlider(v) {
  const x = v / 1000;
  if (x <= 0.5) return x / 0.5 * 5;
  if (x <= 0.8) return 5 + (x - 0.5) / 0.3 * 15;
  return 20 + (x - 0.8) / 0.2 * 60;
}
function sliderFromSea(s) {
  if (s <= 5) return s / 5 * 0.5 * 1000;
  if (s <= 20) return (0.5 + (s - 5) / 15 * 0.3) * 1000;
  return (0.8 + (Math.min(s, 80) - 20) / 60 * 0.2) * 1000;
}
function rainLabel(r) {
  if (r <= 0) return 'clear';
  if (r < 4) return 'drizzle';
  if (r < 12) return 'steady rain';
  if (r < 30) return 'downpour';
  if (r < 60) return 'atmospheric river';
  if (r < 100) return 'record-breaking';
  return 'biblical';
}
function fmtDuration(s) {
  if (s < 60) return Math.round(s) + ' s';
  const m = s / 60;
  if (m < 60) return Math.round(m) + ' min';
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${Math.round(m % 60)} min`;
  return `${(h / 24).toFixed(1)} days`;
}
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2400);
}
function setRangeFill(el) {
  const p = (el.value - el.min) / (el.max - el.min) * 100;
  el.style.setProperty('--p', p + '%');
}

async function main() {
  const canvas = $('gl');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    if (!renderer.capabilities.isWebGL2) throw new Error('webgl2');
  } catch (e) {
    $('nogl').classList.remove('hidden');
    $('intro').classList.add('hidden');
    return;
  }
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  const smallDevice = Math.min(window.innerWidth, window.innerHeight) < 600 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, smallDevice ? 1.5 : 2));
  if (smallDevice) { state.speed = 6; $('speed').value = 6; }
  renderer.setClearColor(0x000000, 0);

  let data;
  try {
    data = await load(renderer.capabilities.maxTextureSize >= 8192 && !smallDevice);
  } catch (e) {
    $('loadTxt').textContent = 'Could not load the terrain. Refresh to try again.';
    console.error(e);
    return;
  }
  const { meta, grid, map } = data;
  $('bldCount').textContent = fmt.format(Math.round(meta.buildings / 1000) * 1000) + '+';
  const geo = makeGeo(meta);
  const sim = new Sim(renderer, grid);
  sim.reset(DATUM);
  if (!sim.floatOK) {
    $('nogl').classList.remove('hidden'); $('intro').classList.add('hidden');
    return;
  }
  const world = new World(canvas, grid, sim, map);
  const sound = new Sound();

  // CPU mirror of ground height (for picking + wall tool) ----------------
  const ground = grid.elev.slice();
  const orig = grid.elev;
  const W = grid.w, H = grid.h;
  const heightAt = (x, y) => {
    const i = Math.max(0, Math.min(W - 2, Math.floor(x))), j = Math.max(0, Math.min(H - 2, Math.floor(y)));
    const fx = Math.min(1, Math.max(0, x - i)), fy = Math.min(1, Math.max(0, y - j));
    const g = (a, b) => {
      const k = b * W + a;
      return grid.ocean[k] ? Math.max(ground[k], sim.sea) : ground[k];
    };
    return (g(i, j) * (1 - fx) + g(i + 1, j) * fx) * (1 - fy) + (g(i, j + 1) * (1 - fx) + g(i + 1, j + 1) * fx) * fy;
  };
  const wallCPU = (cx, cy, r, amount) => {
    const r0 = Math.ceil(r);
    let cost = 0;
    for (let y = Math.max(0, Math.floor(cy - r0)); y <= Math.min(H - 1, cy + r0); y++) {
      for (let x = Math.max(0, Math.floor(cx - r0)); x <= Math.min(W - 1, cx + r0); x++) {
        const d = Math.hypot(x - cx, y - cy) / r;
        if (d >= 1) continue;
        const t = Math.min(1, Math.max(0, (d - 0.6) / 0.4));
        const k = 1 - t * t * (3 - 2 * t);
        const i = y * W + x;
        const target = Math.max(orig[i], 0) + 8;
        const before = ground[i];
        ground[i] = Math.min(ground[i] + amount * k, Math.max(target, ground[i]));
        cost += ground[i] - before;
      }
    }
    return cost; // cell-metres of wall added
  };

  /** sea-level rise (m above today's high tide) at which the sea reaches this cell, ignoring seawalls */
  const floodsAt = (tx, ty) => {
    const i = Math.max(0, Math.min(H - 1, Math.round(ty))) * W + Math.max(0, Math.min(W - 1, Math.round(tx)));
    return Math.max(0, grid.spill[i] - DATUM);
  };
  const fmtRise = (m) => m < 10 ? `+${m.toFixed(1)} m` : `+${Math.round(m)} m`;

  // labels ------------------------------------------------------------------
  const labelsEl = $('labels');
  const labels = PLACES.map((p) => {
    const [tx, ty] = geo.lonLatToTexel(p.lon, p.lat);
    const el = document.createElement('div');
    el.className = 'lbl';
    el.innerHTML = `${p.name}<i></i>`;
    labelsEl.appendChild(el);
    return { ...p, tx, ty, el, sub: el.querySelector('i'), probe: null };
  });
  let pinLabel = null;

  function placeStatus(r, kind, l) {
    if (!r) return ['', ''];
    if (kind === 'info') return ['', ''];
    const depth = r.surface - r.ground;
    if (r.h > 0.15 && depth > 0.15) {
      if (depth > 3) return [`${depth.toFixed(depth > 10 ? 0 : 1)} m underwater`, 'deep wet'];
      return [`flooded ${depth.toFixed(1)} m`, 'wet'];
    }
    const above = r.ground - sim.sea;
    if (l && l === pinLabel) return [`dry · floods at ${fmtRise(floodsAt(l.tx, l.ty))} sea rise`, ''];
    if (above < 12 && (state.seaTarget > 0 || state.tsunami)) return [`dry · ${Math.max(0, above).toFixed(1)} m to spare`, ''];
    return ['', ''];
  }

  // UI: scenarios -------------------------------------------------------------
  const scWrap = $('scenarios');
  for (const s of SCENARIOS) {
    const b = document.createElement('button');
    b.dataset.id = s.id;
    const sub = s.tsunami ? `${s.tsunami} m wave` : s.rain && !s.sea ? `${s.rain} mm/h` : `+${s.sea} m`;
    b.innerHTML = `${s.name}<em>${sub}</em>`;
    b.onclick = () => applyScenario(s.id);
    scWrap.appendChild(b);
  }
  function markScenario(id) {
    state.scenario = id;
    for (const b of scWrap.children) b.classList.toggle('on', b.dataset.id === id);
    const s = SCENARIOS.find((x) => x.id === id);
    $('blurb').textContent = s ? s.blurb : 'Custom scenario.';
  }
  function applyScenario(id, fromHash = false) {
    const s = SCENARIOS.find((x) => x.id === id);
    if (!s) return;
    markScenario(id);
    // lowering the sea from a big flood: restart so the land drains cleanly
    if (DATUM + s.sea < sim.sea - 0.5) { sim.resetWater(DATUM + s.sea); state.tsunami = null; }
    setSea(s.sea);
    setRain(s.rain);
    if (s.tsunami) {
      state.tsunamiAmp = s.tsunami; $('tsunami').value = s.tsunami; updateTsunamiLabel();
      sendTsunami();
      world.flyTo(world.texelToWorld(160, 900, 0), 14, 1.0, -1.15);
    } else if (s.sea >= 20) {
      world.flyTo(world.texelToWorld(470, 750, 0), 34, 0.85, -0.3);
    } else if (s.rain >= 60) {
      world.flyTo(world.texelToWorld(420, 1050, 0), 20, 0.9, -0.6);
    } else if (!fromHash && s.sea > 0) {
      world.flyTo(world.texelToWorld(560, 430, 0), 9, 0.95, -0.2);
    }
    sound.ensure();
  }

  // sea / rain / tsunami controls --------------------------------------------
  const seaEl = $('sea'), rainEl = $('rain');
  function setSea(v, fromSlider = false) {
    state.seaTarget = v;
    if (!fromSlider) seaEl.value = sliderFromSea(v);
    setRangeFill(seaEl);
    $('seaVal').textContent = `+${v < 10 ? v.toFixed(1) : Math.round(v)} m`;
    $('seaFt').textContent = `${fmt.format(Math.round(v * 3.281))} ft`;
  }
  function setRain(v, fromSlider = false) {
    state.rain = v;
    if (!fromSlider) rainEl.value = v;
    setRangeFill(rainEl);
    $('rainVal').textContent = `${Math.round(v)} mm/h`;
    $('rainLbl').textContent = rainLabel(v);
    document.body.classList.toggle('storm', v >= 25);
  }
  seaEl.oninput = () => {
    let v = seaFromSlider(+seaEl.value);
    v = v < 10 ? Math.round(v * 10) / 10 : Math.round(v);
    setSea(v, true); markScenario('custom');
  };
  seaEl.onchange = () => {
    if (DATUM + state.seaTarget < sim.sea - 0.5) { sim.resetWater(DATUM + state.seaTarget); state.tsunami = null; }
  };
  rainEl.oninput = () => { setRain(+rainEl.value, true); markScenario('custom'); sound.ensure(); };
  function updateTsunamiLabel() { $('tsuAmp').textContent = `${state.tsunamiAmp} m`; setRangeFill($('tsunami')); }
  $('tsunami').oninput = () => { state.tsunamiAmp = +$('tsunami').value; updateTsunamiLabel(); };
  function sendTsunami() {
    state.tsunami = { t0: sim.time, amp: state.tsunamiAmp };
    toast(`A ${state.tsunamiAmp} m tsunami is coming in from the Pacific`);
    sound.ensure(); sound.rumble();
  }
  $('tsunamiBtn').onclick = () => {
    sendTsunami(); markScenario('custom');
    world.flyTo(world.texelToWorld(160, 900, 0), 14, 1.0, -1.15);
  };

  // tools ----------------------------------------------------------------------
  const hints = {
    look: 'Drag to orbit, right-drag to pan, scroll to zoom.',
    rain: 'Click and drag to dump a cloudburst exactly where you want it.',
    wall: 'Drag along the shore to build a seawall up to 8 m tall. Zoom in for thinner walls.',
    bomb: 'Click anywhere to drop a 20 m column of water. Pure chaos.',
  };
  function selectTool(name) {
    state.tool = name;
    for (const c of $('tools').children) c.classList.toggle('on', c.dataset.tool === name);
    $('toolHint').textContent = hints[name];
    document.body.classList.remove('tool-rain', 'tool-wall', 'tool-bomb');
    if (name !== 'look') document.body.classList.add('tool-' + name);
  }
  for (const b of $('tools').children) b.onclick = () => selectTool(b.dataset.tool);
  window.addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('input, textarea')) return;
    const map = { 1: 'look', 2: 'wall', 3: 'rain', 4: 'bomb' };
    const t = map[e.key];
    if (t && !(state.game && (t === 'rain' || t === 'bomb'))) selectTool(t);
    if (e.key === ' ' && state.started) { e.preventDefault(); $('pauseBtn').click(); }
  });

  // settings
  $('speed').oninput = (e) => { state.speed = +e.target.value; setRangeFill(e.target); };
  $('exag').oninput = (e) => { world.setExag(e.target.value / 10); setRangeFill(e.target); };
  $('drain').oninput = (e) => { state.drain = +e.target.value; $('drainVal').textContent = state.drain; setRangeFill(e.target); };
  $('labelsOn').onchange = (e) => labelsEl.classList.toggle('off', !e.target.checked);
  $('soundOn').onchange = (e) => sound.setEnabled(e.target.checked);
  for (const el of document.querySelectorAll('input[type=range]')) setRangeFill(el);

  $('resetBtn').onclick = () => {
    sim.reset(DATUM); ground.set(orig); state.tsunami = null;
    setSea(0); setRain(0); markScenario('today');
    toast('Back to today');
  };
  $('pauseBtn').onclick = () => {
    state.paused = !state.paused;
    $('pauseBtn').textContent = state.paused ? 'Play' : 'Pause';
  };
  $('aboutBtn').onclick = () => $('about').classList.remove('hidden');
  $('aboutClose').onclick = () => $('about').classList.add('hidden');
  $('about').onclick = (e) => { if (e.target.id === 'about') $('about').classList.add('hidden'); };
  $('sheetToggle').onclick = () => $('panel').classList.toggle('collapsed');
  if (window.innerWidth <= 760) $('panel').classList.add('collapsed');

  // cinematic: slowly raise the sea to +75 m while the camera circles -----------------
  function startCine() {
    ground.set(orig); sim.reset(DATUM); state.tsunami = null;
    setRain(0); markScenario('custom');
    state.cine = { t0: performance.now() };
    state.paused = false;
    document.body.classList.add('cine');
    world.flyTo(world.texelToWorld(430, 560, 0), 30, 0.95, -0.5);
    world.controls.autoRotate = true;
    world.controls.autoRotateSpeed = 0.35;
    sound.ensure();
  }
  function stopCine() {
    if (!state.cine) return;
    state.cine = null;
    document.body.classList.remove('cine');
    world.controls.autoRotate = false;
  }
  $('cineBtn').onclick = startCine;
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') stopCine(); });
  canvas.addEventListener('dblclick', stopCine);

  // pointer: painting + hover ---------------------------------------------------
  const pointer = { x: 0, y: 0, ndc: new THREE.Vector2(), down: false, over: false, texel: null };
  function updatePointer(e) {
    const r = canvas.getBoundingClientRect();
    pointer.x = e.clientX; pointer.y = e.clientY;
    pointer.ndc.set((e.clientX - r.left) / r.width * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }
  canvas.addEventListener('pointerdown', (e) => {
    updatePointer(e);
    if (state.tool === 'bomb' && e.button === 0) {
      const t = world.pick(pointer.ndc.x, pointer.ndc.y, heightAt);
      if (t) { state.pendingBomb = t; sound.ensure(); sound.rumble(); }
      return;
    }
    if (state.tool !== 'look' && e.button === 0) {
      pointer.down = true;
      world.controls.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      sound.ensure();
    }
  });
  canvas.addEventListener('pointermove', (e) => { updatePointer(e); pointer.over = true; });
  const up = () => { pointer.down = false; world.controls.enabled = true; };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('pointerleave', () => { pointer.over = false; $('tip').style.display = 'none'; });

  function brushRadius() {
    const dist = world.camera.position.distanceTo(world.controls.target);
    return Math.max(3, Math.min(60, dist * 1000 * 0.025 / grid.cell));
  }

  // address search ----------------------------------------------------------------
  const searchEl = $('search'), resultsEl = $('results');
  let searchTimer, searchSeq = 0;
  searchEl.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = searchEl.value.trim();
    if (q.length < 3) { resultsEl.classList.remove('show'); return; }
    searchTimer = setTimeout(() => doSearch(q), 450);
  });
  searchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { clearTimeout(searchTimer); doSearch(searchEl.value.trim(), true); }
    if (e.key === 'Escape') resultsEl.classList.remove('show');
  });
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.search')) resultsEl.classList.remove('show'); });
  async function doSearch(q, pickFirst = false) {
    if (!q) return;
    const seq = ++searchSeq;
    const [a, b, c, d] = meta.bbox;
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=6&bbox=${a},${b},${c},${d}&lat=37.70&lon=-122.45`;
    let feats = [];
    try {
      const r = await fetch(url);
      feats = (await r.json()).features || [];
    } catch { /* offline */ }
    if (seq !== searchSeq) return;
    feats = feats.filter((f) => geo.inside(...f.geometry.coordinates));
    resultsEl.innerHTML = '';
    if (!feats.length) {
      resultsEl.innerHTML = '<div class="none">Nothing found inside the map (SF to Half Moon Bay).</div>';
    }
    for (const f of feats) {
      const p = f.properties;
      const name = [p.housenumber, p.street].filter(Boolean).join(' ') || p.name || p.street || 'Unnamed place';
      const sub = [p.name && p.street ? p.name : null, p.district, p.city].filter(Boolean).join(', ');
      const btn = document.createElement('button');
      btn.innerHTML = `${escapeHtml(name)}<small>${escapeHtml(sub)}</small>`;
      btn.onclick = () => { setPin(f.geometry.coordinates[0], f.geometry.coordinates[1], name); resultsEl.classList.remove('show'); searchEl.blur(); };
      resultsEl.appendChild(btn);
    }
    resultsEl.classList.add('show');
    if (pickFirst && feats.length) resultsEl.firstChild.click();
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function setPin(lon, lat, name, fly = true) {
    const [tx, ty] = geo.lonLatToTexel(lon, lat);
    if (!pinLabel) {
      const el = document.createElement('div');
      el.className = 'lbl pin';
      labelsEl.appendChild(el);
      pinLabel = { el, kind: 'spot' };
    }
    Object.assign(pinLabel, { tx, ty, name, lon, lat, probe: null });
    pinLabel.el.innerHTML = `${escapeHtml(name)}<i>checking…</i>`;
    pinLabel.sub = pinLabel.el.querySelector('i');
    state.pin = { lon, lat, name };
    if (fly) world.flyTo(world.texelToWorld(tx, ty, heightAt(tx, ty)), 4.5, 0.9, -0.4);
    const fa = floodsAt(tx, ty);
    toast(fa < 0.05 ? `${name} is already at the water's edge` : `${name} goes underwater at ${fmtRise(fa)} of sea level rise`);
    writeHash();
  }

  // share + screenshot ----------------------------------------------------------------
  function writeHash() {
    const p = new URLSearchParams();
    if (state.scenario && state.scenario !== 'custom' && state.scenario !== 'today') p.set('s', state.scenario);
    else {
      if (state.seaTarget) p.set('sea', state.seaTarget);
      if (state.rain) p.set('rain', state.rain);
    }
    if (state.pin) p.set('pin', `${state.pin.lat.toFixed(5)},${state.pin.lon.toFixed(5)},${state.pin.name}`);
    const h = p.toString();
    history.replaceState(null, '', h ? '#' + h : location.pathname);
  }
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get('pin')) {
      const [lat, lon, ...rest] = p.get('pin').split(',');
      if (geo.inside(+lon, +lat)) setPin(+lon, +lat, rest.join(',') || 'Pinned spot', false);
    }
    if (p.get('s')) applyScenario(p.get('s'), true);
    else {
      if (p.get('sea')) { setSea(Math.max(0, Math.min(80, +p.get('sea') || 0))); markScenario('custom'); }
      if (p.get('rain')) { setRain(Math.max(0, Math.min(150, +p.get('rain') || 0))); markScenario('custom'); }
    }
    if (state.pin) {
      const [tx, ty] = geo.lonLatToTexel(state.pin.lon, state.pin.lat);
      world.flyTo(world.texelToWorld(tx, ty, heightAt(tx, ty)), 4.5, 0.9, -0.4, true);
    }
  }
  $('shareBtn').onclick = async () => {
    writeHash();
    const url = location.href;
    const text = shareText();
    try {
      if (navigator.share && matchMedia('(pointer: coarse)').matches) { await navigator.share({ title: 'SF Underwater', text, url }); return; }
      await navigator.clipboard.writeText(url);
      toast('Link copied. Send it to someone who lives in the Marina.');
    } catch { toast(url); }
  };
  function shareText() {
    const s = lastStats;
    const parts = [];
    if (state.seaTarget) parts.push(`+${state.seaTarget} m sea level`);
    if (state.rain) parts.push(`${state.rain} mm/h of rain`);
    if (s) parts.push(`${fmt.format(Math.round(s.buildings))} buildings flooded`);
    return parts.length ? `SF Underwater: ${parts.join(', ')}` : 'SF Underwater: how much would it take to drown San Francisco?';
  }
  let wantShot = false;
  $('shotBtn').onclick = () => { wantShot = true; };
  function captureShot() {
    const src = renderer.domElement;
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    const x = c.getContext('2d');
    const bg = x.createRadialGradient(c.width / 2, c.height * 0.35, 0, c.width / 2, c.height * 0.35, c.width * 0.8);
    bg.addColorStop(0, '#1a2736'); bg.addColorStop(1, '#07090c');
    x.fillStyle = bg; x.fillRect(0, 0, c.width, c.height);
    x.drawImage(src, 0, 0);
    const s = Math.max(1, c.width / 1400);
    const pad = 28 * s;
    const grad = x.createLinearGradient(0, c.height - 160 * s, 0, c.height);
    grad.addColorStop(0, 'rgba(0,0,0,0)'); grad.addColorStop(1, 'rgba(0,0,0,0.75)');
    x.fillStyle = grad; x.fillRect(0, c.height - 160 * s, c.width, 160 * s);
    x.fillStyle = '#fff';
    x.font = `700 ${34 * s}px "Space Grotesk", sans-serif`;
    const head = state.seaTarget ? `San Francisco at +${state.seaTarget} m` : state.rain ? `San Francisco in ${state.rain} mm/h of rain` : 'San Francisco';
    x.fillText(head, pad, c.height - pad - 34 * s);
    x.font = `500 ${18 * s}px Inter, sans-serif`;
    x.fillStyle = '#9fb1c4';
    const st = lastStats ? `${lastStats.floodedKm2.toFixed(1)} km² of land underwater · ${fmt.format(Math.round(lastStats.buildings))} buildings flooded` : '';
    x.fillText(st, pad, c.height - pad);
    x.textAlign = 'right';
    x.font = `700 ${20 * s}px "Space Grotesk", sans-serif`;
    x.fillStyle = '#3fb6ff';
    x.fillText('SF UNDERWATER', c.width - pad, c.height - pad);
    c.toBlob((blob) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `sf-underwater-${state.seaTarget || 0}m.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Screenshot saved');
    }, 'image/png');
  }

  // game: Hold the Line ------------------------------------------------------------------
  const GAME = { LOSE: 10000, START: 400, INCOME: 80, SEC_PER_YEAR: 480, COST: 0.05 };
  let game = { budget: 0 };
  const seaForYear = (y) => 2.0 * Math.pow(Math.max(0, (y - 2025) / 75), 1.7);
  const money = (m) => (m >= 1000 ? `$${(m / 1000).toFixed(2)}B` : `$${Math.max(0, Math.round(m))}M`);
  const rnd = (a, b) => a + Math.random() * (b - a);
  let bestYear = 0;
  try { bestYear = +localStorage.getItem('sfu-best') || 0; } catch { /* storage blocked */ }

  function banner(msg, kind = '') {
    const b = $('banner');
    b.textContent = msg;
    b.className = 'banner show ' + kind;
    clearTimeout(banner._t);
    banner._t = setTimeout(() => b.classList.remove('show'), 3200);
  }

  function startGame() {
    stopCine();
    sim.reset(DATUM); ground.set(orig); state.tsunami = null;
    setSea(0); setRain(0); markScenario('custom');
    state.paused = false; $('pauseBtn').textContent = 'Pause';
    game = {
      t0: sim.time, year: 2025, lastYear: 2025, budget: GAME.START, spent: 0, over: false, peak: 0,
      nextStorm: 2025 + rnd(5, 9), storm: null, nextTsunami: 2025 + rnd(30, 55), tsunamiWarned: false,
      milestones: new Set(), brokeWarned: false,
    };
    state.game = true;
    document.body.classList.add('game');
    $('over').classList.add('hidden');
    selectTool('wall');
    world.home();
    setTimeout(() => banner('2025. The sea is rising. Orange ground floods first. Wall it off!', 'info'), 300);
    sound.ensure();
  }

  function endGame() {
    state.game = false;
    document.body.classList.remove('game');
    world.uniforms.uRisk.value = -100;
    setRain(0);
    selectTool('look');
  }

  function gameTick() {
    if (game.over) return;
    const y = 2025 + (sim.time - game.t0) / GAME.SEC_PER_YEAR;
    game.year = y;
    // yearly income, scaled by how much of the city is still dry
    while (Math.floor(y) > game.lastYear) {
      game.lastYear++;
      const health = 1 - Math.min(1, (lastStats ? lastStats.buildings : 0) / GAME.LOSE);
      game.budget += GAME.INCOME * (0.5 + 0.5 * health);
      if (game.budget > 0) game.brokeWarned = false;
    }
    // storms: king tide + surge + atmospheric river, getting nastier over time
    if (!game.storm && y >= game.nextStorm - 1.2 && !game.stormWarned) {
      game.stormWarned = true;
      banner('⚠ Winter storm incoming: storm surge + atmospheric river');
    }
    if (!game.storm && y >= game.nextStorm) {
      const k = Math.min(1, (y - 2025) / 120);
      game.storm = { y0: y, len: rnd(1.6, 2.6), surge: rnd(0.6, 1.0) + 0.8 * k, rain: rnd(25, 45) + 40 * k };
    }
    let surge = 0, rain = 0;
    if (game.storm) {
      const st = game.storm, e = (y - st.y0) / st.len;
      if (e >= 1) {
        game.storm = null; game.stormWarned = false;
        game.nextStorm = y + rnd(6, 11) * (y > 2100 ? 0.7 : 1);
      } else {
        const env = Math.sin(Math.PI * e);
        surge = st.surge * env; rain = st.rain * env;
      }
    }
    // tsunami: warned ahead, then the wave
    if (!game.tsunamiWarned && y >= game.nextTsunami - 1.5) {
      game.tsunamiWarned = true;
      banner('🌊 TSUNAMI WARNING: a wave is coming from the Pacific');
      sound.rumble();
    }
    if (game.tsunamiWarned && y >= game.nextTsunami) {
      state.tsunamiAmp = Math.round(rnd(5, 9) + Math.min(6, (y - 2025) / 25));
      state.tsunami = { t0: sim.time, amp: state.tsunamiAmp };
      game.nextTsunami = y + rnd(35, 60);
      game.tsunamiWarned = false;
    }
    setSea(Math.round((seaForYear(y) + surge) * 100) / 100);
    if (Math.abs(rain - state.rain) > 0.5) setRain(Math.round(rain));
    world.uniforms.uRisk.value = sim.sea + 1.2;

    for (const [yr, msg] of [[2050, 'Mid-century. Still standing.'], [2100, 'You made it to 2100! The sea is 2 m higher.'], [2150, '2150. Legendary.'], [2200, '2200. Is this even possible?']]) {
      if (y >= yr && !game.milestones.has(yr)) { game.milestones.add(yr); banner(msg, 'good'); }
    }

    $('gYear').textContent = Math.floor(y);
    $('gSea').textContent = surge > 0.05 ? `⚠ storm surge +${surge.toFixed(1)} m` : `sea +${seaForYear(y).toFixed(2)} m`;
    $('gBudget').textContent = money(game.budget);
    $('gBudget').classList.toggle('broke', game.budget <= 0);
  }

  function gameStats(st) {
    if (game.over) return;
    const b = Math.round(st.buildings);
    game.peak = Math.max(game.peak, b);
    $('gDmg').textContent = `${fmt.format(b)} / 10k buildings`;
    $('gBar').style.width = Math.min(100, b / GAME.LOSE * 100) + '%';
    if (b >= GAME.LOSE) gameOver(st);
  }

  function gameOver(st) {
    game.over = true;
    const yr = Math.floor(game.year);
    const isBest = yr > bestYear;
    if (isBest) { bestYear = yr; try { localStorage.setItem('sfu-best', String(yr)); } catch { /* ignore */ } }
    $('overKicker').textContent = isBest ? 'NEW BEST' : 'GAME OVER';
    $('overTitle').textContent = `San Francisco fell in ${yr}`;
    $('overSub').textContent = `You held back the sea for ${yr - 2025} years. ${fmt.format(GAME.LOSE)} buildings flooded with the sea ${seaForYear(game.year).toFixed(1)} m higher than today.${bestYear && !isBest ? ` Your best: ${bestYear}.` : ''}`;
    $('overStats').innerHTML = `<div><b>${yr}</b><span>year it fell</span></div><div><b>${money(game.spent)}</b><span>spent on walls</span></div><div><b>${st.floodedKm2.toFixed(1)} km²</b><span>underwater</span></div>`;
    setTimeout(() => { $('over').classList.remove('hidden'); }, 1400);
    banner('The city has fallen.');
  }

  $('playBtn').onclick = startGame;
  $('gQuit').onclick = () => { endGame(); toast('Back to sandbox. The water stays where it is.'); };
  $('againBtn').onclick = startGame;
  $('overSandbox').onclick = () => { $('over').classList.add('hidden'); endGame(); };
  $('overShare').onclick = async () => {
    const yr = Math.floor(game.year);
    const text = `I held back the sea in San Francisco until ${yr}. How long can you last? 🌊`;
    const url = location.origin + location.pathname;
    try {
      if (navigator.share && matchMedia('(pointer: coarse)').matches) { await navigator.share({ title: 'SF Underwater', text, url }); return; }
      await navigator.clipboard.writeText(`${text} ${url}`);
      toast('Copied! Paste it in the group chat.');
    } catch { toast(url); }
  };

  // resize ----------------------------------------------------------------------------
  let uiRects = [];
  const measureUI = () => {
    uiRects = ['.brand', '.search', '#hud', '#panel'].map((q) => {
      const r = document.querySelector(q).getBoundingClientRect();
      return [r.left, r.top, r.right, r.bottom];
    });
  };
  setInterval(measureUI, 1000);
  const onResize = () => {
    measureUI();
    const wide = window.innerWidth > 760;
    world.resize(window.innerWidth, window.innerHeight, wide ? ($('panel').offsetWidth + 14) / 2 : 0);
  };
  window.addEventListener('resize', onResize);
  onResize();

  // loop --------------------------------------------------------------------------------
  let frame = 0, last = performance.now(), simRate = 0, steps = Math.min(state.speed, 8), slowFrames = 0;
  let lastStats = null, flash = 0;
  const projV = new THREE.Vector3();

  function tsunamiLevel() {
    const t = state.tsunami;
    if (!t) return 0;
    const tau = sim.time - t.t0;
    if (tau > 2400) { state.tsunami = null; return 0; }
    // a leading crest followed by a smaller trough and a second crest
    const g = (c, w) => Math.exp(-(((tau - c) / w) ** 2));
    return t.amp * (g(200, 70) - 0.3 * g(420, 80) + 0.45 * g(640, 75));
  }

  function loop(now) {
    requestAnimationFrame(loop);
    const dtReal = Math.min(0.1, (now - last) / 1000);
    last = now;
    frame++;

    // adaptive step count: back off if the frame rate drops
    if (dtReal > 0.026) slowFrames++; else slowFrames = Math.max(0, slowFrames - 1);
    if (slowFrames > 20) { steps = Math.max(2, Math.floor(steps * 0.75)); slowFrames = 0; }
    else if (dtReal < 0.018 && steps < state.speed && frame % 30 === 0) steps++;
    if (steps > state.speed) steps = state.speed;
    // slow motion while a tsunami is arriving, so you can actually watch it
    const slowmo = state.tsunami && sim.time - state.tsunami.t0 < 1500;
    const runSteps = slowmo ? Math.min(steps, 2) : steps;

    if (state.cine) {
      const k = Math.min(1, (now - state.cine.t0 - 2500) / 75000);
      const sea = k <= 0 ? 0 : 75 * Math.pow(k, 2.4);
      setSea(sea < 10 ? Math.round(sea * 10) / 10 : Math.round(sea));
      $('cineSea').textContent = `+${sea < 10 ? sea.toFixed(1) : Math.round(sea)} m`;
      $('cineSub').textContent = lastStats ? `sea level rise · ${fmt.format(Math.round(lastStats.buildings))} buildings underwater` : 'sea level rise';
    }

    // painting
    let brush = null;
    const tex = pointer.over || pointer.down ? world.pick(pointer.ndc.x, pointer.ndc.y, heightAt) : null;
    pointer.texel = tex;
    const r = brushRadius();
    if (tex && state.tool !== 'look') world.uniforms.uCursor.value.set(tex[0], tex[1], r, state.tool === 'rain' ? 1 : 2);
    else world.uniforms.uCursor.value.set(0, 0, 0, 0);
    if (tex && state.tool === 'bomb') world.uniforms.uCursor.value.set(tex[0], tex[1], Math.max(4, r * 0.7), 1);
    if (state.game && tex && state.tool === 'wall') world.uniforms.uCursor.value.set(tex[0], tex[1], Math.max(1.6, Math.min(5, r * 0.4)), 2);
    if (pointer.down && tex) {
      if (state.tool === 'rain') brush = { x: tex[0], y: tex[1], r, rain: 3000 * MMH };
      if (state.tool === 'wall') {
        const amt = 14 * dtReal;
        const wr = state.game ? Math.max(1.6, Math.min(5, r * 0.4)) : Math.max(2, r * 0.5);
        if (!state.game || game.budget > 0) {
          sim.wall(tex[0], tex[1], wr, amt);
          const cost = wallCPU(tex[0], tex[1], wr, amt);
          if (state.game) { game.budget -= cost * GAME.COST; game.spent += cost * GAME.COST; }
        } else if (!game.brokeWarned) { game.brokeWarned = true; banner('Out of money. More arrives every year.', 'info'); }
      }
    }
    let bomb = null;
    if (state.pendingBomb) {
      bomb = { x: state.pendingBomb[0], y: state.pendingBomb[1], r: Math.max(4, r * 0.7), amt: 20 };
      state.pendingBomb = null;
    }

    if (!state.paused && state.started) {
      const depthMax = 30 + Math.max(sim.sea, DATUM + state.seaTarget) + (state.tsunami ? state.tsunami.amp * 1.5 : 0) + 6;
      const dt = sim.maxStableDt(depthMax);
      for (let i = 0; i < runSteps; i++) {
        // sea level ramps toward target (~2 m per simulated minute)
        const d = DATUM + state.seaTarget - sim.sea;
        sim.sea += Math.sign(d) * Math.min(Math.abs(d), (state.cine ? 0.2 : 0.035) * dt);
        const west = sim.sea + tsunamiLevel();
        sim.step(dt, { rain: state.rain * MMH, drain: state.drain * MMH, sea: sim.sea, west, brush, bomb: i === 0 ? bomb : null });
      }
      if (state.game) gameTick();
      simRate = simRate * 0.95 + (runSteps * dt / Math.max(dtReal, 1e-3)) * 0.05;
    }

    // storm mood + lightning
    const storm = Math.min(1, state.rain / 80) + (brush ? 0.3 : 0);
    world.uniforms.uStorm.value += (Math.min(1, storm) * 0.6 - world.uniforms.uStorm.value) * 0.05;
    world.uniforms.uWetGround.value += (Math.min(1, state.rain / 10) - world.uniforms.uWetGround.value) * 0.03;
    if (state.rain >= 45 && Math.random() < 0.0025 * (state.rain / 60)) { flash = 1; sound.thunder(); }
    flash *= 0.86;
    world.uniforms.uFlash.value = flash * 0.35;
    $('flash').style.opacity = (flash * 0.25).toFixed(3);
    sound.setRain(Math.max(state.rain, brush ? 80 : 0));

    world.render(now / 1000, Math.max(state.rain / 80, brush ? 0.4 : 0));
    if (wantShot) { wantShot = false; captureShot(); }

    // probes (labels, pin, hover) a few times a second
    if (frame % 8 === 0) {
      const pts = labels.map((l) => [l.tx, l.ty]);
      if (pinLabel) pts.push([pinLabel.tx, pinLabel.ty]);
      if (tex) pts.push(tex);
      const res = sim.probe(pts);
      labels.forEach((l, i) => { l.probe = res[i]; });
      let k = labels.length;
      if (pinLabel) pinLabel.probe = res[k++];
      pointer.probe = tex ? res[k] : null;
      for (const l of pinLabel ? [...labels, pinLabel] : labels) {
        const [txt, cls] = placeStatus(l.probe, l.kind, l);
        if (l.sub && l.sub.textContent !== txt) l.sub.textContent = txt;
        l.el.classList.toggle('wet', cls.includes('wet'));
        l.el.classList.toggle('deep', cls.includes('deep'));
      }
    }
    if (frame % 20 === 0) {
      lastStats = sim.stats();
      $('stFlood').textContent = lastStats.floodedKm2.toFixed(1);
      $('stBld').textContent = fmt.format(Math.round(lastStats.buildings));
      $('stFlood').parentElement.classList.toggle('hot', lastStats.floodedKm2 > 0.5);
      $('stBld').parentElement.classList.toggle('hot', lastStats.buildings > 50);
      $('stTime').textContent = fmtDuration(sim.time);
      if (state.game) gameStats(lastStats);
      const slow = state.tsunami && sim.time - state.tsunami.t0 < 1500;
      $('stSpeed').textContent = state.paused ? 'paused' : `simulated · ${fmt.format(Math.round(simRate))}× real time${slow ? ' (slow-mo)' : ''}`;
    }

    // label positions
    const cw = window.innerWidth, ch = window.innerHeight;
    const camDist = world.camera.position.distanceTo(world.controls.target);
    const placed = uiRects.slice();
    for (const l of pinLabel ? [pinLabel, ...labels] : labels) {
      const y = l.probe ? Math.max(l.probe.surface, l.probe.ground) : heightAt(l.tx, l.ty);
      const wp = world.texelToWorld(l.tx, l.ty, y);
      projV.copy(wp).project(world.camera);
      const sx = (projV.x * 0.5 + 0.5) * cw, sy = (-projV.y * 0.5 + 0.5) * ch;
      const vis = projV.z < 1 && Math.abs(projV.x) < 1.1 && Math.abs(projV.y) < 1.1;
      const dist = world.camera.position.distanceTo(wp);
      let show = vis && (l === pinLabel || dist < Math.max(28, camDist * 1.6));
      if (show) {
        // greedy declutter in screen space (pin wins, then list order)
        const wpx = (l.name.length * 6.6 + 10) / 2, top = l.sub && l.sub.textContent ? 34 : 22;
        const box = [sx - wpx, sy - top, sx + wpx, sy];
        if (l !== pinLabel && placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) show = false;
        else placed.push(box);
      }
      l.el.style.display = show ? '' : 'none';
      if (show) l.el.style.transform = `translate(${sx}px, ${sy}px) translate(-50%, -100%)`;
    }

    // hover tooltip
    const tip = $('tip');
    if (tex && pointer.over && !pointer.down && pointer.probe && frame % 4 === 0) {
      const p = pointer.probe;
      const [lon, lat] = geo.texelToLonLat(tex[0], tex[1]);
      const depth = p.surface - p.ground;
      const water = p.h > 0.05 && depth > 0.05;
      const fa = floodsAt(tex[0], tex[1]);
      const label = p.ground < 0 && water ? `${(-p.ground).toFixed(0)} m deep water`
        : water ? `<b>${depth.toFixed(1)} m of water</b> over ${p.ground.toFixed(1)} m ground`
        : `${p.ground.toFixed(1)} m above sea level · <b>floods at ${fmtRise(fa)}</b>`;
      tip.innerHTML = `${label}<br><span style="color:#93a1b2">${lat.toFixed(4)}, ${lon.toFixed(4)}</span>`;
      tip.style.display = 'block';
      tip.style.left = Math.min(cw - 220, pointer.x + 16) + 'px';
      tip.style.top = (pointer.y + 16) + 'px';
    } else if (!tex || pointer.down) tip.style.display = 'none';
  }

  // go -----------------------------------------------------------------------------------
  setSea(0); setRain(0); markScenario('today'); updateTsunamiLabel();
  readHash();
  $('loadTxt').textContent = 'Ready.';
  const start = $('startBtn');
  start.disabled = false;
  start.textContent = 'Play: Hold the Line';
  const closeIntro = () => {
    state.started = true;
    $('intro').classList.add('fade');
    setTimeout(() => $('intro').classList.add('hidden'), 500);
    sound.ensure();
  };
  start.onclick = () => { closeIntro(); startGame(); };
  const sb = $('sandboxBtn');
  sb.disabled = false;
  sb.onclick = closeIntro;
  // shared links with a scenario/pin open straight into the sandbox
  if (location.hash.length > 1) { start.textContent = 'Open the shared flood'; start.onclick = closeIntro; sb.textContent = 'Or play Hold the Line'; sb.onclick = () => { closeIntro(); startGame(); }; }
  if (new URLSearchParams(location.search).has('autostart')) closeIntro();
  window.__sf = { sim, world, state, applyScenario, setSea, setRain, startGame, get game() { return game; } };
  requestAnimationFrame(loop);
}

main();
