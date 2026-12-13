/* English summary: Verify BPM detection, state transitions and BPM sync on synthetic analysers. */
'use strict';
// tests/test_bpm_detector.js — js/bpm-detector.js sans DOM ni audio réel.
//
// L'horloge et setInterval sont remplacés par un pilotage manuel : chaque
// appel de tick avance un temps fictif, l'analyseur factice renvoie une
// énergie bass choisie (kick fort / silence). Aucune attente réelle.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}

// ===== Horloge et timers fictifs =====
let clock = 0;
const timers = [];
let timerSeq = 1;
global.performance = { now: () => clock };
global.setInterval = (fn, ms, arg) => { const id = timerSeq++; timers.push({ id, fn, ms, arg }); return id; };
global.clearInterval = (id) => {
  const i = timers.findIndex((t) => t.id === id);
  if (i !== -1) timers.splice(i, 1);
};

// ===== Analyseurs factices =====
const SAMPLE_RATE = 44100;
const FFT = 2048;
function makeAnalyser() {
  const binCount = FFT / 2;
  const nyquist = SAMPLE_RATE / 2;
  const lo = Math.max(0, Math.round(20 / nyquist * binCount));
  const hi = Math.min(binCount - 1, Math.round(150 / nyquist * binCount));
  return {
    context: { sampleRate: SAMPLE_RATE },
    fftSize: FFT,
    frequencyBinCount: binCount,
    kick: 5,          // amplitude du kick, pilotée par le test
    reads: 0,
    throwOnRead: false,
    getByteFrequencyData(buf) {
      if (this.throwOnRead) throw new Error('analyseur cassé');
      this.reads += 1;
      buf.fill(0);
      for (let i = lo; i <= hi; i++) buf[i] = this.kick;
    },
  };
}

const analysers = { A: makeAnalyser(), B: makeAnalyser() };
const elements = { A: { playbackRate: 1 }, B: { playbackRate: 1 } };
const pitchCalls = [];
let updates = [];

global.window = {
  YT_CONFIG: { PITCH_RANGE_PERCENT: 8 },
  AudioEngine: {
    getAnalyser: (deck) => analysers[deck] || null,
    getDeckAudioElement: (deck) => elements[deck] || null,
  },
  YTMixerApp: { applyPitch: (deck, pct) => pitchCalls.push([deck, pct]) },
};

require(path.join(ROOT, 'js/bpm-detector.js'));
const B = global.window.BPMDetector;
B.onBPMUpdate = (deck) => updates.push(deck);

const POLL = 40;
function timerFor(deck) { return timers.find((t) => t.arg === deck); }

// Avance l'horloge de `step` ms par appel, en posant un kick fort sur les
// multiples exacts de `periodMs`. `step` divise `periodMs` : zéro dérive.
function pump(deck, periodMs, totalMs, opts) {
  opts = opts || {};
  const timer = timerFor(deck);
  if (!timer) throw new Error('aucun timer pour la voie ' + deck);
  const analyser = analysers[deck];
  const step = opts.step || POLL;
  const beatKick = opts.beatKick === undefined ? 255 : opts.beatKick;
  const quietKick = opts.quietKick === undefined ? 5 : opts.quietKick;
  for (let elapsed = 0; elapsed < totalMs; elapsed += step) {
    clock += step;
    analyser.kick = (clock % periodMs === 0) ? beatKick : quietKick;
    timer.fn(deck);
  }
}

// ===== API de base, sans détecteur =====
ok(B.getBPM('Z') === 0, 'getBPM voie inconnue → 0');
ok(B.getProvisionalBPM('Z') === 0, 'getProvisionalBPM voie inconnue → 0');
ok(B.getState('Z') === 'idle', 'getState voie inconnue → idle');
ok(B.getEffectiveBPM('Z') === 0, 'getEffectiveBPM voie inconnue → 0');
ok(B.getEffectiveBPMIfChanged('Z') === null, 'getEffectiveBPMIfChanged voie inconnue → null');
B.stop('Z');
B.reset('Z');
ok(true, 'stop/reset sur une voie inconnue ne lèvent rien');

// Pas d'AudioEngine → start et sync refusés proprement.
const keepEngine = global.window.AudioEngine;
delete global.window.AudioEngine;
B.start('A');
ok(timerFor('A') === undefined, 'start sans AudioEngine → aucun timer');
const noEngine = B.syncBtoA();
ok(noEngine.ok === false && /AudioEngine indisponible/.test(noEngine.message), 'syncBtoA sans AudioEngine → refus explicite');
ok(B.getPlaybackRate('A') === 1, 'getPlaybackRate sans AudioEngine → 1');
global.window.AudioEngine = keepEngine;

// Analyseur absent sur la voie.
global.window.AudioEngine.getAnalyser = () => null;
B.start('A');
ok(timerFor('A') === undefined, 'start sans analyseur → aucun timer');
global.window.AudioEngine.getAnalyser = (deck) => analysers[deck] || null;

// Sync avant tout verrouillage.
const earlySync = B.syncBtoA();
ok(earlySync.ok === false && /non encore confirmé/.test(earlySync.message), 'syncBtoA sans BPM verrouillé → refus');

// ===== Voie A : 125 BPM (période 480 ms) =====
B.start('A');
const timerA = timerFor('A');
ok(!!timerA && timerA.ms === B.CONST.POLL_MS, 'start crée un timer de 40 ms');

