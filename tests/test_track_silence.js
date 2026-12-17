#!/usr/bin/env node
/* English summary: Verify inaudible-head and real-end measurement on synthetic signals. */
'use strict';
// js/track-silence.js : mesure du silence de tête (RMS) et de la fin réelle
// (spectre). Signaux synthétiques à 8 kHz — aucun MP3, aucune dépendance.
const RATE = 8000;
let pass = 0;

function ok(value, message) {
  if (!value) throw new Error(message);
  pass++;
}

function near(actual, expected, tol, message) {
  if (!(Math.abs(Number(actual) - Number(expected)) <= tol)) {
    throw new Error(message + ' (attendu ' + expected + ' ±' + tol + ', obtenu ' + actual + ')');
  }
  pass++;
}

const BASE_CONFIG = {
  MIX_SPECTRUM_FFT: 1024,
  MIX_SPECTRUM_HOP: 512,
  MIX_SILENCE_DB: -45,
  MIX_SILENCE_MIN_SEC: 0.25,
  MIX_SILENCE_HEAD_MAX_SEC: 30,
  MIX_SILENCE_TAIL_MAX_SEC: 30,
  MIX_SILENCE_MEASURE_SEC: 12,
  MIX_TAIL_WINDOW_SEC: 45,
  MIX_END_MEDIAN_DROP_DB: 25,
  MIX_END_HIGH_RATIO_MIN: 0.05,
  MIX_END_CENTROID_MIN_HZ: 300,
  MIX_TAIL_GUARD_SEC: 0.3,
  MIX_MEASURE_BUFFER_MAX_BYTES: 64 * 1024 * 1024,
};

// Recharge le module avec sa propre configuration : les caches internes
// (mesures, buffers, pics) repartent vides à chaque scénario.
function load(config) {
  global.window = { YT_CONFIG: Object.assign({}, BASE_CONFIG, config || {}) };
  delete require.cache[require.resolve('../js/track-silence.js')];
  require('../js/track-silence.js');
  return global.window.TrackSilence;
}

// ===== Signaux synthétiques ===============================================

function silence(seconds) {
  return new Float32Array(Math.round(seconds * RATE));
}

function tone(seconds, amplitude) {
  const out = new Float32Array(Math.round(seconds * RATE));
  const amp = amplitude === undefined ? 0.3 : amplitude;
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    out[i] = amp * 0.6 * Math.sin(2 * Math.PI * 440 * t) + amp * 0.4 * Math.sin(2 * Math.PI * 3000 * t);
  }
  return out;
}

