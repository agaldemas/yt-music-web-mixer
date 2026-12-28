/* English summary: Verify ramp crossfade, XHR buffer decode, scratch rate/seek and voice-over chain. */
'use strict';
// tests/test_audio_engine_voice.js — phase 4 : voix-off, crossfade programmé,
// décodage XHR et scratch du moteur. Graphe simulé : on n'affirme jamais un
// résultat audible, seulement les appels de scheduling et le câblage.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms || 0));

// ===== Graphe factice =====
class Param {
  constructor(value) {
    this.value = value;
    this.calls = [];
    this.curve = null;
    // Fenêtre de la courbe en cours : le navigateur refuse tout
    // setTargetAtTime qui la chevauche (NotSupportedError).
    this.curveStart = 0;
    this.curveEnd = 0;
  }
  cancelScheduledValues(t) {
    if (this.curveEnd && this.curveStart >= t) this.curveEnd = this.curveStart;
    this.calls.push(['cancel', t]);
  }
  cancelAndHoldAtTime(t) {
    if (this.curveEnd && t < this.curveEnd) this.curveEnd = Math.max(this.curveStart, t);
    this.calls.push(['hold', t]);
  }
  setValueAtTime(v, t) { this.value = v; this.calls.push(['set', v, t]); }
  setTargetAtTime(v, t, tc) {
    if (this.curveEnd && t >= this.curveStart && t < this.curveEnd) {
      throw new Error('NotSupportedError: setTargetAtTime overlaps setValueCurveAtTime');
    }
    this.value = v;
    this.calls.push(['target', v, t, tc]);
  }
  setValueCurveAtTime(curve, t, dur) {
    this.curve = curve;
    this.curveStart = t;
    this.curveEnd = t + dur;
    this.calls.push(['curve', t, dur]);
  }
  linearRampToValueAtTime(v, t) { this.value = v; this.calls.push(['linear', v, t]); }
  named(name) { return this.calls.filter((c) => c[0] === name); }
}

class Node {
  constructor(kind) { this.kind = kind; this._connections = []; this.disconnects = 0; }
  connect(dest) { this._connections.push(dest); return dest; }
  disconnect(dest) {
    this.disconnects += 1;
    this._connections = dest ? this._connections.filter((x) => x !== dest) : [];
  }
  connectedTo(dest) { return this._connections.indexOf(dest) !== -1; }
}

class GainNode extends Node {
  constructor() { super('GainNode'); this.gain = new Param(1); }
}
class FilterNode extends Node {
  constructor() { super('BiquadFilter'); this.frequency = new Param(350); this.gain = new Param(0); this.Q = new Param(1); this.type = 'lowpass'; }
}
class AnalyserNode extends Node {
  constructor() { super('AnalyserNode'); this.fftSize = 2048; this.frequencyBinCount = 1024; }
}
class WaveShaperNode extends Node {
  constructor() { super('WaveShaper'); this.curve = null; this.oversample = 'none'; }
}
class BufferSourceNode extends Node {
  constructor() {
    super('BufferSource');
    this.playbackRate = new Param(1);
    this.buffer = null;
    this.started = null;
    this.stopped = false;
    this.onended = null;
  }
  start(when, offset) { this.started = { when, offset }; }
  stop() { this.stopped = true; }
}
class StreamSourceNode extends Node {
  constructor(stream) { super('MediaStreamSource'); this.stream = stream; }
}
class MediaElementSourceNode extends Node {
  constructor(el) { super('MediaElementSource'); this.mediaElement = el; }
}

const decoded = {
  duration: 180, numberOfChannels: 2, sampleRate: 44100, length: 1000,
};

const ctx = {
  state: 'running',
  currentTime: 0,
  sampleRate: 44100,
  destination: new Node('destination'),
  decodeCalls: [],
  createGain() { return new GainNode(); },
  createBiquadFilter() { return new FilterNode(); },
  createAnalyser() { return new AnalyserNode(); },
  createWaveShaper() { return new WaveShaperNode(); },
  createBufferSource() { return new BufferSourceNode(); },
  createMediaStreamSource(stream) { return new StreamSourceNode(stream); },
  createMediaElementSource(el) { return new MediaElementSourceNode(el); },
  decodeAudioData(arr) {
    this.decodeCalls.push(arr);
    if (this.decodeRejects) return Promise.reject(new Error('decode cassé'));
    return Promise.resolve(decoded);
  },
  resume() { this.state = 'running'; return Promise.resolve(); },
};

