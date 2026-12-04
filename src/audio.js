// Procedural rain + thunder with WebAudio. No audio files.
export class Sound {
  constructor() { this.enabled = true; this.ctx = null; this.target = 0; }

  ensure() {
    if (this.ctx || !this.enabled) { this.ctx?.resume?.(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = this.ctx = new AC();
    const len = ctx.sampleRate * 3;
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      let b = 0;
      for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; b = 0.97 * b + 0.03 * w; d[i] = w * 0.6 + b * 2.0; }
    }
    this.noiseBuf = buf;
    const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 400;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 5200;
    this.rainGain = ctx.createGain(); this.rainGain.gain.value = 0;
    this.master = ctx.createGain(); this.master.gain.value = 0.9;
    src.connect(hp).connect(lp).connect(this.rainGain).connect(this.master).connect(ctx.destination);
    src.start();
  }

  setEnabled(on) {
    this.enabled = on;
    if (on) this.ensure();
    if (this.master) this.master.gain.setTargetAtTime(on ? 0.9 : 0, this.ctx.currentTime, 0.1);
  }

  setRain(mmh) {
    if (!this.ctx) return;
    const g = mmh <= 0 ? 0 : Math.min(0.32, 0.05 + Math.sqrt(mmh / 120) * 0.27);
    if (Math.abs(g - this.target) > 0.005) {
      this.target = g;
      this.rainGain.gain.setTargetAtTime(g, this.ctx.currentTime, 0.6);
    }
  }

  burst(delay, dur, freq, vol) {
    if (!this.ctx || !this.enabled) return;
    const ctx = this.ctx, t = ctx.currentTime + delay;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.08);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(lp).connect(g).connect(this.master);
    src.start(t, Math.random() * 2); src.stop(t + dur + 0.1);
  }

  thunder() { this.burst(0.4 + Math.random() * 1.6, 3 + Math.random() * 2, 160 + Math.random() * 120, 0.9); }
  rumble() { this.burst(0, 4.5, 90, 0.7); }
}
