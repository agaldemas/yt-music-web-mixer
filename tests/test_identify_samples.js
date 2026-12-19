/* English summary: Check local identification fixtures without relying on an external volume. */
'use strict';

/*
 * Identification de fichiers réels, hors du volume USB.
 *
 * Les fixtures audio vivent dans `tests/samples/` (voir son README). Ce test
 * vérifie, sans réseau, que chaque format présent est réellement exploitable
 * par la chaîne d'identification :
 *   - `js/audio-info.js` l'accepte (bouton 🔎 et popup disponibles) ;
 *   - la route `/api/identify` l'accepte par chemin (liste AUDIO_EXTENSIONS) ;
 *   - `shazamio-core` en tire une signature Shazam (décodage du conteneur) ;
 *   - `fpcalc` en tire une empreinte Chromaprint quand le binaire est là.
 *
 * L'identification en ligne (Shazam puis AcoustID) est facultative :
 * `YTWM_ONLINE_TESTS=1 node tests/test_identify_samples.js`.
 *
 * Sans fixtures (clone sans les binaires), le test s'arrête proprement en
 * succès : la suite ne dépend ni du volume MUSIC_DIV3 ni d'un fichier local.
 */

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SAMPLES_DIR = path.join(__dirname, 'samples');
const AudioInfo = require('../js/audio-info');
const registerIdentify = require('../server/routes/identify');
const { createMusicRecognition } = require('../server/music-recognition');

// Fixtures : MP3 aux noms neutres (cas réel), MP3 à identité connue, WAV
// converti de ce même morceau (preuve qu'un WAV est identifiable) et un WAV
// réel du volume, dont l'identité n'est pas garantie.
const FIXTURES = [
  { name: '08-piste-8.mp3', format: 'MP3', known: null },
  { name: '09-piste-9.mp3', format: 'MP3', known: null },
  { name: '10-piste-10.mp3', format: 'MP3', known: null },
  { name: 'awilo-longomba-coupe-bibamba.mp3', format: 'MP3', known: { title: /coup/i, artist: /awilo/i } },
  { name: 'awilo-coupe-bibamba-30s.wav', format: 'WAV', known: { title: /coup/i, artist: /awilo/i } },
  { name: 'papi.wav', format: 'WAV', known: null },
];

function presentFixtures() {
  return FIXTURES.filter((fixture) => fs.existsSync(path.join(SAMPLES_DIR, fixture.name)));
}

function skip(message) {
  console.log('SKIP:', message);
  process.exit(0);
}

function shazamSignature(filePath) {
  let recognizeBytes;
  try {
    ({ recognizeBytes } = require('shazamio-core'));
  } catch (error) {
    return { skipped: 'shazamio-core absent (' + error.code + ')' };
  }
  const bytes = fs.readFileSync(filePath).subarray(0, 16 * 1024 * 1024);
  const signatures = recognizeBytes(new Uint8Array(bytes), 0, 12);
  try {
    assert(Array.isArray(signatures) && signatures.length, 'aucune signature Shazam extraite');
    const signature = signatures[0];
    assert(/^data:audio\/vnd\.shazam\.sig;base64,/.test(String(signature.uri)), 'signature Shazam non conforme');
    assert(Number(signature.samplems) > 0, 'durée de signature nulle');
    return { signatures: signatures.length, samplems: Number(signature.samplems) };
  } finally {
    for (const signature of signatures || []) if (signature && typeof signature.free === 'function') signature.free();
  }
}

