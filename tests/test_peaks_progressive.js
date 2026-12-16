/* English summary: Verify progressive peak decoding keeps waveform memory bounded on long tracks. */
/* Test : js/audio-engine.js — decodePeaksProgressive
 *
 * Un mix de 3 h décodé d'un bloc coûte 346 Mo de PCM même à 8 kHz (3,8 Go en
 * 44,1 kHz stéréo) : c'est ce qui faisait tuer le renderer Android par le
 * lowmemorykiller. Le décodage progressif travaille par tranches de 2 min et ne
 * garde que la crête de chaque barre. On vérifie ici le contrat : tranchage,
 * nombre de décodages, taille de sortie fixe, indépendance à la durée.
 */
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

// ===== Mocks Web Audio minimaux =====
class MockAudioParam {
  constructor(v) { this.value = v; }
  setValueAtTime(v) { this.value = v; }
  setTargetAtTime(v) { this.value = v; }
  linearRampToValueAtTime(v) { this.value = v; }
  cancelScheduledValues() {}
}
class MockNode {
  constructor() { this.type = 'node'; this.gain = new MockAudioParam(1); this.frequency = new MockAudioParam(0); this.Q = new MockAudioParam(1); }
  connect() { return this; }
  disconnect() {}
  start() {}
  stop() {}
}
class MockBuffer {
  constructor(channels, length, rate) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = rate;
    this.duration = length / rate;
    this._data = [];
    for (let c = 0; c < channels; c++) this._data.push(new Float32Array(length));
  }
  getChannelData(c) { return this._data[c]; }
}

let decodeCalls = 0;
let decodeBytes = 0;
let maxDecodeRatio = 0;   // taille décodée / taille totale du fichier

class MockCtx {
  constructor() {
    this.sampleRate = 44100;
    this.currentTime = 0;
    this.destination = new MockNode();
    this.state = 'running';
  }
  createGain() { return new MockNode(); }
  createBiquadFilter() { return new MockNode(); }
  createAnalyser() {
    const n = new MockNode();
    n.fftSize = 2048;
    n.frequencyBinCount = 1024;
    n.getByteFrequencyData = () => {};
    n.getByteTimeDomainData = () => {};
    n.getFloatFrequencyData = () => {};
    return n;
  }
  createDynamicsCompressor() { return new MockNode(); }
  createBufferSource() {
    const n = new MockNode();
    n.buffer = null;
    n.playbackRate = new MockAudioParam(1);
    return n;
  }
  createMediaElementSource() { return new MockNode(); }
  createBuffer(ch, len, rate) { return new MockBuffer(ch, len, rate); }
  createWaveShaper() { return new MockNode(); }
  decodeAudioData(buf) {
    decodeCalls++;
    decodeBytes += (buf && buf.byteLength) || 0;
    const rate = this.sampleRate;
    // durée simulée : 1 octet ≈ 1 ms
    const duration = Math.max(0.1, ((buf && buf.byteLength) || 1) / 1000);
    const out = new MockBuffer(1, Math.round(duration * rate), rate);
    const data = out.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = ((i % 2000) / 2000) - 0.5;  // signal test
    return Promise.resolve(out);
  }
  resume() { return Promise.resolve(); }
  suspend() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
}

function makeWindow() {
  return {
    AudioContext: MockCtx,
    webkitAudioContext: MockCtx,
    OfflineAudioContext: class extends MockCtx {
      constructor(channels, length, rate) {
        super();
        this.sampleRate = rate;
      }
    },
    HTMLAudioElement: class {},
  };
}

/** MP3 synthétique : 1 octet ≈ 1 ms d'audio, frames alignées. */
function makeMp3(durationSec) {
  const size = Math.round(durationSec * 1000);
  const buf = new Uint8Array(size);
  for (let i = 0; i + 4 < size; i += 418) {
    buf[i] = 0xFF; buf[i + 1] = 0xFB; buf[i + 2] = 0x90; buf[i + 3] = 0x00;
  }
  return buf.buffer;
}

async function main() {
  global.window = makeWindow();
  global.performance = { now: () => Date.now() };
  require(path.join(ROOT, 'js/mp3-slice.js'));   // expose window.Mp3Slice
  require(path.join(ROOT, 'js/audio-engine.js'));
  const AE = global.window.AudioEngine;
  AE.init();

  console.log('=== Test 1 : morceau court (une seule tranche) ===');
  {
    decodeCalls = 0; decodeBytes = 0;
    const buf = makeMp3(180);
    const peaks = await AE.decodePeaksProgressive(buf, 180, 600);
    assert('retour = Float32Array de 600 pics', peaks instanceof Float32Array && peaks.length === 600, peaks.length);
    assert('un seul décodage', decodeCalls === 1, decodeCalls);
    assert('pics non nuls', peaks.some(v => v !== 0));
  }

  console.log('\n=== Test 2 : mix long (3 h) décodé par tranches ===');
  {
    decodeCalls = 0; decodeBytes = 0;
    const buf = makeMp3(10800);          // 3 h
    const total = buf.byteLength;
    const peaks = await AE.decodePeaksProgressive(buf, 10800, 600, fraction => {
      if (fraction > maxDecodeRatio) maxDecodeRatio = fraction;
    });
    const chunkCount = Math.ceil(10800 / 120);
    assert('sortie toujours 600 pics', peaks.length === 600, peaks.length);
    assert('découpage en tranches de 2 min (' + chunkCount + ')', decodeCalls === chunkCount, decodeCalls);
    assert('aucune tranche > 5 % du fichier',
      decodeBytes / decodeCalls / total < 0.05,
      ((decodeBytes / decodeCalls / total) * 100).toFixed(1) + ' %');
    assert('progression appelée jusqu\'au bout', maxDecodeRatio > 0.99, maxDecodeRatio);
  }

  console.log('\n=== Test 3 : durée inconnue → tranche bornée ===');
  {
    decodeCalls = 0;
    const buf = makeMp3(600);
    const peaks = await AE.decodePeaksProgressive(buf, 0, 600);
    assert('un seul décodage borné', decodeCalls === 1, decodeCalls);
    assert('600 pics produits', peaks.length === 600);
  }

  console.log(`\nTracé progressif (mémoire bornée) : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(err => { console.error('Erreur test peaks:', err); process.exit(1); });
