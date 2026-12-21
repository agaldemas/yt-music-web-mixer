/* English summary: Provide ffmpeg, ID3, MIME, and audio-segment utilities for local media. */
/* server/media.js — Outils audio locaux : ffmpeg, ID3v2, extensions, découpe
 *
 * Tout ce qui touche au fichier MP3 sur disque, sans connaître YouTube ni
 * le cache de métadonnées. Module feuille : ne dépend que de `config.js`.
 *
 * Contenu :
 *   - extensions et Content-Type (`extOf`, `mimeForExt`, `fmtBytes`)
 *   - exécution ffmpeg (`runFfmpeg`, `cutAudioSegment`, `embedThumbnail`)
 *   - lecture/écriture du tag ID3v2 (`parseId3v2`, `hasMetaStamp`,
 *     `setCommentJson`) et du commentaire de provenance (`buildLoopStamp`)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { CACHE_DIR, FFMPEG_TIMEOUT_MS } = require('./config');

// Taille lisible (octets → Ko/Mo).
function fmtBytes(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' Mo';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' Ko';
  return n + ' o';
}

// Table MIME unique du serveur : extensions audio → Content-Type.
// `.opus` désigne un fichier Ogg Opus (convention la plus courante) ; le
// conteneur WebM est couvert par `webm`.
const AUDIO_MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  mp4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
};

// Content-Type d'un fichier du cache (défaut MP3 : c'est ce qu'on y produit).
function mimeForExt(ext) {
  return AUDIO_MIME[String(ext || '').toLowerCase()] || 'audio/mpeg';
}

// Content-Type d'un fichier servi depuis la bibliothèque : pas de défaut
// audio, un type inconnu reste neutre.
function mimeForFile(file) {
  return AUDIO_MIME[extOf(file).toLowerCase()] || 'application/octet-stream';
}

function extOf(file) {
  const b = path.basename(file || '');
  const i = b.lastIndexOf('.');
  return i >= 0 ? b.slice(i + 1) : 'mp3';
}

// Exécute ffmpeg avec une liste d'arguments.
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { maxBuffer: 8 * 1024 * 1024, timeout: FFMPEG_TIMEOUT_MS }, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

// Embarque la miniature YouTube dans le MP3 en tant que pochette (APIC/ID3).
// Télécharge hqdefault depuis i.ytimg.com puis ffmpeg pour l'insérer.
// Non bloquant : toute erreur est loggée, l'audio reste servi sans pochette.
function embedThumbnail(mp3Path, videoId) {
  return new Promise((resolve) => {
    const thumbUrl = 'https://i.ytimg.com/vi/' + encodeURIComponent(videoId) + '/hqdefault.jpg';
    const opId = crypto.randomBytes(6).toString('hex');
    const thumbPath = path.join(CACHE_DIR, videoId + '.' + opId + '.jpg');
    const tmpPath = path.join(CACHE_DIR, videoId + '.' + opId + '.cover.mp3');
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 5000);
    fetch(thumbUrl, { signal: ctrl.signal })
      .then((r) => { clearTimeout(to); if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then((buf) => {
        clearTimeout(to);
        fs.writeFileSync(thumbPath, Buffer.from(buf));
        return runFfmpeg([
          '-y',
          '-i', mp3Path,
          '-i', thumbPath,
          '-map', '0:a',
          '-map_metadata', '0',
          '-map', '1:v',
          '-c:a', 'copy',
          '-c:v', 'mjpeg',
          '-id3v2_version', '3',
          '-metadata:s:v', 'title=Album cover',
          '-metadata:s:v', 'comment=Cover (front)',
          tmpPath,
        ]);
      })
      .then(() => { fs.renameSync(tmpPath, mp3Path); })
      .catch((err) => {
        console.warn('[server] Pochette non embarquée (' + videoId + ') :', err.message || err);
        try { fs.unlinkSync(tmpPath); } catch (_) {}
      })
      .finally(() => {
        clearTimeout(to);
        try { fs.unlinkSync(thumbPath); } catch (_) {}
        resolve();
      });
  });
}

// Découpe un MP3 en cache sur l'intervalle [start, end] avec ffmpeg, sans
// ré-encoder (`-c copy`) et sans jamais toucher le fichier source. Le caller
// est responsable de supprimer `outputPath`.
function cutAudioSegment(inputPath, outputPath, start, end) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(start),
      '-i', inputPath,
      '-t', String(end - start),
      '-c', 'copy',
      // Le tag YTWM: est posé juste après : ffmpeg ne doit pas écrire de muxing app.
      '-map_metadata', '-1',
      '-write_xing', '0',
      outputPath,
    ];
    execFile('ffmpeg', args, function (err, stdout, stderr) {
      if (err) {
        const detail = String(stderr || err.message || '').trim().split('\n').pop();
        reject(new Error(detail || 'ffmpeg a échoué.'));
        return;
      }
      resolve();
    });
  });
}

// Parse le tag ID3v2 d'un buffer (début du fichier). Renvoie
// { version, tagEnd, frames:[{ id, offset, bodySize, body }] } où `offset`
// pointe sur l'en-tête complet de la frame (10 octets) ; ou null si pas
// d'ID3v2. Ne modifie pas le buffer. Tailles gérées : plain 32-bit (v2.3)
// et synchsafe (v2.4, détecté par bit haut).
function parseId3v2(b) {
  if (!b || b.length < 12 || b.toString('latin1', 0, 3) !== 'ID3') return null;
  const version = b[3];
  const flags = b[5];
  let sz = (b[6] & 0x7f) * 0x200000 + (b[7] & 0x7f) * 0x4000 + (b[8] & 0x7f) * 0x80 + (b[9] & 0x7f);
  const declaredTagEnd = 10 + sz;
  const tagEnd = Math.min(declaredTagEnd, b.length);
  const frames = [];
  let off = 10;
  while (off + 10 <= tagEnd) {
    const id = b.toString('latin1', off, off + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    let fs2 = b.readUInt32BE(off + 4);
    if (version >= 4) {
      fs2 = (b[off + 4] & 0x7f) * 0x200000 + (b[off + 5] & 0x7f) * 0x4000
        + (b[off + 6] & 0x7f) * 0x80 + (b[off + 7] & 0x7f);
    }
    const available = Math.max(0, tagEnd - off - 10);
    const bodySize = Math.min(fs2, available);
    frames.push({ id: id, offset: off, bodySize: bodySize, truncated: fs2 > available, body: b.slice(off + 10, off + 10 + bodySize) });
    off += 10 + bodySize;
  }
  return { version: version, flags: flags, tagEnd: tagEnd, declaredTagEnd: declaredTagEnd, frames: frames };
}

const TEXT_TAG_FRAMES = Object.freeze({
  title: 'TIT2', artist: 'TPE1', album: 'TALB', date: 'TDRC', genre: 'TCON', track: 'TRCK',
});

function synchsafeSize(size) {
  if (!Number.isSafeInteger(size) || size < 0 || size > 0x0fffffff) throw new Error('Tag ID3 trop volumineux.');
  return Buffer.from([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
}

function textFrame(id, value, version) {
  let body;
  if (version >= 4) {
    body = Buffer.concat([Buffer.from([3]), Buffer.from(value, 'utf8')]);
  } else {
    const utf16 = Buffer.from(value, 'utf16le');
    body = Buffer.concat([Buffer.from([1, 0xff, 0xfe]), utf16]);
  }
  const header = Buffer.alloc(10);
  header.write(id, 0, 'ascii');
  if (version >= 4) synchsafeSize(body.length).copy(header, 4);
  else header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

function frameWithBody(id, body, version) {
  const header = Buffer.alloc(10);
  header.write(id, 0, 'ascii');
  if (version >= 4) synchsafeSize(body.length).copy(header, 4);
  else header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

// Plafond unique de la pochette ID3. Volontairement large : une jaquette
// réelle fait quelques centaines de Ko, et les routes d'identification
// importent cette constante pour ne pas en définir une autre.
const MAX_ARTWORK_BYTES = 16 * 1024 * 1024;

function validateArtwork(artwork) {
  if (artwork == null) return null;
  const mimeType = String(artwork.mimeType || '').toLowerCase();
  const data = Buffer.isBuffer(artwork.data) ? artwork.data : Buffer.from(artwork.data || []);
  const validSignature = mimeType === 'image/jpeg' ? data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
    : mimeType === 'image/png' ? data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mimeType === 'image/webp' ? data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP'
        : false;
  if (!validSignature || data.length > MAX_ARTWORK_BYTES) throw new Error('Image de pochette invalide.');
  return { mimeType, data };
}

function addId3Artwork(input, rawArtwork, replace) {
  const artwork = validateArtwork(rawArtwork);
  if (!artwork) return input;
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const parsed = parseId3v2(b);
  if (b.toString('latin1', 0, 3) === 'ID3' && !parsed) throw new Error('Tag ID3 existant invalide.');
  let version = 4;
  let flags = 0;
  let audioStart = 0;
  let frames = [];
  if (parsed) {
    if (parsed.declaredTagEnd > b.length || parsed.frames.some((frame) => frame.truncated)) throw new Error('Tag ID3 existant tronqué.');
    if (parsed.version === 2) throw new Error('Écriture des tags ID3v2.2 non prise en charge.');
    if (parsed.version !== 3 && parsed.version !== 4) throw new Error('Version ID3 non prise en charge.');
    if (parsed.flags & 0xd0) throw new Error('Structure ID3 non prise en charge pour une écriture sûre.');
    const hasApic = parsed.frames.some((frame) => frame.id === 'APIC');
    if (hasApic && !replace) return b;
    version = parsed.version;
    flags = parsed.flags & 0x20;
    audioStart = parsed.tagEnd;
    frames = parsed.frames
      .filter((frame) => !(replace && frame.id === 'APIC'))
      .map((frame) => b.subarray(frame.offset, frame.offset + 10 + frame.bodySize));
  }
  const body = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(artwork.mimeType + '\0', 'latin1'),
    Buffer.from([3]),
    Buffer.from('Cover\0', 'latin1'),
    artwork.data,
  ]);
  frames.push(frameWithBody('APIC', body, version));
  const tagBody = Buffer.concat(frames);
  const header = Buffer.alloc(10);
  header.write('ID3', 0, 'ascii');
  header[3] = version;
  header[5] = flags;
  synchsafeSize(tagBody.length).copy(header, 6);
  return Buffer.concat([header, tagBody, b.subarray(audioStart)]);
}

// Rebuild only the requested ID3 text frames. All unrelated frames and the
// MPEG stream remain byte-identical; ID3v2.2 and transformed tag headers are
// rejected rather than risking corruption.
function rewriteId3Tags(input, tags) {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new Error('Métadonnées ID3 invalides.');
  const entries = Object.entries(tags);
  if (!entries.length) throw new Error('Aucune métadonnée ID3 à écrire.');
  const values = new Map();
  let totalBytes = 0;
  for (const [key, raw] of entries) {
    if (!TEXT_TAG_FRAMES[key]) throw new Error('Champ ID3 non autorisé.');
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('Métadonnée ID3 vide ou invalide.');
    const value = raw.trim();
    const size = Buffer.byteLength(value, 'utf8');
    if (size > 4096) throw new Error('Métadonnée ID3 trop longue.');
    totalBytes += size;
    values.set(key, value);
  }
  if (totalBytes > 65536) throw new Error('Métadonnées ID3 trop volumineuses.');

  const parsed = parseId3v2(b);
  let version = 4;
  let flags = 0;
  let audioStart = 0;
  let frames = [];
  if (b.toString('latin1', 0, 3) === 'ID3' && !parsed) throw new Error('Tag ID3 existant invalide.');
  if (parsed) {
    if (parsed.declaredTagEnd > b.length || parsed.frames.some((frame) => frame.truncated)) throw new Error('Tag ID3 existant tronqué.');
    if (parsed.version === 2) throw new Error('Écriture des tags ID3v2.2 non prise en charge.');
    if (parsed.version !== 3 && parsed.version !== 4) throw new Error('Version ID3 non prise en charge.');
    if (parsed.flags & 0xd0) throw new Error('Structure ID3 non prise en charge pour une écriture sûre.');
    version = parsed.version;
    flags = parsed.flags & 0x20;
    audioStart = parsed.tagEnd;
  }

  const replacements = new Map();
  for (const [key, value] of values) {
    if (key === 'date' && version === 3) {
      const year = /^([0-9]{4})/.exec(value);
      if (!year) throw new Error('Une année ID3v2.3 à quatre chiffres est requise.');
      replacements.set('TYER', year[1]);
    } else {
      replacements.set(TEXT_TAG_FRAMES[key], value);
    }
  }
  const replacedIds = new Set(replacements.keys());
  if (values.has('date')) { replacedIds.add('TDRC'); replacedIds.add('TYER'); }
  if (parsed) {
    frames = parsed.frames
      .filter((frame) => !replacedIds.has(frame.id))
      .map((frame) => b.subarray(frame.offset, frame.offset + 10 + frame.bodySize));
  }
  for (const [id, value] of replacements) frames.push(textFrame(id, value, version));

  const bodyLength = frames.reduce((sum, frame) => sum + frame.length, 0);
  const header = Buffer.alloc(10);
  header.write('ID3', 0, 'ascii');
  header[3] = version;
  header[5] = flags;
  synchsafeSize(bodyLength).copy(header, 6);
  return Buffer.concat([header, ...frames, b.subarray(audioStart)]);
}

function swap16(buffer) {
  const out = Buffer.from(buffer.subarray(0, buffer.length - (buffer.length % 2)));
  for (let i = 0; i < out.length; i += 2) {
    const value = out[i]; out[i] = out[i + 1]; out[i + 1] = value;
  }
  return out;
}

function decodeId3Text(body) {
  if (!body || !body.length) return '';
  const encoding = body[0];
  let payload = body.subarray(1);
  if (encoding === 0) return payload.toString('latin1').replace(/\0+$/g, '').trim();
  if (encoding === 3) return payload.toString('utf8').replace(/\0+$/g, '').trim();
  if (encoding === 1) {
    if (payload[0] === 0xff && payload[1] === 0xfe) payload = payload.subarray(2);
    else if (payload[0] === 0xfe && payload[1] === 0xff) payload = swap16(payload.subarray(2));
    return payload.subarray(0, payload.length - (payload.length % 2)).toString('utf16le').replace(/\0+$/g, '').trim();
  }
  if (encoding === 2) return swap16(payload).toString('utf16le').replace(/\0+$/g, '').trim();
  return '';
}

function decodeId3SubText(body, start) {
  const encoding = body[0];
  const wide = encoding === 1 || encoding === 2;
  const step = wide ? 2 : 1;
  let end = start;
  while (end + step <= body.length && (wide
    ? (body[end] !== 0 || body[end + 1] !== 0)
    : body[end] !== 0)) end += step;
  const description = decodeId3Text(Buffer.concat([Buffer.from([encoding]), body.subarray(start, end)]));
  return { description, next: Math.min(body.length, end + step) };
}

function readId3Comments(input) {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const parsed = parseId3v2(b);
  const rows = [];
  if (!parsed) return rows;
  for (const frame of parsed.frames) {
    if (frame.id !== 'COMM' && frame.id !== 'TXXX') continue;
    const body = frame.body;
    const start = frame.id === 'COMM' ? 4 : 1;
    if (body.length <= start) continue;
    const split = decodeId3SubText(body, start);
    const text = decodeId3Text(Buffer.concat([Buffer.from([body[0]]), body.subarray(split.next)]));
    if (!text) continue;
    const row = { frame: frame.id, description: split.description, text };
    if (frame.id === 'COMM' && split.description === 'YTWM' && text.startsWith('YTWM:')) {
      try { row.ytwm = JSON.parse(text.slice(5)); } catch (_) { /* legacy comment */ }
    }
    rows.push(row);
  }
  return rows;
}