// Fondu linéaire d'amplitude : de `amplitude` à 0.
function fadeOut(seconds, amplitude) {
  const out = tone(seconds, amplitude);
  for (let i = 0; i < out.length; i++) out[i] *= 1 - i / out.length;
  return out;
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

(async function () {
  console.log('=== Test 1 : silence de tête ===');
  {
    const TS = load();
    const frames = TS.analyseSamples(concat([silence(2), tone(10)]), RATE, 0);
    ok(frames.length > 100, 'trames produites');
    ok(frames[0].db < -60, 'première trame silencieuse');
    ok(frames[frames.length - 1].db > -20, 'dernière trame sonore');

    const head = TS.decideHead(frames, 0);
    near(head.headSilence, 2, 0.2, '2 s de silence avant le premier son');
    ok(head.measured === 'exact', 'mesure exacte annoncée');

    // Cue posé au milieu du silence : on ne compte que ce qui reste à sauter.
    const later = TS.decideHead(frames, 1.2);
    near(later.headSilence, 0.8, 0.25, 'silence restant depuis un cue avancé');

    // Cue posé sur le son : aucun décalage.
    const onSound = TS.decideHead(frames, 3);
    ok(onSound.headSilence === 0, 'aucun décalage quand le son est déjà là');
  }

  console.log('=== Test 2 : silence de fin (arrêt net) ===');
  {
    const TS = load();
    const frames = TS.analyseSamples(concat([tone(14), silence(6)]), RATE, 0);
    const end = TS.decideEnd(frames, 20);
    near(end.audibleEnd, 14.3, 0.7, 'fin réelle à la dernière trame sonore + garde');
    near(end.tailSilence, 5.7, 0.7, 'silence de fin mesuré');
    ok(end.measured === 'exact', 'mesure exacte annoncée');
  }

  console.log('=== Test 3 : fondu de sortie détecté par le spectre ===');
  {
    const TS = load();
    // Le niveau reste au-dessus de −45 dBFS longtemps après le début du fondu :
    // seul le spectre (médiane − 25 dB) place la fin réelle.
    const frames = TS.analyseSamples(concat([tone(12), fadeOut(6), silence(2)]), RATE, 0);
    const end = TS.decideEnd(frames, 20);
    ok(end.audibleEnd < 19, 'fin réelle ramenée avant la fin du fichier (' + end.audibleEnd.toFixed(2) + ')');
    ok(end.audibleEnd > 15, 'la fin n\'est pas ramenée au début du fondu');
    ok(end.tailSilence > 0.8, 'silence résiduel détecté après le fondu');
  }

  console.log('=== Test 4 : accord tenu jusqu\'au bout ===');
  {
    const TS = load();
    const frames = TS.analyseSamples(tone(20), RATE, 0);
    const end = TS.decideEnd(frames, 20);
    near(end.audibleEnd, 20, 1, 'aucun retrait quand le son tient jusqu\'à la fin');
    ok(end.tailSilence === 0, 'aucun silence inventé');
  }

  console.log('=== Test 5 : piste muette et clic isolé ===');
  {
    const TS = load();
    const silent = TS.analyseSamples(silence(8), RATE, 0);
    const head = TS.decideHead(silent, 0);
    const end = TS.decideEnd(silent, 8);
    ok(head.headSilence === 0 && head.measured === 'none', 'piste muette : aucune décision');
    ok(end.audibleEnd === 8 && end.measured === 'none', 'piste muette : fin inchangée');

    // Un clic de 40 ms dans le silence ne compte pas comme un départ.
    const burst = tone(0.04, 0.4);
    const withClick = TS.analyseSamples(concat([silence(3), burst, silence(2), tone(6)]), RATE, 0);
    const clicked = TS.decideHead(withClick, 0);
    ok(clicked.headSilence > 4, 'clic isolé ignoré (' + clicked.headSilence.toFixed(2) + ' s)');
  }

  console.log('=== Test 6 : plafond de tête à 30 s ===');
  {
    const TS = load();
    const peaks = new Array(200).fill(0.2);
    for (let i = 0; i < 100; i++) peaks[i] = 0; // 100 barres muettes sur 200 s
    const result = TS.decideFromPeaks(peaks, 200, { cueAt: 0, endAt: 200 });
    ok(result.headSilence === 30, 'plafond de 30 s appliqué (' + result.headSilence + ')');
  }

  console.log('=== Test 7 : repli sur les pics du tracé d\'onde ===');
  {
    const TS = load();
    const peaks = new Array(100).fill(0.2);
    for (let i = 0; i < 5; i++) peaks[i] = 0;
    for (let i = 90; i < 100; i++) peaks[i] = 0;
    const result = TS.decideFromPeaks(peaks, 100, { cueAt: 0, endAt: 100 });
    ok(result.measured === 'peaks', 'mesure dégradée annoncée');
    near(result.headSilence, 5, 1, 'silence de tête vu par les pics');
    near(result.audibleEnd, 90, 1, 'fin réelle vue par les pics');

    const allSound = TS.decideFromPeaks(new Array(50).fill(0.3), 50, { cueAt: 0, endAt: 50 });
    ok(allSound.headSilence === 0 && allSound.audibleEnd === 50, 'aucun décalage sans silence');
  }

  console.log('=== Test 8 : mesure sans buffer — pics de la voie puis rien ===');
  {
    const TS = load();
    const noPeaks = await TS.measure({ key: 'a', cueAt: 0, endAt: 100, deck: 'A' });
    ok(noPeaks.measured === 'none', 'sans source : aucune mesure');
    ok(noPeaks.audibleEnd === 100 && noPeaks.headSilence === 0, 'bornes inchangées');

    const peaks = new Array(100).fill(0.2);
    for (let i = 0; i < 4; i++) peaks[i] = 0;
    TS.setPeaks('A', peaks, 100);
    const withPeaks = await TS.measure({ key: 'a', cueAt: 0, endAt: 100, deck: 'A' });
    ok(withPeaks.measured === 'peaks', 'repli pics utilisé');
    near(withPeaks.headSilence, 4, 1, 'silence de tête depuis les pics');

    const again = await TS.measure({ key: 'a', cueAt: 0, endAt: 100, deck: 'A' });
    ok(again === withPeaks, 'mesure mémorisée (aucun recalcul)');
    ok(TS.get(TS.measureId('a', 0, 100)) === withPeaks, 'accessible par identifiant');

    // Deux extraits du même fichier ne partagent pas la mesure.
    const other = await TS.measure({ key: 'a', cueAt: 30, endAt: 100, deck: 'A' });
    ok(other !== withPeaks, 'bornes différentes = mesure distincte');

    // Une autre voie (autre tracé de pics) ne réutilise pas la même mesure.
    TS.clear('A');
    const cleared = await TS.measure({ key: 'b', cueAt: 0, endAt: 100, deck: 'A' });
    ok(cleared.measured === 'none', 'pics oubliés après clear(voie)');
  }

  console.log('=== Test 9 : plafond mémoire du buffer ===');
  {
    const TS = load({ MIX_MEASURE_BUFFER_MAX_BYTES: 1024 });
    ok(TS.keepBuffer('A', { byteLength: 4096 }, 10) === false, 'buffer trop gros refusé');
    ok(TS.keepBuffer('A', { byteLength: 512 }, 10) === true, 'buffer accepté sous le plafond');
    TS.dropBuffer('A');
    const after = await TS.measure({ key: 'petit', cueAt: 0, endAt: 10, deck: 'A' });
    ok(after.measured === 'none', 'buffer libéré : aucune mesure');
  }

  console.log(`\nMesure du silence (tête + fin spectrale) : ${pass} vérifications passées.`);
})().catch((err) => {
  console.error('Échec :', err && err.message ? err.message : err);
  process.exit(1);
});