// ===== navigateur factice =====
const rafQueue = [];
global.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
global.cancelAnimationFrame = () => {};

const micTracks = [];
let micCalls = 0;
let micRejects = null;
const mediaDevicesStub = {
  getUserMedia: async (constraints) => {
    micCalls += 1;
    if (micRejects) throw micRejects;
    const track = { stopped: false, stop() { this.stopped = true; } };
    micTracks.push(track);
    return { __constraints: constraints, getTracks: () => [track] };
  },
};
const navigatorStub = { mediaDevices: mediaDevicesStub };

global.window = { AudioContext: function () { return ctx; } };
// Node 24 expose `navigator` en getter seul : on le remplace par définition.
Object.defineProperty(globalThis, 'navigator', { value: navigatorStub, configurable: true, writable: true });
global.HTMLAudioElement = class HTMLAudioElement {};

// ===== XHR factice =====
const xhrs = [];
global.XMLHttpRequest = class {
  constructor() { this.headers = {}; this.sent = false; this.responseHeaders = {}; xhrs.push(this); }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(name, value) { this.headers[name] = value; }
  getResponseHeader(name) { return this.responseHeaders[name] || null; }
  send() { this.sent = true; }
};
const lastXhr = () => xhrs[xhrs.length - 1];

require(path.join(ROOT, 'js/audio-engine.js'));
const AE = global.window.AudioEngine;

function makeAudioEl() {
  return {
    paused: false, currentTime: 10, duration: 180, src: '', crossOrigin: 'anonymous',
    addEventListener() {}, removeEventListener() {},
    pause() { this.paused = true; },
    play() { this.paused = false; },
  };
}

