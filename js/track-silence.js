/* English summary: measure the inaudible head and the real audible end of a track. */
/* track-silence.js — Mesure du silence de tête et de la fin réelle d'un morceau
 *
 * Le mix automatique de la playlist enchaîne aujourd'hui sur des bornes
 * théoriques (`cueEndAt` ou la durée du fichier) : il joue le silence de tête de
 * la piste entrante et fond dans le vide quand la sortante s'est déjà tue.
 *
 * Ce module mesure les deux extrémités qui comptent :
 *   - `headSilence` : durée, depuis le cue de départ, avant le premier son
 *     soutenu (RMS par trame) ;
 *   - `audibleEnd`  : dernière position encore MUSICALE avant la fin, décidée
 *     sur le spectre (FFT 1024) et non sur le seul niveau — un fondu de sortie
 *     reste audible bien au-dessus de n'importe quel seuil de silence.
 *
 * Aucune requête, aucun décodage complet : on découpe deux fenêtres bornées
 * (autour du cue, avant la fin) avec `Mp3Slice.sliceMp3Window` et on les décode
 * en 8 kHz dans un `OfflineAudioContext`, exactement comme le tracé d'onde
 * (`AudioEngine.decodePeaksProgressive`). Sans buffer, on retombe sur les pics
 * déjà calculés pour ce tracé ; sans rien, on ne mesure pas et l'appelant garde
 * son comportement d'origine. Une mesure ne bloque jamais un enchaînement.
 *
 * Tolérance assumée : on supprime les blancs, pas l'imprécision de l'horloge.
 * Perdre une seconde de musique par transition est acceptable ; les trames font
 * 64 ms à 8 kHz, largement assez pour ça.
 */