// 4 beats → BPM provisoire exposé, état 'estimating'.
pump('A', 480, 2000);
ok(B.getState('A') === 'estimating', 'après 4 beats la voie A passe en estimating');
ok(Math.abs(B.getProvisionalBPM('A') - 125) <= 1, 'BPM provisoire ≈ 125 (médiane des intervalles)');
ok(updates.indexOf('A') !== -1, 'onBPMUpdate notifié sur la transition d’état');

// Poursuite → verrouillage par histogramme.
pump('A', 480, 10000);
ok(B.getState('A') === 'locked', 'la voie A se verrouille après convergence');
ok(B.getBPM('A') === 125, 'BPM verrouillé = 125 (intervalle 480 ms)');
const updatesAfterLock = updates.filter((d) => d === 'A').length;
pump('A', 480, 2000);
ok(updates.filter((d) => d === 'A').length === updatesAfterLock, 'un BPM verrouillé stable ne re-notifie pas l’UI');
ok(analysers.A.reads > 300, 'getByteFrequencyData appelé à chaque tick');

// BPM effectif : suit le playbackRate.
elements.A.playbackRate = 1.05;
ok(B.getEffectiveBPM('A') === 131, 'getEffectiveBPM applique le playbackRate (125 × 1.05)');
ok(B.getProvisionalBPMEffective('A') === 131, 'getProvisionalBPMEffective applique aussi le pitch');
ok(B.getPlaybackRate('A') === 1.05, 'getPlaybackRate lit l’élément audio');
ok(B.getEffectiveBPMIfChanged('A') === 131, 'premier getEffectiveBPMIfChanged renvoie la valeur');
ok(B.getEffectiveBPMIfChanged('A') === null, 'valeur inchangée → null');
elements.A.playbackRate = 1.06;
ok(B.getEffectiveBPMIfChanged('A') === 133, 'un écart de pitch ≥ 1 BPM se propage');
B.resetEffectiveDisplay('A');
ok(B.getEffectiveBPMIfChanged('A') === 133, 'resetEffectiveDisplay force la prochaine valeur');
elements.A.playbackRate = 1;

// Analyseur qui lève : le tick avale l'erreur sans casser la boucle.
analysers.A.throwOnRead = true;
const bpmBefore = B.getBPM('A');
pump('A', 480, 400);
ok(B.getBPM('A') === bpmBefore, 'un getByteFrequencyData qui lève laisse l’état intact');
analysers.A.throwOnRead = false;

// ===== Voie B : 50 BPM → replié à 100 par octave =====
B.start('B');
pump('B', 1200, 11200);
ok(B.getState('B') === 'locked', 'la voie B se verrouille');
ok(Math.abs(B.getBPM('B') - 100) <= 2, 'BPM 50 replié en 100 (foldBPM)');

const far = B.syncBtoA();
ok(far.ok === false && /sync impossible/.test(far.message), 'syncBtoA refuse un écart > ±8 %');
ok(far.bpmA === 125 && far.bpmB === 100, 'syncBtoA renvoie les deux BPM mesurés');

// ===== Sync réussie : B à 120 BPM =====
B.reset('B');
ok(B.getBPM('B') === 0 && B.getState('B') === 'idle', 'reset remet la voie B à zéro');
ok(timerFor('B') === undefined, 'reset coupe le timer');
B.start('B');
pump('B', 500, 16000, { step: 20 });
const bpmB = B.getBPM('B');
ok(Math.abs(bpmB - 120) <= 2, 'BPM verrouillé de B ≈ 120 (obtenu ' + bpmB + ')');

// Un callback UI qui lève ne doit pas interrompre le sync.
B.onBPMUpdate = () => { throw new Error('UI cassée'); };
const sync = B.syncBtoA();
ok(sync.ok === true, 'syncBtoA réussit sous ±8 %');
ok(Math.abs(elements.B.playbackRate - 125 / bpmB) < 0.001, 'playbackRate de B = ratio 125/' + bpmB);
ok(pitchCalls.length === 1 && pitchCalls[0][0] === 'B' && Math.abs(pitchCalls[0][1] - (125 / bpmB - 1) * 100) < 0.01,
  'applyPitch appelé sur B avec le pourcentage correspondant');
B.onBPMUpdate = (deck) => updates.push(deck);

// Elément B absent → refus.
const keepB = elements.B;
delete elements.B;
const noEl = B.syncBtoA();
ok(noEl.ok === false && /Voie B non initialisée/.test(noEl.message), 'syncBtoA refuse une voie B absente');
elements.B = keepB;

// playbackRate non réglable → refus.
const frozen = { get playbackRate() { return 1; }, set playbackRate(v) { throw new Error('gelé'); } };
elements.B = frozen;
const frozenSync = B.syncBtoA();
ok(frozenSync.ok === false && /playbackRate/.test(frozenSync.message), 'syncBtoA signale un playbackRate non réglable');
elements.B = keepB;

// ===== startAll / stopAll =====
B.startAll();
ok(!!timerFor('A') && !!timerFor('B'), 'startAll démarre les deux voies');
B.stopAll();
ok(timerFor('A') === undefined && timerFor('B') === undefined, 'stopAll coupe les deux timers');
B.stopAll();
ok(true, 'stopAll sans timer ne lève rien');

// Constantes exposées.
ok(B.CONST.BPM_MIN === 60 && B.CONST.BPM_MAX === 200 && B.CONST.SYNC_LIMIT === 0.08,
  'CONST expose la plage et la limite de sync');
ok(updates.indexOf('B') !== -1 || B.getState('B') === 'locked', 'les transitions de B ont notifié l’UI');

console.log('\nBPM detector : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
if (fail) process.exit(1);