(async function main() {
  AE.init();
  const audioA = makeAudioEl();
  const chainA = AE.createDeckChain('A', audioA);
  ok(!!chainA && !!AE.getContext(), 'chaîne A créée sur le contexte factice');

  // ===== rampCrossfade =====
  const curveCalls = chainA.deckGain.gain.named('curve');
  ok(curveCalls.length === 0, 'aucune courbe programmée avant rampCrossfade');
  const returned = AE.rampCrossfade(1, 2);
  ok(returned === 1, 'rampCrossfade renvoie la cible');
  const aCurve = chainA.deckGain.gain.curve;
  ok(aCurve instanceof Float32Array && aCurve.length === 64, 'courbe equal-power de 64 points');
  ok(chainA.deckGain.gain.named('cancel').length === 1, 'cancelScheduledValues appelé avant la courbe');
  ok(chainA.deckGain.gain.named('set').length === 1, 'la valeur de départ est ancrée (setValueAtTime)');
  ok(Math.abs(aCurve[0] - Math.cos(Math.PI / 4)) < 0.001,
    'la courbe part du gain courant de A (0,707 à p=0,5)');
  ok(Math.abs(aCurve[aCurve.length - 1]) < 0.001, 'la courbe de A finit à 0 à p=1');
  const rampCall = chainA.deckGain.gain.named('curve')[0];
  ok(rampCall[2] === 2, 'la durée demandée est transmise à setValueCurveAtTime');

  // Monotonie décroissante pour A, somme des carrés ≈ 1.
  let monotone = true;
  let powerOk = true;
  for (let i = 1; i < aCurve.length; i += 1) {
    if (aCurve[i] > aCurve[i - 1] + 1e-6) monotone = false;
    const p = aCurve[i];
    const q = Math.sin(Math.acos(Math.max(0, Math.min(1, p))));
    if (!(Math.abs(p * p + q * q - 1) < 1e-3)) powerOk = false;
  }
  ok(monotone, 'la courbe de A est monotone décroissante');
  ok(powerOk, 'chaque point respecte p² + q² = 1');

  // seconds <= 0 → applyCrossfade (setTargetAtTime).
  AE.rampCrossfade(0.5, 0);
  ok(chainA.deckGain.gain.named('target').length >= 1, 'seconds <= 0 retombe sur applyCrossfade');
  ok(Math.abs(chainA.deckGain.gain.value - Math.cos(0.5 * Math.PI / 2)) < 0.001,
    'applyCrossfade positionne A à cos(p·π/2)');
  AE.rampCrossfade(9, 1);
  ok(chainA.deckGain.gain.curve[63] < 0.001, 'une cible hors [0..1] est bornée (p=1)');

  // ===== recalage en plein fondu : pas de chevauchement de courbe =====
  // Le fondu programmé par rampCrossfade se termine souvent à quelques ms du
  // recalage venant de mixer.applyVolumes() : un setTargetAtTime pendant la
  // courbe levait NotSupportedError.
  ctx.currentTime = 0.5;
  AE.rampCrossfade(1, 1); // courbe 0,5 → 1,5
  AE.applyCrossfade(0);   // pendant la courbe
  ok(chainA.deckGain.gain.named('hold').length >= 1,
    'la courbe en cours est coupée (cancelAndHoldAtTime) avant le setTargetAtTime');
  ok(Math.abs(chainA.deckGain.gain.value - 1) < 1e-9, 'le gain de A revient à 1 (full A) sans lever');
  ctx.currentTime = 0;

  // ===== decodeDeckBuffer =====
  let thrown = null;
  try { AE.decodeDeckBuffer('A'); } catch (err) { thrown = err; }
  ok(!!thrown && /url manquant/.test(thrown.message), 'decodeDeckBuffer refuse une URL absente');

  const progress = [];
  const decodePromise = AE.decodeDeckBuffer('A', '/api/scratch/vidA?t=10', (f) => progress.push(f));
  const xhr = lastXhr();
  ok(xhr.method === 'GET' && xhr.url === '/api/scratch/vidA?t=10', 'XHR ouvert sur l’URL demandée');
  ok(xhr.headers.Range === 'bytes=0-', 'en-tête Range bytes=0- posé');
  ok(xhr.responseType === 'arraybuffer', 'responseType arraybuffer');
  ok(xhr.sent === true, 'la requête est partie sans jeton quand LocalAPI est absent');

  xhr.onprogress({ lengthComputable: true, loaded: 50, total: 200 });
  ok(progress.length === 1 && progress[0] === 0.25, 'onProgress reçoit la fraction téléchargée');

  ctx.decodeRejects = false;
  xhr.status = 200;
  xhr.response = new ArrayBuffer(32);
  xhr.onload();
  const buf = await decodePromise;
  ok(buf === decoded, 'decodeDeckBuffer résout le buffer décodé');
  ok(chainA.scratchBuffer === decoded, 'le buffer est mémorisé sur la chaîne');
  ok(chainA.scratchBufferSliceOffset === 0, 'sans en-tête X-Scratch-Start, offset 0');

  // 206 + tranche serveur.
  const sliced = AE.decodeDeckBuffer('A', '/api/scratch/vidA?t=10');
  const xhr2 = lastXhr();
  xhr2.status = 206;
  xhr2.response = new ArrayBuffer(16);
  xhr2.responseHeaders['X-Scratch-Start'] = '120';
  xhr2.onload();
  await sliced;
  ok(chainA.scratchBufferSliceOffset === 120, 'X-Scratch-Start règle l’offset de tranche');

  // Erreurs.
  const bad = AE.decodeDeckBuffer('A', '/api/audio/x');
  const xhr3 = lastXhr();
  xhr3.status = 404;
  xhr3.onload();
  let httpErr = null;
  await bad.catch((err) => { httpErr = err; });
  ok(!!httpErr && /HTTP 404/.test(httpErr.message), 'un statut inattendu rejette');

  const netErr = AE.decodeDeckBuffer('A', '/api/audio/x');
  lastXhr().onerror();
  let netText = '';
  await netErr.catch((err) => { netText = err.message; });
  ok(/réseau/.test(netText), 'onerror rejette « erreur réseau »');

  const timeoutErr = AE.decodeDeckBuffer('A', '/api/audio/x');
  lastXhr().ontimeout();
  let timeoutText = '';
  await timeoutErr.catch((err) => { timeoutText = err.message; });
  ok(/timeout/.test(timeoutText), 'ontimeout rejette « timeout »');

  const decodeFail = AE.decodeDeckBuffer('A', '/api/audio/x');
  ctx.decodeRejects = true;
  const xhr4 = lastXhr();
  xhr4.status = 200;
  xhr4.response = new ArrayBuffer(8);
  xhr4.onload();
  let decText = '';
  await decodeFail.catch((err) => { decText = err.message; });
  ok(/decode cassé/.test(decText), 'un échec de decodeAudioData est propagé');
  ctx.decodeRejects = false;

  // Jeton LocalAPI.
  global.window.LocalAPI = { getToken: async () => 'tok-1' };
  const withToken = AE.decodeDeckBuffer('A', '/api/audio/x');
  const xhr5 = lastXhr();
  await wait(0);
  ok(xhr5.headers['X-Local-Token'] === 'tok-1', 'le jeton local est transmis quand il existe');
  xhr5.status = 200;
  xhr5.response = new ArrayBuffer(8);
  xhr5.onload();
  await withToken;

  global.window.LocalAPI = { getToken: async () => { throw new Error('pas de session'); } };
  const noToken = AE.decodeDeckBuffer('A', '/api/audio/x');
  const xhr6 = lastXhr();
  await wait(0);
  ok(xhr6.sent === true && xhr6.headers['X-Local-Token'] === undefined, 'sans session, la requête part sans jeton');
  xhr6.status = 200;
  xhr6.response = new ArrayBuffer(8);
  xhr6.onload();
  await noToken;
  delete global.window.LocalAPI;

  // ===== engage + setScratchRate + seekScratch =====
  chainA.scratchBuffer = decoded;
  chainA.scratchBufferSliceOffset = 0;
  await AE.engageScratch('A');
  ok(chainA.scratchEngaged === true && !!chainA.scratchNode, 'engageScratch arme un AudioBufferSourceNode');
  ok(chainA.scratchNode.playbackRate.value === 0, 'le nœud scratch démarre figé (rate 0)');

  ctx.currentTime = 1000;
  chainA.scratchStartTime = 1000;
  chainA.scratchOffset = 0;
  AE.setScratchRate('A', 2);
  ok(chainA.scratchRate === 2, 'setScratchRate mémorise le taux');
  ok(chainA.scratchNode.playbackRate.named('set').length >= 1, 'le taux est posé en setValueAtTime');

  ctx.currentTime = 1005;
  AE.setScratchRate('A', -1);
  ok(Math.abs(chainA.scratchOffset - 10) < 1e-6, 'la position est accumulée (5 s × rate 2 = 10)');
  ok(chainA.scratchRate === -1, 'un rate négatif (marche arrière) est accepté');

  AE.setScratchRate('A', 99);
  ok(Math.abs(chainA.scratchRate) === 3, 'le taux est borné à ±3');
  AE.setScratchRate('A', 'abc');
  ok(chainA.scratchRate === 0, 'un taux non numérique retombe à 0');

  const nodeBefore = chainA.scratchNode;
  AE.seekScratch('A', 42);
  await wait(60);
  ok(nodeBefore.stopped === true && nodeBefore.onended === null, 'seekScratch stoppe l’ancien nœud (one-shot)');
  ok(chainA.scratchNode !== nodeBefore, 'un nouveau nœud est créé après seek');
  ok(chainA.scratchNode.started && chainA.scratchNode.started.offset === 42, 'le nouveau nœud démarre à la position demandée');
  ok(chainA.scratchOffset === 42, 'la position du scratch suit le seek');
  ok(chainA.scratchNode.playbackRate.value === 0, 'après seek le nœud repart figé');

  // Seek borné et ignoré sans engagement.
  AE.seekScratch('A', 9999);
  await wait(60);
  ok(chainA.scratchNode.started.offset === decoded.duration, 'un seek au-delà de la durée est borné');
  const beforeIgnored = chainA.scratchNode;
  AE.seekScratch('B', 10);
  ok(chainA.scratchNode === beforeIgnored, 'seekScratch sur une voie sans chaîne ne touche à rien');

  AE.disengageScratch('A', 42, false);
  await wait(60);
  ok(chainA.scratchEngaged === false, 'disengageScratch libère le mode scratch');
  ok(chainA.scratchNode === null, 'le nœud scratch est relâché');

  // ===== Voix-off =====
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  let voiceErr = null;
  await AE.startVoiceOver().catch((err) => { voiceErr = err; });
  ok(!!voiceErr && /getUserMedia non supporté/.test(voiceErr.message), 'sans getUserMedia, le démarrage échoue explicitement');
  ok(AE.isVoiceOverActive() === false, 'l’état reste inactif après un échec');

  Object.defineProperty(globalThis, 'navigator', { value: navigatorStub, configurable: true, writable: true });
  micRejects = new Error('NotAllowedError');
  voiceErr = null;
  await AE.startVoiceOver().catch((err) => { voiceErr = err; });
  ok(!!voiceErr && /Accès micro refusé/.test(voiceErr.message), 'un refus micro est propagé avec son message');
  ok(AE.isVoiceOverActive() === false, 'un refus micro ne change pas l’état');
  micRejects = null;

  const callsBefore = micCalls;
  ok((await AE.startVoiceOver()) === true, 'startVoiceOver active la capture');
  ok(micCalls === callsBefore + 1, 'getUserMedia appelé une fois');
  ok(AE.isVoiceOverActive() === true, 'isVoiceOverActive reflète l’activation');
  ok((await AE.startVoiceOver()) === true && micCalls === callsBefore + 1, 'un second start est un no-op');

  // Insertion musicDuckGain : masterGain → musicDuckGain → masterAnalyser.
  const masterAnalyser = AE.getMasterAnalyser();
  const masterGain = chainA.deckGain._connections.find((n) => n.kind === 'GainNode');
  ok(!!masterGain && chainA.deckGain.connectedTo(masterGain), 'la chaîne A reste branchée au masterGain');
  const duck = masterGain._connections.find((n) => n.kind === 'GainNode');
  ok(!!duck, 'musicDuckGain est inséré entre masterGain et masterAnalyser');
  ok(duck && duck.connectedTo(masterAnalyser), 'musicDuckGain alimente masterAnalyser');
  ok(!masterGain.connectedTo(masterAnalyser), 'masterGain n’alimente plus masterAnalyser en direct');
  ok(duck && Math.abs(duck.gain.value - (1 - AE.getVoiceOverBalance() / 100)) < 0.001,
    'musicDuckGain démarre à 1 - balance');

  // Balance.
  AE.setVoiceOverBalance(150);
  ok(AE.getVoiceOverBalance() === 100, 'une balance > 100 est bornée');
  AE.setVoiceOverBalance(-5);
  ok(AE.getVoiceOverBalance() === 0, 'une balance < 0 est bornée');
  AE.setVoiceOverBalance('abc');
  ok(AE.getVoiceOverBalance() === 0, 'une balance non numérique est ignorée');
  AE.setVoiceOverBalance(40);
  ok(AE.getVoiceOverBalance() === 40, 'la balance est arrondie en pourcentage');

  // FX voix.
  AE.setVoiceEffect('off');
  ok(AE.getVoiceEffect() === 'off', 'setVoiceEffect(off) appliqué');
  AE.setVoiceEffect('inconnu');
  ok(AE.getVoiceEffect() === 'off', 'un mode inconnu est ignoré');
  AE.setVoiceEffect('both');
  ok(AE.getVoiceEffect() === 'both', 'setVoiceEffect(both) appliqué');
  AE.setVoiceEffect('pitch');
  AE.setVoiceEffect('distortion');

  AE.setVoicePitch(30);
  ok(AE.getVoicePitch() === 12, 'le pitch est borné à +12 demi-tons');
  AE.setVoicePitch(-30);
  ok(AE.getVoicePitch() === -12, 'le pitch est borné à -12 demi-tons');
  AE.setVoicePitch('x');
  ok(AE.getVoicePitch() === -12, 'un pitch non numérique est ignoré');
  AE.setVoicePitch(0);
  ok(AE.getVoicePitch() === 0, 'pitch neutre accepté');

  AE.setVoiceDistortion(2);
  ok(AE.getVoiceDistortion() === 1, 'la distortion est bornée à 1');
  AE.setVoiceDistortion(-2);
  ok(AE.getVoiceDistortion() === 0, 'la distortion est bornée à 0');
  AE.setVoiceDistortion('x');
  ok(AE.getVoiceDistortion() === 0, 'une distortion non numérique est ignorée');

  // Arrêt.
  ok(AE.stopVoiceOver() === true, 'stopVoiceOver coupe la capture');
  ok(micTracks.every((t) => t.stopped), 'les pistes micro sont stoppées');
  ok(AE.isVoiceOverActive() === false, 'l’état redevient inactif');
  ok(AE.stopVoiceOver() === false, 'un second stop est un no-op');

  console.log('\nAudio engine (voix/crossfade/scratch) : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
