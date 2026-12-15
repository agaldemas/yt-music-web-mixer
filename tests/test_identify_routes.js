/* English summary: Verify local identification routes confine files and preserve ID3 tags. */
'use strict';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseId3v2, readId3TextTags } = require('../server/media');
const registerIdentify = require('../server/routes/identify');

(async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-identify-route-'));
  const musicRoot = path.join(tempRoot, 'music');
  fs.mkdirSync(musicRoot);
  const trackPath = path.join(musicRoot, 'piste 1.mp3');
  const audio = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]);
  fs.writeFileSync(trackPath, audio);
  const identifyInputs = [];
  const identifyKeys = [];
  const identifyUserKeys = [];
  const coverBytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  const recordingId = 'shazam-93293428';
  const recognizer = {
    status: () => ({ configured: true }),
    identifyFile: async (file, appKey, userKey) => {
      identifyInputs.push(file);
      identifyKeys.push(appKey);
      identifyUserKeys.push(userKey);
      return [{ recordingId, title: 'Titre', artist: 'Artiste', provider: 'Shazam' }];
    },
    getRecording: async (id) => ({
      recordingId: id, title: 'Titre final', artist: 'Artiste', album: 'Album', date: '2001', genre: 'Rock', track: '2', releaseId: '22222222-2222-4222-8222-222222222222',
      artwork: { mimeType: 'image/jpeg', data: coverBytes },
    }),
  };
  const app = express();
  registerIdentify(app, { recognizer, musicRoot, maxUploadBytes: 16 });
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;

    let response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Acoustid-App-Key': 'client-test-key', 'Acoustid-User-Key': 'user-test-key' },
      body: JSON.stringify({ path: 'piste 1.mp3' }),
    });
    assert.strictEqual(response.status, 200);
    const identifiedPath = await response.json();
    assert.strictEqual(identifiedPath.matches[0].title, 'Titre');
    assert.strictEqual(identifiedPath.acoustidFallbackAvailable, true, 'la disponibilité du repli est renvoyée sans exposer la clé');
    assert.strictEqual(identifyInputs[0], fs.realpathSync(trackPath));
    assert.strictEqual(identifyKeys[0], 'client-test-key', 'la clé d’application est transmise au service depuis un en-tête, pas une URL');
    assert.strictEqual(identifyUserKeys[0], 'user-test-key', 'la clé personnelle est transmise séparément et reste facultative');

    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '../outside.mp3' }),
    });
    assert.strictEqual(response.status, 400, 'un chemin sortant est refusé');

    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'absent.mp3' }),
    });
    assert.strictEqual(response.status, 404, 'un fichier absent est refusé');

    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'audio/mpeg' }, body: audio,
    });
    assert.strictEqual(response.status, 200, 'un MP3 fourni par le navigateur est identifiable');
    const uploadedTempPath = identifyInputs[1];
    assert(!fs.existsSync(uploadedTempPath), 'le fichier temporaire audio est supprimé après reconnaissance');

    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(2048, 1),
    });
    assert.strictEqual(response.status, 413, 'un upload au-dessus de la limite est refusé');

    response = await fetch(base + '/api/identify/recording', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordingId }),
    });
    assert.strictEqual(response.status, 200);
    const recordingResult = await response.json();
    assert.strictEqual(recordingResult.tags.title, 'Titre final');
    assert.strictEqual(Buffer.from(recordingResult.artwork.data, 'base64').toString('hex'), coverBytes.toString('hex'));

    response = await fetch(base + '/api/identify/recording', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recordingId: 'bad' }),
    });
    assert.strictEqual(response.status, 400, 'un identifiant Shazam invalide est refusé');

    response = await fetch(base + '/api/identify/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'piste 1.mp3', tags: { title: 'Titre final', artist: 'Artiste' }, recordingId, fileName: 'Artiste-Titre final.mp3' }),
    });
    assert.strictEqual(response.status, 200);
    const savedResult = await response.json();
    assert.deepStrictEqual(savedResult.written, ['title', 'artist', 'artwork']);
    assert.strictEqual(savedResult.path, 'Artiste-Titre final.mp3');
    assert.strictEqual(fs.existsSync(trackPath), false, 'l’ancien fichier est supprimé après renommage');
    const savedPath = path.join(musicRoot, 'Artiste-Titre final.mp3');
    const saved = fs.readFileSync(savedPath);
    assert.strictEqual(readId3TextTags(saved).title, 'Titre final');
    assert(parseId3v2(saved).frames.some((frame) => frame.id === 'APIC'), 'la pochette APIC est ajoutée');
    assert.deepStrictEqual(saved.subarray(parseId3v2(saved).tagEnd), audio);

    const collisionPath = path.join(musicRoot, 'Collision.mp3');
    fs.writeFileSync(collisionPath, Buffer.from('keep existing file'));
    response = await fetch(base + '/api/identify/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'Artiste-Titre final.mp3', tags: { title: 'Titre final' }, fileName: 'Collision.mp3' }),
    });
    assert.strictEqual(response.status, 409, 'un nom de destination existant est refusé');
    assert.strictEqual(fs.readFileSync(collisionPath, 'utf8'), 'keep existing file', 'le fichier cible ne peut pas être écrasé');
    assert(fs.existsSync(savedPath), 'le MP3 source reste présent en cas de collision');

    response = await fetch(base + '/api/identify/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'Artiste-Titre final.mp3', tags: { title: 'Autre titre' }, fileName: 'Artiste-Titre final.mp3' }),
    });
    assert.strictEqual(response.status, 409, 'un tag déjà rempli ne s’écrase pas');
    assert.strictEqual(readId3TextTags(fs.readFileSync(savedPath)).title, 'Titre final');

    const tagHeader = Buffer.from(JSON.stringify({ title: 'Depuis navigateur', album: 'Album', artist: 'Artiste' })).toString('base64url');
    response = await fetch(base + '/api/identify/tagged-file', {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/mpeg', 'X-ID3-Tags': tagHeader,
        'X-Recognition-Recording': recordingId, 'X-Output-Filename': 'Artiste-Depuis navigateur.mp3',
      },
      body: audio,
    });
    assert.strictEqual(response.status, 200);
    assert.match(response.headers.get('content-disposition'), /Artiste-Depuis%20navigateur\.mp3/);
    const taggedFile = Buffer.from(await response.arrayBuffer());
    assert.deepStrictEqual(readId3TextTags(taggedFile).title, 'Depuis navigateur');
    assert(parseId3v2(taggedFile).frames.some((frame) => frame.id === 'APIC'));
    assert.deepStrictEqual(taggedFile.subarray(parseId3v2(taggedFile).tagEnd), audio, 'le MP3 navigateur reste sans réencodage');

    // --- Autres formats audio : identification oui, tags non ------------
    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0); wavHeader.writeUInt32LE(36, 4); wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12); wavHeader.writeUInt32LE(16, 16); wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(2, 22); wavHeader.writeUInt32LE(44100, 24); wavHeader.writeUInt32LE(176400, 28);
    wavHeader.writeUInt16LE(4, 32); wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36); wavHeader.writeUInt32LE(0, 40);
    const wavPath = path.join(musicRoot, 'mix faso pap.wav');
    fs.writeFileSync(wavPath, wavHeader);
    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'mix faso pap.wav' }),
    });
    assert.strictEqual(response.status, 200, 'un WAV du dossier musique est identifiable');
    assert.strictEqual(identifyInputs[identifyInputs.length - 1], fs.realpathSync(wavPath));

    const beforeUpload = identifyInputs.length;
    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wavHeader,
    });
    assert.strictEqual(response.status, 200, 'un WAV envoyé par le navigateur est identifiable');
    assert(/\.wav$/.test(identifyInputs[identifyInputs.length - 1]),
      'le fichier temporaire garde son extension réelle (' + path.basename(identifyInputs[identifyInputs.length - 1]) + ')');
    assert.strictEqual(identifyInputs.length, beforeUpload + 1);

    const flac = Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.alloc(40)]);
    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'audio/flac' }, body: flac,
    });
    assert.strictEqual(response.status, 200, 'un FLAC envoyé par le navigateur est identifiable');
    assert(/\.flac$/.test(identifyInputs[identifyInputs.length - 1]), 'extension FLAC déduite des octets');

    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'audio/mpeg' }, body: Buffer.from('RIEN DU TOUT ICI', 'latin1'),
    });
    assert.strictEqual(response.status, 400, 'un contenu qui n’est pas de l’audio est refusé');
    assert.strictEqual((await response.json()).code, 'unsupported-audio');

    response = await fetch(base + '/api/identify/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'mix faso pap.wav', tags: { title: 'Titre' }, fileName: 'Titre.mp3' }),
    });
    assert.strictEqual(response.status, 400, 'l’écriture des tags reste réservée aux MP3');
    assert.strictEqual((await response.json()).code, 'unsupported-audio');

    // Un fichier local plus gros que la limite d'envoi reste identifiable :
    // seule la lecture mémoire est bornée, pas la taille du fichier.
    const bigPath = path.join(musicRoot, 'long.mp3');
    fs.writeFileSync(bigPath, Buffer.concat([audio, Buffer.alloc(4096)]));
    response = await fetch(base + '/api/identify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'long.mp3' }),
    });
    assert.strictEqual(response.status, 200, 'un fichier local plus gros que maxUploadBytes est identifiable');

    console.log('Identify routes: confinement, normalisation fournisseur et écriture MP3 vérifiés.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