(async function main() {
  const fixtures = presentFixtures();
  if (!fixtures.length) skip('tests/samples/ vide — fixtures audio non versionnées');

  // 1 — Le module d'interface et la route acceptent les formats des fixtures.
  for (const fixture of fixtures) {
    assert(AudioInfo.isAudioFile(fixture.name), fixture.name + ' doit ouvrir le popup d’identification');
    const extension = path.extname(fixture.name).toLowerCase();
    assert(AudioInfo.isAudioFile('x' + extension), 'extension ' + extension + ' acceptée par audio-info');
  }
  console.log('OK   : audio-info accepte les formats des fixtures (' + fixtures.map((f) => f.format).join(', ') + ')');

  // 2 — La route d'identification lit chaque fixture depuis un dossier musique
  //     temporaire : aucun chemin du volume externe n'intervient.
  const musicRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-samples-'));
  const requested = [];
  const recognizer = {
    status: () => ({ configured: true, acoustidFallbackAvailable: true }),
    identifyFile: async (file) => {
      requested.push(path.basename(file));
      return [{ recordingId: 'shazam-93293428', title: 'Titre', artist: 'Artiste', provider: 'Shazam' }];
    },
    getRecording: async () => ({ recordingId: 'shazam-93293428', title: 'Titre', artist: 'Artiste' }),
  };
  const app = express();
  registerIdentify(app, { recognizer, musicRoot });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    for (const fixture of fixtures) {
      fs.copyFileSync(path.join(SAMPLES_DIR, fixture.name), path.join(musicRoot, fixture.name));
      const response = await fetch(base + '/api/identify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: fixture.name }),
      });
      const body = await response.json().catch(() => ({}));
      assert.strictEqual(response.status, 200, fixture.name + ' refusé par la route (' + (body.code || response.status) + ')');
      assert.strictEqual(body.matched, true, fixture.name + ' doit remonter une correspondance');
    }
    console.log('OK   : /api/identify accepte ' + fixtures.length + ' fixtures par chemin (' + requested.join(', ') + ')');

    // Un WAV peut être identifié, mais pas retagué : la route refuse l'écriture
    // de tags ID3 sur un conteneur qui n'en porte pas.
    const wav = fixtures.find((fixture) => fixture.format === 'WAV');
    if (wav) {
      const response = await fetch(base + '/api/identify/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: wav.name, tags: { title: 'Titre', artist: 'Artiste' } }),
      });
      const body = await response.json().catch(() => ({}));
      assert.strictEqual(response.status, 400, 'le retagage d’un WAV doit être refusé');
      assert.strictEqual(body.code, 'unsupported-audio', 'code attendu: unsupported-audio');
      assert.strictEqual(fs.existsSync(path.join(musicRoot, wav.name)), true, 'le WAV reste intact');
      console.log('OK   : un WAV reste identifiable et n’est jamais retagué');
    }
  } finally {
    server.close();
    fs.rmSync(musicRoot, { recursive: true, force: true });
  }

  // 3 — Décodage réel des conteneurs (ce que fait le serveur avant Shazam).
  for (const fixture of fixtures) {
    const filePath = path.join(SAMPLES_DIR, fixture.name);
    const result = shazamSignature(filePath);
    if (result.skipped) skip(result.skipped);
    console.log('OK   : signature Shazam ' + fixture.format + ' (' + fixture.name + ', ' + result.samplems + ' ms)');
  }

  // 4 — Empreinte Chromaprint, seulement si fpcalc est installé.
  const recognition = createMusicRecognition({ appKey: 'test-app-key' });
  for (const fixture of fixtures) {
    let fingerprint;
    try {
      fingerprint = await recognition.fingerprintFile(path.join(SAMPLES_DIR, fixture.name));
    } catch (error) {
      if (error.code === 'fpcalc-missing') {
        console.log('SKIP: fpcalc absent — empreinte Chromaprint non vérifiée');
        break;
      }
      throw error;
    }
    assert(fingerprint.duration > 0 && /^[A-Za-z0-9,_-]+$/.test(fingerprint.fingerprint), 'empreinte invalide pour ' + fixture.name);
    console.log('OK   : empreinte Chromaprint ' + fixture.format + ' (' + fixture.name + ', ' + fingerprint.duration + ' s)');
  }

  // 5 — Identification en ligne facultative : Shazam réel sur les fixtures.
  if (String(process.env.YTWM_ONLINE_TESTS || '') === '1') {
    const live = createMusicRecognition({ appKey: process.env.ACOUSTID_APP_KEY || '', userKey: process.env.ACOUSTID_USER_KEY || '' });
    for (const fixture of fixtures) {
      const matches = await live.identifyFile(path.join(SAMPLES_DIR, fixture.name));
      if (fixture.known) {
        assert(matches.length, 'aucune correspondance en ligne pour ' + fixture.name);
        assert(fixture.known.title.test(matches[0].title), 'titre inattendu: ' + matches[0].title);
        assert(fixture.known.artist.test(matches[0].artist), 'artiste inattendu: ' + matches[0].artist);
        console.log('OK   : identification en ligne ' + matches[0].provider + ' — ' + matches[0].artist + ' / ' + matches[0].title);
      } else {
        console.log('INFO : ' + fixture.name + ' → ' + (matches.length ? matches[0].artist + ' / ' + matches[0].title : 'aucune correspondance (toléré)'));
      }
    }
  } else {
    console.log('SKIP: identification en ligne (YTWM_ONLINE_TESTS=1 pour l’activer)');
  }

  console.log('\n✅ identification des fixtures audio : OK');
}()).catch((error) => {
  console.error('❌', error && error.message ? error.message : error);
  process.exit(1);
});
