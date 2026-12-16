/* English summary: Extract lightweight time slices from MP3 data without decoding the full file. */
/* mp3-slice.js — Découpeur ultra-léger et instantané de tranches MP3 (pure JS)
 *
 * Permet de découper une fenêtre de quelques minutes (ex: 3 min) directement
 * dans un gros ArrayBuffer MP3 (ex: 1h à 4h) sans jamais passer par le décodeur
 * complet de Web Audio API, évitant ainsi l'erreur EncodingError / OOM (2.5 Go).
 */

(function () {
  'use strict';

  // Trouve le prochain sync header MPEG frame (0xFF + bits sync)
  function findMp3FrameHeader(bytes, startOffset) {
    var len = bytes.length - 4;
    for (var i = Math.max(0, startOffset); i < len; i++) {
      if (bytes[i] === 0xFF && (bytes[i + 1] & 0xE0) === 0xE0) {
        var layer = (bytes[i + 1] >> 1) & 0x03;
        var bitrateIdx = (bytes[i + 2] >> 4) & 0x0F;
        var sampleRateIdx = (bytes[i + 2] >> 2) & 0x03;
        if (layer !== 0 && bitrateIdx !== 0 && bitrateIdx !== 15 && sampleRateIdx !== 3) {
          return i;
        }
      }
    }
    return -1;
  }

  /**
   * Extrait une tranche MP3 centrée sur `targetSec`.
   *
   * Par défaut la fenêtre dure `windowDurationSec` (compat), avec 30 s avant la
   * cible. Passer `{ beforeSec, afterSec }` pour une fenêtre explicitement
   * centrée — c'est ce qu'utilise le scratch : 60 s avant et 60 s après le cue,
   * au lieu de décoder le morceau entier (≈100 Mo de PCM par voie).
   *
   * @param {ArrayBuffer} arrayBuffer - Buffer complet du fichier local
   * @param {number} totalDurationSec - Durée totale estimée ou mesurée du morceau
   * @param {number} targetSec - Position courante de lecture (secondes)
   * @param {number} [windowDurationSec=180] - Durée de la tranche voulue (compat)
   * @param {{beforeSec?: number, afterSec?: number}} [options]
   * @returns {{ buffer: ArrayBuffer, sliceStartSec: number, sliceDurationSec: number }}
   */
  function sliceMp3Window(arrayBuffer, totalDurationSec, targetSec, windowDurationSec, options) {
    var opts = options || {};
    var winDur = windowDurationSec || 180;
    var beforeSec = (typeof opts.beforeSec === 'number') ? Math.max(0, opts.beforeSec) : 30;
    var afterSec = (typeof opts.afterSec === 'number') ? Math.max(0, opts.afterSec) : null;
    if (afterSec === null) {
      afterSec = Math.max(0, winDur - beforeSec);
      winDur = beforeSec + afterSec;
    } else {
      winDur = beforeSec + afterSec;
    }
    var totalDur = Math.max(1, totalDurationSec || 1);
    var bytes = new Uint8Array(arrayBuffer);

    // Fichier court : décoder tout est moins coûteux que de découper.
    if (totalDur <= winDur || bytes.length < 6 * 1024 * 1024) {
      return {
        buffer: arrayBuffer.slice(0),
        sliceStartSec: 0,
        sliceDurationSec: totalDur
      };
    }

    var startSec = Math.max(0, (targetSec || 0) - beforeSec);
    if (startSec + winDur > totalDur) {
      startSec = Math.max(0, totalDur - winDur);
    }

    var approxStartByte = Math.floor((startSec / totalDur) * bytes.length);
    var frameStart = findMp3FrameHeader(bytes, approxStartByte);
    if (frameStart === -1) frameStart = approxStartByte;

    var approxSliceBytes = Math.floor((winDur / totalDur) * bytes.length);
    var sliceEnd = Math.min(bytes.length, frameStart + approxSliceBytes);
    var slicedBytes = bytes.subarray(frameStart, sliceEnd);

    // Copie propre pour l'ArrayBuffer à décoder
    var copyBuf = new ArrayBuffer(slicedBytes.length);
    new Uint8Array(copyBuf).set(slicedBytes);

    var actualStartSec = (frameStart / bytes.length) * totalDur;

    return {
      buffer: copyBuf,
      sliceStartSec: actualStartSec,
      sliceDurationSec: winDur
    };
  }

  window.Mp3Slice = {
    sliceMp3Window: sliceMp3Window,
    // Aligne un offset brut sur le prochain en-tête de frame MPEG (utilisé par
    // le scratch quand il télécharge une plage d'octets sur un flux serveur).
    findFrameStart: findMp3FrameHeader
  };
})();