const ID3V1_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop', 'Jazz', 'Metal',
  'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock', 'Techno', 'Industrial',
  'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk',
  'Fusion', 'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'Alternative Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic',
  'Darkwave', 'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta',
  'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle', 'Native American', 'Cabaret', 'New Wave', 'Psychedelic', 'Rave', 'Showtunes',
  'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock',
];

function readId3v1TextTags(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (b.length < 128 || b.toString('latin1', b.length - 128, b.length - 125) !== 'TAG') return {};
  const start = b.length - 128;
  const read = (offset, length) => b.subarray(start + offset, start + offset + length).toString('latin1').replace(/\0/g, '').trim();
  const tags = {};
  const fields = { title: [3, 30], artist: [33, 30], album: [63, 30], date: [93, 4] };
  for (const [key, range] of Object.entries(fields)) {
    const value = read(range[0], range[1]);
    if (value) tags[key] = value;
  }
  if (b[start + 125] === 0 && b[start + 126] !== 0) tags.track = String(b[start + 126]);
  const genre = b[start + 127];
  if (genre !== 255) tags.genre = ID3V1_GENRES[genre] || ('ID3v1 genre ' + genre);
  return tags;
}

function readId3TextTags(input) {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const parsed = parseId3v2(b);
  const keysByFrame = Object.fromEntries(Object.entries(TEXT_TAG_FRAMES).map(([key, id]) => [id, key]));
  keysByFrame.TYER = 'date';
  const tags = {};
  if (parsed) {
    for (const frame of parsed.frames) {
      const key = keysByFrame[frame.id];
      if (key && tags[key] === undefined) tags[key] = decodeId3Text(frame.body);
    }
  }
  const legacyTags = readId3v1TextTags(b);
  for (const [key, value] of Object.entries(legacyTags)) {
    if (tags[key] === undefined) tags[key] = value;
  }
  return tags;
}

