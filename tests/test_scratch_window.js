/* English summary: Verify the bounded ±60 s scratch window geometry and frame alignment. */
/* Test : js/mp3-slice.js — fenêtre glissante du scratch.
 *
 * Le scratch ne doit plus décoder le morceau entier (±100 Mo de PCM par voie,
 * ce qui faisait tuer le renderer Android par le lowmemorykiller) mais une
 * tranche de 60 s avant / 60 s après la position. On vérifie ici la géométrie
 * de la découpe et l'alignement sur un en-tête de frame MPEG.
 */
'use strict';

const path = require('path');

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

/** Buffer MP3 synthétique : une frame (418 o) toutes les 26,12 ms. */
function makeMp3(durationSec, bytesPerSec) {
  const size = Math.round(durationSec * bytesPerSec);
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 418) {
    buf[i] = 0xFF;
    buf[i + 1] = 0xFB;   // MPEG-1 Layer III
    buf[i + 2] = 0x90;   // bitrate 128 kbps, 44,1 kHz
    buf[i + 3] = 0x00;
  }
  return buf.buffer;
}

function main() {
  global.window = {};
  require(path.join(__dirname, '..', 'js/mp3-slice.js'));
  const Slice = global.window.Mp3Slice;

  console.log('=== Test 1 : API exposée ===');
  assert('sliceMp3Window', typeof Slice.sliceMp3Window === 'function');
  assert('findFrameStart (alignement MPEG)', typeof Slice.findFrameStart === 'function');

  console.log('\n=== Test 2 : fenêtre ±60 s autour du cue ===');
  {
    const buf = makeMp3(600, 12000);        // 7,2 Mo — au-dessus du seuil de découpe
    const res = Slice.sliceMp3Window(buf, 600, 300, 120, { beforeSec: 60, afterSec: 60 });
    assert('début ≈ cue − 60 s (240 s)', Math.abs(res.sliceStartSec - 240) <= 1, res.sliceStartSec.toFixed(1));
    assert('durée ≈ 120 s', Math.abs(res.sliceDurationSec - 120) <= 1, res.sliceDurationSec);
    assert('taille ≈ 1/5 du fichier (±10 %)',
      Math.abs(res.buffer.byteLength / buf.byteLength - 0.2) < 0.02,
      (res.buffer.byteLength / buf.byteLength).toFixed(3));
    assert('PCM attendu ≲ 42 Mo (mémoire bornée)',
      res.sliceDurationSec * 44100 * 2 * 4 / 1024 / 1024 <= 43,
      (res.sliceDurationSec * 44100 * 2 * 4 / 1024 / 1024).toFixed(1) + ' Mo');
  }

  console.log('\n=== Test 3 : début de morceau (pas de fenêtre avant 0) ===');
  {
    const buf = makeMp3(600, 12000);
    const res = Slice.sliceMp3Window(buf, 600, 10, 120, { beforeSec: 60, afterSec: 60 });
    assert('début calé à 0', res.sliceStartSec <= 1, res.sliceStartSec.toFixed(1));
  }

  console.log('\n=== Test 4 : fin de morceau (fenêtre complète) ===');
  {
    const buf = makeMp3(600, 12000);
    const res = Slice.sliceMp3Window(buf, 600, 595, 120, { beforeSec: 60, afterSec: 60 });
    assert('début ≈ 480 s pour ne pas dépasser la fin',
      Math.abs(res.sliceStartSec - 480) <= 1, res.sliceStartSec.toFixed(1));
  }

  console.log('\n=== Test 5 : signature historique (compat) ===');
  {
    const buf = makeMp3(600, 12000);
    const res = Slice.sliceMp3Window(buf, 600, 300, 180);
    assert('début ≈ cue − 30 s (270 s)', Math.abs(res.sliceStartSec - 270) <= 1, res.sliceStartSec.toFixed(1));
    assert('durée 180 s', Math.abs(res.sliceDurationSec - 180) <= 1, res.sliceDurationSec);
  }

  console.log('\n=== Test 6 : fichier court décodé en entier ===');
  {
    const buf = makeMp3(90, 12000);         // 1 Mo : pas de découpe
    const res = Slice.sliceMp3Window(buf, 90, 45, 120, { beforeSec: 60, afterSec: 60 });
    assert('offset 0', res.sliceStartSec === 0);
    assert('buffer complet', res.buffer.byteLength === buf.byteLength);
  }

  console.log('\n=== Test 7 : alignement sur un en-tête de frame ===');
  {
    const bytes = new Uint8Array(4096);     // que des zéros
    assert('aucun en-tête → -1', Slice.findFrameStart(bytes, 0) === -1, Slice.findFrameStart(bytes, 0));
    bytes[1000] = 0xFF; bytes[1001] = 0xFB; bytes[1002] = 0x90; bytes[1003] = 0x00;
    assert('en-tête trouvé à 1000', Slice.findFrameStart(bytes, 0) === 1000, Slice.findFrameStart(bytes, 0));
    assert('recherche depuis 1001 → -1 (pas de faux positif)',
      Slice.findFrameStart(bytes, 1001) === -1, Slice.findFrameStart(bytes, 1001));
  }

  console.log(`\nFenêtre scratch (±60 s) : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
