// English summary: Verify the technical header parser for local audio files (MP3, FLAC, WAV, Ogg, MP4).
// tests/test_audio_info.js — Fiche technique (js/audio-info.js).
//
// Chaque conteneur est reconstruit octet par octet à partir de sa
// spécification (en-tête MPEG, STREAMINFO FLAC, chunk RIFF, page Ogg, atomes
// MP4) : ce qui est vérifié ici, c'est le décodage des champs réellement
// affichés dans le popup d'identification, pas un fichier de référence.

'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}

function makeWindow(extras) {
  const context = {
    window: {}, console, TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, Blob, Map,
    Promise, Error, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/id3.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/audio-info.js'), 'utf8'), context);
  if (extras) Object.assign(context.window, extras);
  return context.window;
}
const asBytes = (buffer) => new Uint8Array(buffer);

// ===== ID3 =====
function id3Frame(id, body, version) {
  const out = Buffer.alloc(10 + body.length);
  out.write(id, 0, 'ascii');
  if (version === 4) {
    out[4] = (body.length >> 21) & 0x7f; out[5] = (body.length >> 14) & 0x7f;
    out[6] = (body.length >> 7) & 0x7f; out[7] = body.length & 0x7f;
  } else out.writeUInt32BE(body.length, 4);
  body.copy(out, 10);
  return out;
}
function id3Tag(frames, version) {
  const body = Buffer.concat(frames);
  const out = Buffer.alloc(10 + body.length);
  out.write('ID3');
  out[3] = version;
  out[6] = (body.length >> 21) & 0x7f; out[7] = (body.length >> 14) & 0x7f;
  out[8] = (body.length >> 7) & 0x7f; out[9] = body.length & 0x7f;
  body.copy(out, 10);
  return out;
}
const png = Buffer.from([1, 2, 3, 4]);
const apic = Buffer.concat([
  Buffer.from([3]), Buffer.from('image/png\0'), Buffer.from([3]), Buffer.from('cover\0'), png,
]);
const TAGS = id3Tag([
  id3Frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Titre')]), 3),
  id3Frame('TPE1', Buffer.concat([Buffer.from([3]), Buffer.from('Artiste')]), 3),
  id3Frame('APIC', apic, 3),
], 3);
const TRACK_METADATA_TAGS = id3Tag([
  id3Frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Titre')]), 3),
  id3Frame('TPE1', Buffer.concat([Buffer.from([3]), Buffer.from('Artiste')]), 3),
  id3Frame('APIC', apic, 3),
  id3Frame('COMM', Buffer.concat([Buffer.from([3]), Buffer.from('engdescription\0'), Buffer.from('Description complète')]), 3),
  id3Frame('COMM', Buffer.concat([Buffer.from([3]), Buffer.from('engYTWM\0YTWM:'), Buffer.from(JSON.stringify({ version: 2, id: 'abcdefghijk', views: 42, uploadDate: '2024-02-01' }))]), 3),
  id3Frame('TXXX', Buffer.concat([Buffer.from([3]), Buffer.from('purl\0https://youtube.com/watch?v=abcdefghijk')]), 3),
], 3);

// ===== MP3 : cadres MPEG empilés à la bonne longueur =====
function mpegFrames(header, frameLength, count, tagBuffer) {
  const out = Buffer.alloc(frameLength * count);
  for (let i = 0; i < count; i += 1) header.copy(out, i * frameLength);
  return tagBuffer ? Buffer.concat([tagBuffer, out]) : out;
}
// MPEG-1 Layer III, 128 kbps, 44,1 kHz, stéréo → 418 octets par cadre.
const HEADER_CBR = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
const FRAME_CBR = Math.floor(144 * 128000 / 44100);
// MPEG-2 Layer III, 64 kbps, 22,05 kHz, mono → 208 octets par cadre.
const HEADER_MONO = Buffer.from([0xff, 0xf3, 0x80, 0xc0]);
const FRAME_MONO = Math.floor(72 * 64000 / 22050);

// ===== FLAC =====
function flacBuffer(sampleRate, channels, bits, totalSamples) {
  const streamInfo = Buffer.alloc(34);
  streamInfo.writeUInt16BE(4096, 0);
  streamInfo.writeUInt16BE(4096, 2);
  streamInfo[10] = (sampleRate >> 12) & 0xff;
  streamInfo[11] = (sampleRate >> 4) & 0xff;
  streamInfo[12] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 7) << 1) | (((bits - 1) >> 4) & 1);
  streamInfo[13] = (((bits - 1) & 0x0f) << 4) | ((Math.floor(totalSamples / 4294967296)) & 0x0f);
  streamInfo.writeUInt32BE(totalSamples % 4294967296, 14);
  const header = Buffer.from([0x80, 0x00, 0x00, 0x22]); // dernier bloc, type 0, longueur 34
  return Buffer.concat([Buffer.from('fLaC'), header, streamInfo]);
}