function rewriteMissingId3Tags(input, tags, artwork, options) {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new Error('Métadonnées ID3 invalides.');
  const original = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const cover = validateArtwork(artwork);
  const existing = readId3TextTags(original);
  const originalTag = parseId3v2(original);
  const hasArtwork = !!(originalTag && originalTag.frames.some((frame) => frame.id === 'APIC'));
  // Tout champ fourni remplace la valeur existante : l'utilisateur édite le
  // résultat de l'identification avant d'enregistrer.
  const changed = {};
  for (const [key, raw] of Object.entries(tags)) {
    if (!TEXT_TAG_FRAMES[key]) throw new Error('Champ ID3 non autorisé.');
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('Métadonnée ID3 vide ou invalide.');
    if (raw.trim() !== existing[key]) changed[key] = raw.trim();
  }
  let buffer = Object.keys(changed).length ? rewriteId3Tags(original, changed) : original;
  const written = Object.keys(changed);
  const replaceArtwork = !!(cover && hasArtwork && options && options.replaceArtwork);
  if (cover && (!hasArtwork || replaceArtwork)) {
    buffer = addId3Artwork(buffer, cover, replaceArtwork);
    written.push('artwork');
  }
  return { buffer, written };
}

function writeAtomicMp3(mp3Path, updated) {
  const stat = fs.statSync(mp3Path);
  const tempPath = path.join(path.dirname(mp3Path), '.' + path.basename(mp3Path) + '.' + crypto.randomBytes(8).toString('hex') + '.tmp');
  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', stat.mode & 0o777);
    fs.writeFileSync(fd, updated);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, mp3Path);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw err;
  }
}