(function () {
  'use strict';

  var SAMPLE_RATE = 8000;
  var CACHE_MAX = 300;

  var cache = new Map();   // id -> { headSilence, audibleEnd, tailSilence, measured }
  var buffers = {};        // clé de piste -> { buffer, duration }
  var peaks = {};          // voie -> { key, peaks, duration }

  function cfg() { return window.YT_CONFIG || {}; }

  function num(name, fallback) {
    var value = Number(cfg()[name]);
    // Le signe compte : `MIX_SILENCE_DB` vaut −45, pas 45.
    return Number.isFinite(value) && value !== 0 ? value : fallback;
  }

  function deckKey(deck) { return deck === 'B' ? 'B' : 'A'; }

  // Identité d'une mesure : la piste ET les bornes demandées (deux extraits du
  // même fichier ne se mesurent pas au même endroit).
  function measureId(key, cueAt, endAt) {
    return String(key || '') + '@' + Number(cueAt || 0).toFixed(1) + '-' + Number(endAt || 0).toFixed(1);
  }

  function hopSec() {
    var hop = num('MIX_SPECTRUM_HOP', 512);
    return hop / SAMPLE_RATE;
  }

  function runFrames() {
    var minSec = num('MIX_SILENCE_MIN_SEC', 0.25);
    return Math.max(2, Math.ceil(minSec / hopSec()));
  }

  // ===== FFT radix-2 en place (taille puissance de 2) =======================

  var fftSize = 0;
  var fftRe = null;
  var fftIm = null;
  var fftRev = null;
  var fftCos = null;
  var fftSin = null;

  function prepareFft(n) {
    if (fftSize === n) return true;
    if (!(n >= 2) || (n & (n - 1)) !== 0) return false;
    fftSize = n;
    fftRe = new Float32Array(n);
    fftIm = new Float32Array(n);
    fftRev = new Uint32Array(n);
    var bits = Math.round(Math.log(n) / Math.LN2);
    for (var i = 0; i < n; i++) {
      var x = i;
      var reversed = 0;
      for (var bit = 0; bit < bits; bit++) {
        reversed = (reversed << 1) | (x & 1);
        x >>= 1;
      }
      fftRev[i] = reversed;
    }
    fftCos = new Float32Array(n / 2);
    fftSin = new Float32Array(n / 2);
    for (var k = 0; k < n / 2; k++) {
      fftCos[k] = Math.cos(-2 * Math.PI * k / n);
      fftSin[k] = Math.sin(-2 * Math.PI * k / n);
    }
    return true;
  }

  function fft(samples) {
    var n = fftSize;
    for (var i = 0; i < n; i++) {
      var to = fftRev[i];
      fftRe[to] = samples[i] || 0;
      fftIm[to] = 0;
    }
    for (var size = 2; size <= n; size <<= 1) {
      var half = size >> 1;
      var step = n / size;
      for (var start = 0; start < n; start += size) {
        for (var j = 0; j < half; j++) {
          var cos = fftCos[j * step];
          var sin = fftSin[j * step];
          var a = start + j;
          var b = a + half;
          var tr = fftRe[b] * cos - fftIm[b] * sin;
          var ti = fftRe[b] * sin + fftIm[b] * cos;
          fftRe[b] = fftRe[a] - tr;
          fftIm[b] = fftIm[a] - ti;
          fftRe[a] += tr;
          fftIm[a] += ti;
        }
      }
    }
  }

  // ===== Analyse d'un signal en trames =====================================
  //
  // Une trame = { t (secondes absolues), db (RMS dBFS), centroid (Hz),
  //               highRatio (part d'énergie 2–8 kHz) }.
  // `startSec` replace la trame sur la timeline du morceau.

  function analyseSamples(samples, sampleRate, startSec) {
    var n = Math.max(64, Math.round(num('MIX_SPECTRUM_FFT', 1024)));
    var hop = Math.max(32, Math.round(num('MIX_SPECTRUM_HOP', 512)));
    var rate = Number(sampleRate) || SAMPLE_RATE;
    var frames = [];
    if (!samples || !samples.length || !prepareFft(n)) return frames;
    var lowBin = Math.max(1, Math.round(200 / rate * n));
    var midBin = Math.max(lowBin + 1, Math.round(2000 / rate * n));
    var highBin = Math.max(midBin + 1, Math.round(8000 / rate * n));
    var hann = new Float32Array(n);
    for (var w = 0; w < n; w++) hann[w] = 0.5 - 0.5 * Math.cos(2 * Math.PI * w / (n - 1));

    var scratch = new Float32Array(n);
    for (var offset = 0; offset + n <= samples.length; offset += hop) {
      var sumSquares = 0;
      for (var i = 0; i < n; i++) {
        var v = samples[offset + i];
        sumSquares += v * v;
        scratch[i] = v * hann[i];
      }
      var rms = Math.sqrt(sumSquares / n);
      var db = rms > 0 ? 20 * Math.log(rms) / Math.LN10 : -140;
      fft(scratch);
      var energyLow = 0;
      var energyMid = 0;
      var energyHigh = 0;
      var magnitudeSum = 0;
      var weighted = 0;
      var half = n / 2;
      for (var bin = 1; bin < half; bin++) {
        var mag = Math.sqrt(fftRe[bin] * fftRe[bin] + fftIm[bin] * fftIm[bin]);
        if (mag <= 0) continue;
        var power = mag * mag;
        if (bin < lowBin) energyLow += power;
        else if (bin < midBin) energyMid += power;
        else if (bin < highBin) energyHigh += power;
        magnitudeSum += mag;
        weighted += mag * (bin * rate / n);
      }
      var total = energyLow + energyMid + energyHigh;
      frames.push({
        t: (Number(startSec) || 0) + offset / rate,
        db: db,
        centroid: magnitudeSum > 0 ? weighted / magnitudeSum : 0,
        highRatio: total > 0 ? energyHigh / total : 0,
      });
    }
    return frames;
  }

  function median(values) {
    if (!values.length) return -140;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // Une trame porte-t-elle encore de la musique ? Trois conditions : au-dessus
  // du seuil absolu, pas plus de 25 dB sous la médiane du morceau (ce qui
  // élimine la queue d'un long fondu), et pas seulement du grave ou du souffle.
  function isMusical(frame, medianDb) {
    if (!frame) return false;
    if (frame.db < num('MIX_SILENCE_DB', -45)) return false;
    if (frame.db < medianDb - num('MIX_END_MEDIAN_DROP_DB', 25)) return false;
    var highMin = Number(cfg().MIX_END_HIGH_RATIO_MIN);
    if (!Number.isFinite(highMin)) highMin = 0.05;
    var centroidMin = num('MIX_END_CENTROID_MIN_HZ', 300);
    return frame.highRatio >= highMin || frame.centroid >= centroidMin;
  }

  function markMusical(frames) {
    if (!frames || !frames.length) return -140;
    var medianDb = median(frames.map(function (frame) { return frame.db; }));
    frames.forEach(function (frame) { frame.musical = isMusical(frame, medianDb); });
    return medianDb;
  }

  function sustainedFrom(frames, startIndex, run) {
    for (var i = Math.max(0, startIndex); i + run <= frames.length; i++) {
      var ok = true;
      for (var k = 0; k < run; k++) {
        if (!frames[i + k].musical) { ok = false; break; }
      }
      if (ok) return i;
    }
    return -1;
  }

  function sustainedBack(frames, endIndex, run) {
    for (var i = Math.min(endIndex, frames.length - 1); i - run + 1 >= 0; i--) {
      var ok = true;
      for (var k = 0; k < run; k++) {
        if (!frames[i - k].musical) { ok = false; break; }
      }
      if (ok) return i;
    }
    return -1;
  }

  // Tête : combien de temps, depuis le cue, avant le premier son soutenu.
  function decideHead(frames, cueAt) {
    var start = Math.max(0, Number(cueAt) || 0);
    if (!frames || !frames.length) return { headSilence: 0, measured: 'none' };
    markMusical(frames);
    if (!frames.some(function (frame) { return frame.musical; })) {
      return { headSilence: 0, measured: 'none' };
    }
    var fromIndex = Math.max(0, Math.round((start - frames[0].t) / hopSec()));
    var firstSound = sustainedFrom(frames, fromIndex, runFrames());
    if (firstSound < 0) return { headSilence: 0, measured: 'none' };
    var silent = Math.max(0, frames[firstSound].t - start);
    if (silent < num('MIX_SILENCE_MIN_SEC', 0.25)) return { headSilence: 0, measured: 'exact' };
    return { headSilence: Math.min(num('MIX_SILENCE_HEAD_MAX_SEC', 30), silent), measured: 'exact' };
  }

  // Fin : dernière trame encore musicale, + garde de 0,3 s pour ne pas couper
  // un son perceptible. Jamais plus de `MIX_SILENCE_TAIL_MAX_SEC` retirés.
  function decideEnd(frames, endAt) {
    var base = Math.max(0, Number(endAt) || 0);
    if (!frames || !frames.length || !(base > 0)) {
      return { audibleEnd: base, tailSilence: 0, measured: 'none' };
    }
    markMusical(frames);
    if (!frames.some(function (frame) { return frame.musical; })) {
      return { audibleEnd: base, tailSilence: 0, measured: 'none' };
    }
    var toIndex = Math.min(frames.length - 1, Math.max(0, Math.round((base - frames[0].t) / hopSec())));
    var lastSound = sustainedBack(frames, toIndex, runFrames());
    if (lastSound < 0) return { audibleEnd: base, tailSilence: 0, measured: 'none' };
    var guard = num('MIX_TAIL_GUARD_SEC', 0.3);
    var end = Math.min(base, frames[lastSound].t + hopSec() + guard);
    var trimmed = Math.min(num('MIX_SILENCE_TAIL_MAX_SEC', 30), base - end);
    var audibleEnd = base - Math.max(0, trimmed);
    return { audibleEnd: audibleEnd, tailSilence: Math.max(0, base - audibleEnd), measured: 'exact' };
  }

  // Les deux extrémités d'un même relevé de trames (tests, usage direct).
  function decide(frames, options) {
    var head = decideHead(frames, options && options.cueAt);
    var end = decideEnd(frames, options && options.endAt);
    return {
      headSilence: head.headSilence,
      audibleEnd: end.audibleEnd,
      tailSilence: end.tailSilence,
      measured: head.measured === 'exact' || end.measured === 'exact' ? 'exact' : 'none',
    };
  }

  // ===== Repli « pics » (tracé d'onde déjà calculé) ========================

  function decideFromPeaks(peakList, duration, options) {
    var cueAt = Math.max(0, Number(options && options.cueAt) || 0);
    var endAt = Math.max(0, Number(options && options.endAt) || 0) || Number(duration) || 0;
    var result = { headSilence: 0, audibleEnd: endAt, tailSilence: 0, measured: 'none' };
    if (!peakList || !peakList.length || !(duration > 0) || !(endAt > 0)) return result;
    var bar = duration / peakList.length;
    // Les pics sont des amplitudes 0..1 : −45 dBFS ≈ 0,006.
    var floor = Math.pow(10, num('MIX_SILENCE_DB', -45) / 20);
    var first = -1;
    var last = -1;
    for (var i = 0; i < peakList.length; i++) {
      if (peakList[i] > floor) { if (first < 0) first = i; last = i; }
    }
    if (first < 0) return result;
    var startBar = Math.min(peakList.length - 1, Math.max(0, Math.floor(cueAt / bar)));
    if (first >= startBar) {
      var silent = Math.max(0, first * bar - cueAt);
      if (silent >= num('MIX_SILENCE_MIN_SEC', 0.25)) {
        result.headSilence = Math.min(num('MIX_SILENCE_HEAD_MAX_SEC', 30), silent);
      }
    }
    var observed = Math.min(endAt, (last + 1) * bar);
    if (observed > 0 && observed < endAt) {
      var audibleEnd = Math.max(endAt - num('MIX_SILENCE_TAIL_MAX_SEC', 30), observed);
      result.audibleEnd = audibleEnd;
      result.tailSilence = Math.max(0, endAt - audibleEnd);
    }
    result.measured = 'peaks';
    return result;
  }

  // ===== Accès aux sources (buffer complet, pics) ==========================
  //
  // Le buffer comme les pics sont indexés par VOIE : la mesure est demandée
  // juste après le chargement de la piste sur cette voie, et un changement de
  // morceau remplace la source. L'identité de la piste reste dans l'id de
  // mesure (`measureId`), donc un résultat mémorisé ne se confond jamais avec
  // celui d'un autre morceau.

  function keepBuffer(slot, arrayBuffer, duration) {
    var id = deckKey(slot);
    if (!arrayBuffer || !arrayBuffer.byteLength) return false;
    var maxBytes = num('MIX_MEASURE_BUFFER_MAX_BYTES', 64 * 1024 * 1024);
    if (arrayBuffer.byteLength > maxBytes) {
      delete buffers[id];
      return false;
    }
    buffers[id] = { buffer: arrayBuffer, duration: Number(duration) || 0 };
    return true;
  }

  function dropBuffer(slot) {
    if (slot) delete buffers[deckKey(slot)];
  }

  function setPeaks(deck, peakList, duration) {
    peaks[deckKey(deck)] = peakList && peakList.length
      ? { peaks: peakList, duration: Number(duration) || 0 }
      : null;
  }

  function clear(deck) {
    if (deck) {
      delete peaks[deckKey(deck)];
      delete buffers[deckKey(deck)];
      return;
    }
    peaks = {};
    buffers = {};
    cache.clear();
  }

  // Une mesure « aucune » n'est jamais mémorisée : la source peut arriver plus
  // tard (buffer téléchargé, pics calculés) et une absence ne doit pas figer
  // le résultat pour la session.
  function cachePut(id, result) {
    if (!result || result.measured === 'none') return result;
    cache.set(id, result);
    while (cache.size > CACHE_MAX) {
      var oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
    return result;
  }

  function get(id) { return cache.get(String(id || '')) || null; }

  // ===== Mesure d'une entrée ==============================================

  function sliceWindow(entry, centerSec, widthSec) {
    var Mp3Slice = window.Mp3Slice;
    if (!Mp3Slice || typeof Mp3Slice.sliceMp3Window !== 'function') return null;
    var duration = entry.duration > 0 ? entry.duration : centerSec + widthSec;
    var half = widthSec / 2;
    try {
      return Mp3Slice.sliceMp3Window(entry.buffer, duration, centerSec, widthSec,
        { beforeSec: half, afterSec: half });
    } catch (_) {
      return null;
    }
  }

  function decode(slice) {
    var OfflineCtor = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtor || !slice) return Promise.resolve(null);
    var offline;
    try {
      offline = new OfflineCtor(1, 1, SAMPLE_RATE);
    } catch (_) {
      return Promise.reject(new Error('OfflineAudioContext indisponible'));
    }
    var copy = slice.buffer.slice(0);
    return offline.decodeAudioData(copy).then(function (decoded) {
      var channel = decoded.numberOfChannels > 1 ? 1 : 0;
      return { samples: decoded.getChannelData(channel), startSec: Number(slice.sliceStartSec) || 0 };
    });
  }

  function fallback(opts, id) {
    var deckPeaks = peaks[deckKey(opts.deck)];
    if (deckPeaks && deckPeaks.peaks) {
      return cachePut(id, decideFromPeaks(deckPeaks.peaks, deckPeaks.duration || opts.duration,
        { cueAt: opts.cueAt, endAt: opts.endAt }));
    }
    return cachePut(id, { headSilence: 0, audibleEnd: opts.endAt, tailSilence: 0, measured: 'none' });
  }

  function measure(options) {
    var opts = options || {};
    var key = String(opts.key || '');
    var duration = Number(opts.duration) || 0;
    var endAt = Math.max(0, Number(opts.endAt) || 0);
    var cueAt = Math.max(0, Number(opts.cueAt) || 0);
    var id = measureId(key, cueAt, endAt);
    var cached = cache.get(id);
    if (cached) return Promise.resolve(cached);

    var entry = buffers[deckKey(opts.deck)];
    if (!entry || !entry.buffer) return Promise.resolve(fallback({
      deck: opts.deck, cueAt: cueAt, endAt: endAt, duration: duration,
    }, id));

    var span = { buffer: entry.buffer, duration: entry.duration || duration };
    var headWidth = num('MIX_SILENCE_MEASURE_SEC', 12);
    var tailWidth = num('MIX_TAIL_WINDOW_SEC', 45);
    // Fin inconnue (durée pas encore décodée) : la fenêtre de fin ne veut rien
    // dire, on ne mesure que la tête et on laisse la fin telle quelle.
    var headTask = decode(sliceWindow(span, cueAt + headWidth / 2, headWidth)).catch(function () { return null; });
    var tailTask = endAt > tailWidth
      ? decode(sliceWindow(span, endAt - tailWidth / 2, tailWidth)).catch(function () { return null; })
      : Promise.resolve(null);

    return Promise.all([headTask, tailTask]).then(function (spans) {
      var headFrames = spans[0] ? analyseSamples(spans[0].samples, SAMPLE_RATE, spans[0].startSec) : [];
      var tailFrames = spans[1] ? analyseSamples(spans[1].samples, SAMPLE_RATE, spans[1].startSec) : [];
      if (!headFrames.length && !tailFrames.length) {
        return fallback({ deck: opts.deck, cueAt: cueAt, endAt: endAt, duration: duration }, id);
      }
      var head = decideHead(headFrames, cueAt);
      var end = decideEnd(tailFrames, endAt);
      var measured = head.measured === 'exact' || end.measured === 'exact' ? 'exact' : 'none';
      return cachePut(id, {
        headSilence: head.headSilence,
        audibleEnd: end.audibleEnd || endAt,
        tailSilence: end.tailSilence || 0,
        measured: measured,
      });
    });
  }

  window.TrackSilence = {
    measure: measure,
    get: get,
    measureId: measureId,
    keepBuffer: keepBuffer,
    dropBuffer: dropBuffer,
    setPeaks: setPeaks,
    clear: clear,
    // Exposés pour les tests : aucune décision sans trames ni signal.
    analyseSamples: analyseSamples,
    decide: decide,
    decideHead: decideHead,
    decideEnd: decideEnd,
    decideFromPeaks: decideFromPeaks,
  };
})();