// ===== WAV =====
function wavBuffer(sampleRate, channels, bits, dataSize) {
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * channels * (bits / 8), 16);
  fmt.writeUInt16LE(channels * (bits / 8), 20);
  fmt.writeUInt16LE(bits, 22);
  const data = Buffer.alloc(8);
  data.write('data', 0);
  data.writeUInt32LE(dataSize, 4);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0);
  riff.writeUInt32LE(4 + fmt.length + data.length, 4);
  riff.write('WAVE', 8);
  return Buffer.concat([riff, fmt, data]);
}

// ===== Ogg =====
function oggVorbisBuffer(channels, sampleRate, nominalBitrate) {
  const head = Buffer.concat([
    Buffer.from('OggS'), Buffer.alloc(22), Buffer.from([0x01]), Buffer.from('vorbis'),
    Buffer.alloc(4), // version
    Buffer.from([channels]),
    Buffer.alloc(4), // sampleRate
    Buffer.alloc(4), // bitrate_max
    Buffer.alloc(4), // bitrate_nominal
    Buffer.alloc(4), // bitrate_min
  ]);
  head.writeUInt32LE(sampleRate, 38);
  head.writeUInt32LE(nominalBitrate, 46);
  return head;
}
function oggOpusBuffer(channels, inputRate) {
  const head = Buffer.concat([
    Buffer.from('OggS'), Buffer.alloc(22), Buffer.from('OpusHead'),
    Buffer.from([1, channels]), Buffer.alloc(2), Buffer.alloc(4),
  ]);
  head.writeUInt32LE(inputRate, 38);
  return head;
}

// ===== MP4 =====
function mp4Buffer(timescale, duration, sampleRate, channels) {
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp'), Buffer.from('M4A '), Buffer.alloc(12)]);
  const mdhd = Buffer.alloc(32);
  mdhd.write('mdhd', 0);
  mdhd.writeUInt32BE(timescale, 16);
  mdhd.writeUInt32BE(duration, 20);
  const stsd = Buffer.alloc(48);
  stsd.write('stsd', 0);
  stsd.writeUInt32BE(1, 8);
  stsd.writeUInt32BE(36, 12);
  stsd.write('mp4a', 16);
  stsd.writeUInt16BE(channels, 36);
  stsd.writeUInt16BE(16, 38);
  stsd.writeUInt32BE(sampleRate * 65536, 44);
  return Buffer.concat([ftyp, mdhd, stsd, Buffer.alloc(16)]);
}