function writeId3Tags(mp3Path, tags) {
  const updated = rewriteId3Tags(fs.readFileSync(mp3Path), tags);
  writeAtomicMp3(mp3Path, updated);
}

function writeMissingId3Tags(mp3Path, tags) {
  const result = rewriteMissingId3Tags(fs.readFileSync(mp3Path), tags);
  if (!result.written.length) return [];
  writeAtomicMp3(mp3Path, result.buffer);
  return result.written;
}



// Vrai si le MP3 contient déjà notre commentaire (marqueur YTWM:).
function hasMetaStamp(mp3Path) {
  try {
    const parsed = parseId3v2(fs.readFileSync(mp3Path));
    if (!parsed) return false;
    return parsed.frames.some(function (f) {
      return (f.id === 'COMM' || f.id === 'TXXX') && f.body.includes('YTWM:');
    });
  } catch (_) { return false; }
}

// Réécrit le tag ID3v2 du MP3 : supprime les anciens commentaires COMM (et
// les TXXX portant notre marqueur YTWM:), ajoute UNE frame COMM avec le
// texte fourni (encodage UTF-8, langue 'eng', description courte 'YTWM').
// Toutes les AUTRES frames — y compris APIC (pochette) — sont conservées
// octet pour octet, et l'audio n'est jamais ré-encodé. Idempotent par
// construction (le marqueur YTWM: est retiré avant d'être re-ajouté).
function setCommentJson(mp3Path, stampedText) {
  return new Promise((resolve, reject) => {
    try {
      const b = fs.readFileSync(mp3Path);
      let frames = [];
      let audioStart = 0;
      let version = 3;
      const parsed = parseId3v2(b);
      if (parsed) {
        version = parsed.version;
        audioStart = parsed.tagEnd;
        frames = parsed.frames
          .filter(function (f) {
            return !((f.id === 'COMM' || f.id === 'TXXX') && f.body.includes('YTWM:'));
          })
          .map(function (f) { return b.slice(f.offset, f.offset + 10 + f.bodySize); });
      }
      // Nouvelle frame COMM : [encoding=UTF-8(3)][lang 'eng'][desc 'YTWM' terminée 00][texte]
      const text = Buffer.from(String(stampedText || ''), 'utf8');
      const desc = Buffer.from('YTWM', 'latin1');
      const body = Buffer.alloc(1 + 3 + desc.length + 1 + text.length);
      body[0] = 3;
      body.write('eng', 1, 'latin1');
      desc.copy(body, 4);
      body[4 + desc.length] = 0;
      text.copy(body, 5 + desc.length);
      const sizeBytes = Buffer.alloc(4);
      if (version >= 4) {
        sizeBytes[0] = (body.length >> 21) & 0x7f;
        sizeBytes[1] = (body.length >> 14) & 0x7f;
        sizeBytes[2] = (body.length >> 7) & 0x7f;
        sizeBytes[3] = body.length & 0x7f;
      } else {
        sizeBytes.writeUInt32BE(body.length);
      }
      const comm = Buffer.concat([Buffer.from('COMM', 'latin1'), sizeBytes, Buffer.from([0, 0]), body]);
      frames.push(comm);
      // Header ID3v2 (même version que l'entrée, taille synchsafe).
      let bodyLen = 0;
      for (let i = 0; i < frames.length; i++) bodyLen += frames[i].length;
      const header = Buffer.alloc(10);
      header.write('ID3', 0, 'latin1');
      header[3] = version; header[4] = 0; header[5] = 0;
      header[6] = (bodyLen >> 21) & 0x7f;
      header[7] = (bodyLen >> 14) & 0x7f;
      header[8] = (bodyLen >> 7) & 0x7f;
      header[9] = bodyLen & 0x7f;
      const out = Buffer.concat([header].concat(frames, [b.slice(audioStart)]));
      const tmp = mp3Path + '.' + crypto.randomBytes(6).toString('hex') + '.meta.mp3';
      fs.writeFileSync(tmp, out);
      fs.renameSync(tmp, mp3Path);
      resolve();
    } catch (err) { reject(err); }
  });
}

