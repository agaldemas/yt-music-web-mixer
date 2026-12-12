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

// Content-Type selon l'extension réelle du fichier servi.
function mimeForExt(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === 'mp3') return 'audio/mpeg';
  if (e === 'm4a' || e === 'mp4' || e === 'mp4a') return 'audio/mp4';
  if (e === 'opus' || e === 'webm') return 'audio/webm';
  if (e === 'aac') return 'audio/aac';
  return 'audio/mpeg';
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
  let sz = (b[6] & 0x7f) * 0x200000 + (b[7] & 0x7f) * 0x4000 + (b[8] & 0x7f) * 0x80 + (b[9] & 0x7f);
  const tagEnd = Math.min(10 + sz, b.length);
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
    const bodySize = Math.min(fs2, Math.max(0, tagEnd - off - 10));
    frames.push({ id: id, offset: off, bodySize: bodySize, body: b.slice(off + 10, off + 10 + bodySize) });
    off += 10 + bodySize;
  }
  return { version: version, tagEnd: tagEnd, frames: frames };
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
  fmtBytes, mimeForExt, extOf,
  runFfmpeg, embedThumbnail, cutAudioSegment,
  parseId3v2, hasMetaStamp, setCommentJson, buildLoopStamp,
};