(async function () {
  // --- 1. MP3 CBR : débit, échantillonnage, canaux, durée ----------------
  {
    const win = makeWindow();
    const info = win.AudioInfo.parse(asBytes(mpegFrames(HEADER_CBR, FRAME_CBR, 4)), 700000, 'piste.mp3');
    ok(info.container === 'MP3', 'MP3 : conteneur');
    ok(info.codec === 'MPEG-1 Layer III', 'MP3 : codec MPEG-1 Layer III');
    ok(info.bitrate === 128, 'MP3 : débit 128 kbps');
    ok(info.mode === 'CBR', 'MP3 : mode CBR');
    ok(info.sampleRate === 44100, 'MP3 : échantillonnage 44100 Hz');
    ok(info.channels === 2, 'MP3 : stéréo');
    ok(info.duration === 43.8, 'MP3 : durée déduite du débit et de la taille (' + info.duration + ')');
    ok(info.size === 700000, 'MP3 : taille du fichier reprise');
  }

  // --- 2. MP3 taggé : tags, pochette, longueur du tag --------------------
  {
    const win = makeWindow();
    const bytes = mpegFrames(HEADER_CBR, FRAME_CBR, 3, TAGS);
    const info = win.AudioInfo.parse(asBytes(bytes), bytes.length, 'piste.mp3');
    ok(info.tags.version === 'ID3v2.3', 'MP3 : version du tag');
    ok(info.tags.size === TAGS.length, 'MP3 : longueur du tag');
    ok(info.tags.title === 'Titre' && info.tags.artist === 'Artiste', 'MP3 : titre et artiste intégrés');
    ok(info.tags.artwork === true && info.tags.artworkMime === 'image/png', 'MP3 : pochette détectée');
    ok(info.tags.artworkSize === png.length, 'MP3 : taille de la pochette');
    ok(info.sampleRate === 44100, 'MP3 : premier cadre trouvé après le tag');
  }

  // --- 3. MP3 VBR : en-tête Xing et nombre de cadres ---------------------
  {
    const win = makeWindow();
    const frames = 1000;
    const bytes = Buffer.alloc(FRAME_CBR * 2);
    HEADER_CBR.copy(bytes, 0);
    bytes.write('Xing', 36, 'ascii');
    bytes.writeUInt32BE(1, 40);
    bytes.writeUInt32BE(frames, 44);
    HEADER_CBR.copy(bytes, FRAME_CBR);
    const info = win.AudioInfo.parse(asBytes(bytes), 6000000, 'vbr.mp3');
    ok(info.mode === 'VBR', 'MP3 VBR : mode VBR');
    ok(info.duration === Math.round(frames * 1152 / 44100 * 10) / 10, 'MP3 VBR : durée depuis le nombre de cadres');
    ok(info.bitrate === Math.round(6000000 * 8 / (frames * 1152 / 44100) / 1000), 'MP3 VBR : débit moyen calculé sur le fichier');
  }

  // --- 4. MP3 MPEG-2 mono ----------------------------------------------
  {
    const win = makeWindow();
    const info = win.AudioInfo.parse(asBytes(mpegFrames(HEADER_MONO, FRAME_MONO, 3)), 500000, 'mono.mp3');
    ok(info.codec === 'MPEG-2 Layer III', 'MPEG-2 : codec Layer III');
    ok(info.bitrate === 64 && info.sampleRate === 22050, 'MPEG-2 : débit et échantillonnage');
    ok(info.channels === 1, 'MPEG-2 : mono');
  }

  // --- 5. FLAC ---------------------------------------------------------
  {
    const win = makeWindow();
    const info = win.AudioInfo.parse(asBytes(flacBuffer(44100, 2, 16, 4410000)), 44100 * 100 * 2, 'piste.flac');
    ok(info.container === 'FLAC' && info.codec === 'FLAC', 'FLAC : conteneur et codec');
    ok(info.sampleRate === 44100 && info.channels === 2, 'FLAC : échantillonnage et canaux');
    ok(info.bitDepth === 16, 'FLAC : résolution 16 bits');
    ok(info.duration === 100, 'FLAC : durée depuis STREAMINFO');
    ok(info.bitrate > 0, 'FLAC : débit moyen calculé (' + info.bitrate + ' kbps)');
  }

  // --- 6. WAV ----------------------------------------------------------
  {
    const win = makeWindow();
    const info = win.AudioInfo.parse(asBytes(wavBuffer(44100, 2, 16, 176400)), 176400 + 44, 'piste.wav');
    ok(info.container === 'WAV' && info.codec === 'PCM', 'WAV : conteneur RIFF et codec PCM');
    ok(info.sampleRate === 44100 && info.channels === 2 && info.bitDepth === 16, 'WAV : format du chunk fmt');
    ok(info.bitrate === 1411, 'WAV : débit 1411 kbps');
    ok(info.duration === 1, 'WAV : durée depuis la taille des données');
  }

  // --- 7. Ogg Vorbis et Opus -------------------------------------------
  {
    const win = makeWindow();
    const vorbis = win.AudioInfo.parse(asBytes(oggVorbisBuffer(2, 44100, 128000)), 4000000, 'piste.ogg');
    ok(vorbis.container === 'Ogg' && vorbis.codec === 'Vorbis', 'Ogg : conteneur et codec Vorbis');
    ok(vorbis.sampleRate === 44100 && vorbis.channels === 2, 'Ogg Vorbis : échantillonnage et canaux');
    ok(vorbis.bitrate === 128, 'Ogg Vorbis : débit nominal');
    const opus = win.AudioInfo.parse(asBytes(oggOpusBuffer(1, 48000)), 2000000, 'piste.opus');
    ok(opus.codec === 'Opus' && opus.channels === 1 && opus.sampleRate === 48000, 'Ogg Opus : codec, canaux, échantillonnage');
  }

  // --- 8. MP4 / M4A ----------------------------------------------------
  {
    const win = makeWindow();
    const info = win.AudioInfo.parse(asBytes(mp4Buffer(44100, 44100 * 30, 44100, 2)), 900000, 'piste.m4a');
    ok(info.container === 'MP4' && info.codec === 'AAC', 'MP4 : conteneur et codec AAC');
    ok(info.sampleRate === 44100 && info.channels === 2, 'MP4 : format de l’entrée mp4a');
    ok(info.duration === 30, 'MP4 : durée depuis mdhd');
    ok(info.bitrate === 240, 'MP4 : débit moyen calculé');
  }

  // --- 9. Conteneurs reconnus sans analyse détaillée -------------------
  {
    const win = makeWindow();
    const aiff = win.AudioInfo.parse(asBytes(Buffer.from('FORM\0\0\0\0AIFF', 'latin1')), 1000, 'piste.aiff');
    ok(aiff.container === 'AIFF' && aiff.codec === 'PCM', 'AIFF : conteneur reconnu');
    const asf = win.AudioInfo.parse(asBytes(Buffer.from([0x30, 0x26, 0xb2, 0x75, 0, 0, 0, 0])), 1000, 'piste.wma');
    ok(asf.container === 'WMA', 'WMA (ASF) : conteneur reconnu');
    const unknown = win.AudioInfo.parse(asBytes(Buffer.from('RIEN', 'latin1')), 4096, 'piste.xyz');
    ok(unknown.container === 'XYZ' && unknown.bitrate === null && unknown.sampleRate === null,
      'format inconnu : extension seule, aucune valeur inventée');
    ok(unknown.tags.version === '' && unknown.tags.artwork === false, 'format inconnu : aucun tag annoncé');
    ok(win.AudioInfo.containerOf(asBytes(Buffer.from('RIEN', 'latin1'))) === '', 'containerOf : conteneur inconnu');
  }

  // --- 10. Lecture : fichier du dossier associé ------------------------
  {
    let sliced = null;
    const file = {
      size: 123456,
      slice(start, end) { sliced = [start, end]; return { arrayBuffer: () => Promise.resolve(asBytes(mpegFrames(HEADER_CBR, FRAME_CBR, 3)).buffer) }; },
    };
    const win = makeWindow({ FolderLibrary: { resolve: () => Promise.resolve(file) } });
    const info = await win.AudioInfo.inspect({ kind: 'path', path: 'a.mp3', name: 'a.mp3' });
    ok(sliced && sliced[0] === 0 && sliced[1] === 256 * 1024, 'lecture bornée à 256 Kio');
    ok(info && info.container === 'MP3' && info.size === 123456, 'taille lue sur le File');
  }

  // --- 10 bis. Lecture : dossier SAF de l'application Android -----------
  // `FolderLibrary.resolve` rend alors une URL de streaming, pas un File. Le
  // test doit précéder `slice`, que les chaînes possèdent aussi : sinon la
  // fiche technique restait vide sur l'appareil.
  {
    const calls = [];
    const win = makeWindow({
      FolderLibrary: { resolve: () => Promise.resolve('/api/mobile-folder/file?path=Album%2Fa.mp3') },
      LocalAPI: {
        getToken: () => Promise.resolve('jeton'),
        fetch(url, options) {
          calls.push({ url: String(url), range: options.headers.Range });
          return Promise.resolve({
            ok: true,
            headers: { get: () => 'bytes 0-262143/900000' },
            arrayBuffer: () => Promise.resolve(asBytes(mpegFrames(HEADER_CBR, FRAME_CBR, 3)).buffer),
          });
        },
      },
    });
    const info = await win.AudioInfo.inspect({ kind: 'path', path: 'Album/a.mp3', name: 'Album/a.mp3' });
    ok(calls.length === 1 && calls[0].url === '/api/mobile-folder/file?path=Album%2Fa.mp3',
      'Android : la fiche technique se lit sur l’URL du serveur embarqué');
    ok(calls[0].range === 'bytes=0-262143', 'Android : une seule lecture bornée à 256 Kio');
    ok(info && info.container === 'MP3' && info.size === 900000,
      'Android : conteneur et taille réels, pas « informations indisponibles »');
  }

  // --- 11. Lecture : dossier servi par le backend ----------------------
  {
    const calls = [];
    const win = makeWindow({
      LocalAPI: {
        getToken: () => Promise.resolve('jeton'),
        fetch(url, options) {
          calls.push({ url: String(url), range: options.headers.Range });
          return Promise.resolve({
            ok: true,
            headers: { get: () => 'bytes 0-262143/900000' },
            arrayBuffer: () => Promise.resolve(asBytes(mpegFrames(HEADER_CBR, FRAME_CBR, 3)).buffer),
          });
        },
      },
      MusicLibrary: { url: (rel, token) => '/api/library/file?path=' + encodeURIComponent(rel) + '&t=' + token },
    });
    const info = await win.AudioInfo.inspect({ kind: 'path', path: 'a.mp3', name: 'a.mp3' });
    ok(calls.length === 1 && calls[0].range === 'bytes=0-262143', 'backend : une requête Range de 256 Kio');
    ok(/\/api\/library\/file\?path=a\.mp3&t=jeton$/.test(calls[0].url), 'backend : URL avec jeton');
    ok(info.size === 900000, 'backend : taille lue dans Content-Range');
  }

  // --- 12. Tag ID3 plus grand que l'en-tête : seconde lecture ----------
  {
    const calls = [];
    const bigTag = id3Tag([id3Frame('APIC', Buffer.concat([apic, Buffer.alloc(300 * 1024)]), 3)], 3);
    const full = mpegFrames(HEADER_CBR, FRAME_CBR, 2, bigTag);
    const win = makeWindow({
      LocalAPI: {
        getToken: () => Promise.resolve('jeton'),
        fetch(url, options) {
          const end = Number(String(options.headers.Range).replace('bytes=0-', ''));
          calls.push(end);
          const slice = full.subarray(0, Math.min(full.length, end + 1));
          return Promise.resolve({
            ok: true,
            headers: { get: () => 'bytes 0-' + end + '/' + full.length },
            arrayBuffer: () => Promise.resolve(asBytes(slice).buffer),
          });
        },
      },
      MusicLibrary: { url: (rel, token) => '/api/library/file?path=' + encodeURIComponent(rel) + '&t=' + token },
    });
    const info = await win.AudioInfo.inspect({ kind: 'path', path: 'gros.mp3', name: 'gros.mp3' });
    ok(calls.length === 2, 'tag plus grand que 256 Kio : seconde lecture');
    ok(calls[1] >= bigTag.length && calls[1] < bigTag.length + 8192, 'la seconde lecture couvre le tag et le premier cadre');
    ok(info.sampleRate === 44100 && info.tags.artwork === true, 'après relecture : cadre MPEG et pochette lus');
  }

  // --- 13. Fichier absent ou illisible : null, jamais d'exception ------
  {
    const win = makeWindow({});
    ok(await win.AudioInfo.inspect({ kind: 'path', path: 'absent.mp3' }) === null, 'fichier introuvable → null');
    ok(await win.AudioInfo.inspect(null) === null, 'source absente → null');
    const failing = makeWindow({ LocalAPI: { getToken: () => Promise.reject(new Error('session')) } });
    ok(await failing.AudioInfo.inspect({ kind: 'path', path: 'x.mp3' }) === null, 'session refusée → null');
  }

  // --- 14. Mise en forme partagée (`format`) ---------------------------
  {
    const win = makeWindow();
    const tr = (key) => ({ unitKb: 'Ko', unitMb: 'Mo', unitKhz: 'kHz', unitBytes: 'octets',
      infoFormat: 'Format', infoBitrate: 'Débit', infoSampleRate: 'Échantillonnage',
      infoChannels: 'Canaux', infoDuration: 'Durée', infoSize: 'Taille',
      infoTags: 'Tags', infoArtwork: 'Pochette', infoNoTags: 'aucun', infoNoArtwork: 'aucune',
      infoVideoId: 'ID vidéo', infoViews: 'Vues', infoComment: 'Commentaire', infoUserText: 'Champ utilisateur',
      channelMono: 'mono', channelStereo: 'stéréo' }[key] || key);
    const bytes = mpegFrames(HEADER_CBR, FRAME_CBR, 3, TRACK_METADATA_TAGS);
    const info = win.AudioInfo.parse(asBytes(bytes), 1000000, 'piste.mp3');
    const rendered = win.AudioInfo.format(info, tr);
    ok(rendered.brief === 'MP3 · 128 kbps · 44,1 kHz · stéréo', 'résumé : format, débit, échantillonnage, canaux');
    const labels = rendered.rows.map((row) => row[0]);
    ok(labels.includes('Format') && labels.includes('Débit') && labels.includes('Taille'), 'les champs techniques sont listés');
    ok(labels.includes('Tags') && labels.includes('Pochette'), 'la fiche complète ajoute les tags et la pochette');
    ok(labels.includes('ID vidéo') && labels.includes('Vues'), 'le stamp YTWM expose ID et compteur de vues');
    ok(rendered.rows.some((row) => row[1] === 'Description complète'), 'le commentaire ID3 reste intégralement affichable');
    ok(rendered.rows.some((row) => row[1] === 'https://youtube.com/watch?v=abcdefghijk'), 'les champs utilisateur TXXX restent affichables');
    ok(rendered.rows.some((row) => row[1] === '42'), 'les vues du stamp YTWM sont affichées');
    ok(rendered.rows.some((row) => row[1] === 'abcdefghijk'), 'l’identifiant YouTube du stamp est affiché');
    ok(rendered.rows.some((row) => row[0] === 'Taille') && /Ko|Mo|octets/.test(rendered.rows.find((row) => row[0] === 'Taille')[1]),
      'la taille est formatée avec son unité');
    const stream = win.AudioInfo.format(info, tr, { tags: false });
    const streamLabels = stream.rows.map((row) => row[0]);
    ok(!streamLabels.includes('Tags') && !streamLabels.includes('Pochette'),
      'format(..., { tags: false }) : fiche du flux sans tags') ;
    ok(stream.brief === rendered.brief, 'le résumé ne dépend pas des tags');
    ok(win.AudioInfo.format(null, tr).rows.length === 0, 'info absente → aucune ligne');
    // Module dual : le serveur importe le même parseur.
    const nodeInfo = require('../js/audio-info');
    ok(typeof nodeInfo.parse === 'function' && typeof nodeInfo.format === 'function',
      'require() expose parse et format (fiche du MP3 en cache côté serveur)');
    ok(nodeInfo.parse(asBytes(bytes), 1000000, 'piste.mp3').bitrate === 128, 'le serveur parse un MP3 avec le même code');
  }

  // --- 15. Source HTTP `url` (MP3 en cache du serveur embarqué) ----------
  {
    const bytes = mpegFrames(HEADER_CBR, FRAME_CBR, 3);
    const asked = [];
    const win = makeWindow({
      LocalAPI: {
        fetch: (url, options) => {
          asked.push({ url: String(url), range: options && options.headers && options.headers.Range });
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: (name) => (String(name).toLowerCase() === 'content-range' ? 'bytes 0-417/41700' : null) },
            arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)),
          });
        },
      },
    });
    const info = await win.AudioInfo.inspect({ kind: 'url', url: '/api/audio/abc?src=yt', name: 'abc.mp3' });
    ok(asked.length === 1 && asked[0].url === '/api/audio/abc?src=yt', 'source url : une requête sur l’URL donnée');
    ok(asked[0].range === 'bytes=0-262143', 'source url : lecture bornée par Range');
    ok(info && info.codec === 'MPEG-1 Layer III', 'source url : en-tête parsé par le même parseur');
    ok(info && info.size === 41700, 'source url : taille totale lue dans Content-Range');
    const missing = makeWindow({});
    ok(await missing.AudioInfo.inspect({ kind: 'url', url: '/api/audio/x' }) === null,
      'source url sans fetch → null');
  }

  console.log('\nAudio info : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