// Sérialise le commentaire YTWM: d'un extrait en respectant la limite stricte de
// 512 caractères (préfixe compris). Les champs obligatoires sont toujours
// conservés ; titre et artiste sont raccourcis ou omis, jamais le JSON tronqué.
function buildLoopStamp(info) {
  const LIMIT = 512;
  const prefix = 'YTWM:';
  const base = {
    id: info.id,
    in: Number(info.in) || 0,
    out: Number(info.out) || 0,
    duration: Number(info.duration) || 0,
    bpm: Number.isFinite(info.bpm) ? info.bpm : null,
  };
  const len = (o) => Buffer.byteLength(prefix + JSON.stringify(o), 'utf8');
  if (len(base) > LIMIT) return null; // bornes anormales : on n'écrit rien

  const out = Object.assign({}, base);
  if (info.title) {
    out.title = String(info.title);
    if (len(out) > LIMIT) out.title = String(info.title).slice(0, 120);
    if (len(out) > LIMIT) delete out.title;
  }
  if (info.uploader) {
    out.uploader = String(info.uploader);
    if (len(out) > LIMIT) out.uploader = String(info.uploader).slice(0, 80);
    if (len(out) > LIMIT) delete out.uploader;
  }
  return len(out) <= LIMIT ? prefix + JSON.stringify(out) : null;
}

module.exports = {
  fmtBytes, mimeForExt, mimeForFile, AUDIO_MIME, extOf,
  runFfmpeg, embedThumbnail, cutAudioSegment,
  parseId3v2, readId3TextTags, readId3Comments, hasMetaStamp, setCommentJson,
  rewriteId3Tags, rewriteMissingId3Tags, writeAtomicMp3, writeId3Tags, writeMissingId3Tags, buildLoopStamp,
  MAX_ARTWORK_BYTES,
};
