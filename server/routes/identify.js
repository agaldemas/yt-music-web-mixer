/* English summary: Identify local MP3s and fill missing ID3 tags through protected API routes. */
'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { limits } = require('../config');
const { detectRoot, resolveFile, safeRelative } = require('../library');
const { rewriteMissingId3Tags, writeAtomicMp3, readId3TextTags, parseId3v2 } = require('../media');
const { createMusicRecognition } = require('../music-recognition');

const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
// Un fichier du dossier musique n'est pas uploadé : il n'y a pas de raison de
// le refuser à la taille d'un envoi. La lecture mémoire, elle, reste bornée
// (voir MAX_SAMPLE_BYTES dans server/music-recognition.js).
const MAX_LOCAL_AUDIO_BYTES = 4 * 1024 * 1024 * 1024;
const RECOGNITION_ID_RE = /^(?:shazam-[A-Za-z0-9_-]{1,80}|mb-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const DEFAULT_RECOGNITION = createMusicRecognition();

function responseError(res, error) {
  const code = error && error.code ? error.code : 'identify-failed';
  const status = code === 'invalid-local-path' || code === 'unsupported-audio' || code === 'invalid-request'
    || code === 'recognition-invalid-id' || code === 'acoustid-app-key-invalid' || code === 'invalid-filename'
    || code === 'filename-metadata-missing' ? 400
    : code === 'library-missing' || code === 'library-file-missing' ? 404
      : code === 'tags-already-present' || code === 'filename-conflict' || code === 'shazam-match-expired' ? 409
        : code === 'shazam-unavailable' || code === 'fpcalc-missing' ? 503
          : code === 'recognition-timeout' ? 504
            : code === 'acoustid-rate-limited' || code === 'shazam-rate-limited' ? 429
              : code === 'musicbrainz-rate-limited' ? 503
                : code === 'upload-too-large' ? 413 : 502;
  return res.status(status).json({ error: String(error && error.message || 'Identification impossible.'), code });
}

function parseBody(req, res, next, maxBytes) {
  const json = express.json({ limit: '8kb' });
  // Tous les formats audio locaux sont acceptés à l'envoi : l'extension du
  // fichier temporaire est déduite de son en-tête (voir sniffAudioExtension).
  const raw = express.raw({ type: ['audio/*', 'application/octet-stream'], limit: maxBytes });
  function handle(parser, done) {
    parser(req, res, (error) => {
      if (!error) return done();
      const status = error.status === 413 || error.type === 'entity.too.large' ? 413 : 400;
      const code = status === 413 ? 'upload-too-large' : 'invalid-request';
      responseError(res, Object.assign(new Error(status === 413 ? 'Fichier trop volumineux.' : 'Corps de requête invalide.'), { code }));
    });
  }
  handle(json, () => handle(raw, next));
}

// Formats audio reconnus à l'identification ; l'écriture des tags reste
// réservée aux MP3 (ID3).
const AUDIO_EXTENSIONS = ['.mp3', '.flac', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.wma', '.aif', '.aiff', '.webm'];

function isMp3Buffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  let start = 0;
  if (buffer.toString('latin1', 0, 3) === 'ID3') {
    const tag = parseId3v2(buffer);
    if (!tag) return false;
    start = tag.tagEnd;
  }
  const limit = Math.min(buffer.length - 3, start + 4096);
  for (let i = start; i < limit; i++) {
    if (buffer[i] !== 0xff || (buffer[i + 1] & 0xe0) !== 0xe0) continue;
    const version = (buffer[i + 1] >> 3) & 0x03;
    const layer = (buffer[i + 1] >> 1) & 0x03;
    const bitrate = (buffer[i + 2] >> 4) & 0x0f;
    const sampleRate = (buffer[i + 2] >> 2) & 0x03;
    if (version !== 1 && layer !== 0 && bitrate !== 0 && bitrate !== 15 && sampleRate !== 3) return true;
  }
  return false;
}

// Extension déduite des octets d'en-tête, `''` si le format n'est pas reconnu.
function sniffAudioExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return '';
  if (buffer.length >= 12) {
    const head = buffer.toString('latin1', 0, 12);
    if (head.slice(4, 8) === 'ftyp') return '.m4a';
    if (head.slice(0, 4) === 'fLaC') return '.flac';
    if (head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WAVE') return '.wav';
    if (head.slice(0, 4) === 'OggS') return '.ogg';
    if (head.slice(0, 4) === 'FORM' && /^AIF[FC]$/.test(head.slice(8, 12))) return '.aiff';
    if (buffer[0] === 0x30 && buffer[1] === 0x26 && buffer[2] === 0xb2 && buffer[3] === 0x75) return '.wma';
    if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return '.webm';
  }
  if (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) return '.aac';
  if (isMp3Buffer(buffer)) return '.mp3';
  return '';
}

function makeUpload(body, maxBytes) {
  const tooLarge = !!(body && body.length > maxBytes);
  const extension = tooLarge ? '' : sniffAudioExtension(body);
  if (!Buffer.isBuffer(body) || !body.length || tooLarge || !extension) {
    const error = new Error(tooLarge ? 'Fichier trop volumineux.' : 'Un fichier audio valide est requis.');
    error.code = tooLarge ? 'upload-too-large' : 'unsupported-audio';
    throw error;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-identify-'));
  const file = path.join(dir, 'sample' + extension);
  try {
    fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
    return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function decodeTagHeader(value) {
  const raw = String(value || '');
  if (!raw || raw.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('Métadonnées ID3 invalides.');
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) throw new Error('Métadonnées ID3 invalides.');
  let tags;
  try { tags = JSON.parse(decoded.toString('utf8')); } catch (_) { throw new Error('Métadonnées ID3 invalides.'); }
  return tags;
}

function sanitizeNamePart(value) {
  return String(value || '').normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ').replace(/[. ]+$/g, '').trim().slice(0, 120);
}

function outputFilename(requested, tags, existing) {
  const merged = Object.assign({}, existing || {}, tags || {});
  const artist = sanitizeNamePart(merged.artist);
  const title = sanitizeNamePart(merged.title);
  if (!artist || !title) {
    const error = new Error('Artiste et titre requis pour nommer le fichier.');
    error.code = 'filename-metadata-missing';
    throw error;
  }
  const raw = String(requested || (artist + '-' + title + '.mp3')).trim();
  if (!raw || raw !== path.basename(raw) || raw.includes('/') || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw) || !/\.mp3$/i.test(raw)) {
    const error = new Error('Nom de fichier MP3 invalide.');
    error.code = 'invalid-filename';
    throw error;
  }
  const clean = sanitizeNamePart(raw.replace(/\.mp3$/i, ''));
  if (!clean || clean === '.' || clean === '..') {
    const error = new Error('Nom de fichier MP3 invalide.');
    error.code = 'invalid-filename';
    throw error;
  }
  return clean + '.mp3';
}

function writeNewAtomic(sourcePath, targetPath, buffer) {
  const stat = fs.statSync(sourcePath);
  const tempPath = path.join(path.dirname(targetPath), '.' + path.basename(targetPath) + '.' + crypto.randomBytes(8).toString('hex') + '.tmp');
  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', stat.mode & 0o777);
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    let linked = false;
    try {
      fs.linkSync(tempPath, targetPath);
      linked = true;
      fs.unlinkSync(tempPath);
    } catch (error) {
      if (error && error.code === 'EEXIST') throw error;
      if (linked) { try { fs.unlinkSync(targetPath); } catch (_) {} throw error; }
      let targetFd = null;
      let targetCreated = false;
      try {
        targetFd = fs.openSync(targetPath, 'wx', stat.mode & 0o777);
        targetCreated = true;
        fs.writeFileSync(targetFd, buffer);
        fs.fsyncSync(targetFd);
        fs.closeSync(targetFd);
        targetFd = null;
        fs.unlinkSync(tempPath);
      } catch (fallbackError) {
        if (targetFd !== null) { try { fs.closeSync(targetFd); } catch (_) {} }
        if (targetCreated) { try { fs.unlinkSync(targetPath); } catch (_) {} }
        throw fallbackError;
      }
    }
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw error;
  }
}

function metadataPayload(recording) {
  const tags = {};
  for (const key of ['title', 'artist', 'album', 'date', 'genre', 'track']) tags[key] = String(recording && recording[key] || '');
  const artwork = recording && recording.artwork && Buffer.isBuffer(recording.artwork.data) ? {
    mimeType: recording.artwork.mimeType,
    data: recording.artwork.data.toString('base64'),
  } : null;
  return { tags, releaseId: String(recording && recording.releaseId || ''), artwork };
}

function register(app, dependencies) {
  const deps = dependencies || {};
  const recognizer = deps.recognizer || DEFAULT_RECOGNITION;
  const queueStore = deps.queueStore || null;
  const maxBytes = Math.max(1024, Number(deps.maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES);
  const getRoot = typeof deps.getMusicRoot === 'function'
    ? deps.getMusicRoot
    : () => Object.prototype.hasOwnProperty.call(deps, 'musicRoot') ? deps.musicRoot : detectRoot(limits.musicRoot);

  function resolveLibraryFile(relativePath, allowed) {
    const root = getRoot();
    if (!root) {
      const error = new Error('Aucun dossier musique configuré.');
      error.code = 'library-missing';
      throw error;
    }
    if (!safeRelative(relativePath)) {
      const error = new Error('Chemin local invalide ou refusé.');
      error.code = 'invalid-local-path';
      throw error;
    }
    const file = resolveFile(root, relativePath);
    if (!file) {
      const error = new Error('Fichier introuvable.');
      error.code = 'library-file-missing';
      throw error;
    }
    if (!allowed.includes(path.extname(file).toLowerCase())) {
      const error = new Error('Format audio non pris en charge.');
      error.code = 'unsupported-audio';
      throw error;
    }
    return file;
  }

  // Identification : tous les formats audio locaux. Écriture des tags : MP3.
  function resolveMp3(relativePath) { return resolveLibraryFile(relativePath, ['.mp3']); }
  function resolveAudio(relativePath) { return resolveLibraryFile(relativePath, AUDIO_EXTENSIONS); }

  function rejectSymlinkPath(relativePath, file) {
    const root = getRoot();
    if (!root || path.resolve(fs.realpathSync(root), relativePath) !== file) {
      const error = new Error('Le renommage est refusé pour un chemin symbolique.');
      error.code = 'invalid-local-path';
      throw error;
    }
  }

  app.post('/api/identify', (req, res, next) => parseBody(req, res, next, maxBytes), async (req, res) => {
    let upload = null;
    try {
      let file;
      if (req.body && Buffer.isBuffer(req.body)) {
        upload = makeUpload(req.body, maxBytes);
        file = upload.file;
      } else if (req.body && typeof req.body.path === 'string') {
        file = resolveAudio(req.body.path);
        const stat = fs.statSync(file);
        if (stat.size > MAX_LOCAL_AUDIO_BYTES) {
          const error = new Error('Fichier trop volumineux.');
          error.code = 'upload-too-large';
          throw error;
        }
      } else {
        const error = new Error('Fournir un chemin local ou le contenu d’un fichier audio.');
        error.code = 'invalid-request';
        throw error;
      }
      const appKey = String(req.get('Acoustid-App-Key') || '').trim();
      const userKey = String(req.get('Acoustid-User-Key') || '').trim();
      const matches = await recognizer.identifyFile(file, appKey, userKey);
      const fileBuffer = fs.readFileSync(file);
      const existingTags = readId3TextTags(fileBuffer);
      const parsed = parseId3v2(fileBuffer);
      const recognitionStatus = typeof recognizer.status === 'function' ? recognizer.status(appKey) : {};
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        matched: matches.length > 0,
        matches,
        existingTags,
        hasArtwork: !!(parsed && parsed.frames.some((frame) => frame.id === 'APIC')),
        acoustidFallbackAvailable: !!(appKey || recognitionStatus.acoustidFallbackAvailable),
      });
    } catch (error) {
      responseError(res, error);
    } finally {
      if (upload) upload.cleanup();
    }
  });

  app.post('/api/identify/recording', express.json({ limit: '2kb' }), async (req, res) => {
    try {
      const id = String(req.body && req.body.recordingId || '');
      if (!RECOGNITION_ID_RE.test(id)) {
        const error = new Error('Identifiant de correspondance invalide.');
        error.code = 'recognition-invalid-id';
        throw error;
      }
      const recording = await recognizer.getRecording(id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(metadataPayload(recording));
    } catch (error) {
      if (!error.code && /Identifiant de correspondance/.test(error.message || '')) error.code = 'recognition-invalid-id';
      responseError(res, error);
    }
  });

  app.post('/api/identify/save', express.json({ limit: '8kb' }), async (req, res) => {
    let createdTarget = '';
    try {
      const relativePath = String(req.body && req.body.path || '');
      const file = resolveMp3(relativePath);
      rejectSymlinkPath(relativePath, file);
      const tags = req.body && req.body.tags;
      const original = fs.readFileSync(file);
      const existing = readId3TextTags(original);
      const fileName = outputFilename(req.body && req.body.fileName, tags, existing);
      let recording = null;
      const recordingId = String(req.body && req.body.recordingId || '');
      if (recordingId) {
        if (!RECOGNITION_ID_RE.test(recordingId)) {
          const error = new Error('Identifiant de correspondance invalide.');
          error.code = 'recognition-invalid-id';
          throw error;
        }
        recording = await recognizer.getRecording(recordingId);
      }
      const result = rewriteMissingId3Tags(original, tags, recording && recording.artwork);
      const target = path.join(path.dirname(file), fileName);
      const sameFile = path.resolve(target) === path.resolve(file);
      if (!sameFile && fs.existsSync(target)) {
        const error = new Error('Un fichier porte déjà ce nom dans le dossier.');
        error.code = 'filename-conflict';
        throw error;
      }
      if (!result.written.length && sameFile) {
        const error = new Error('Aucun tag ni changement de nom à appliquer.');
        error.code = 'tags-already-present';
        throw error;
      }
      let newRelativePath = relativePath;
      let playlistUpdated = 0;
      if (sameFile) {
        writeAtomicMp3(file, result.buffer);
      } else {
        writeNewAtomic(file, target, result.buffer);
        createdTarget = target;
        const parent = path.posix.dirname(relativePath);
        newRelativePath = parent === '.' ? fileName : parent + '/' + fileName;
        if (queueStore && typeof queueStore.renameLocalPath === 'function') {
          const effective = Object.assign({}, existing, tags);
          try {
            const update = queueStore.renameLocalPath(relativePath, newRelativePath, {
              title: effective.title || '', uploader: effective.artist || '', size: result.buffer.length,
            });
            playlistUpdated = Number(update && update.updated) || 0;
          } catch (error) {
            fs.unlinkSync(target);
            createdTarget = '';
            throw error;
          }
        }
        fs.unlinkSync(file);
        createdTarget = '';
      }
      res.json({ saved: true, written: result.written, fileName, path: newRelativePath, playlistUpdated });
    } catch (error) {
      if (createdTarget) { try { fs.unlinkSync(createdTarget); } catch (_) {} }
      responseError(res, error);
    }
  });

  app.post('/api/identify/tagged-file', (req, res, next) => parseBody(req, res, next, maxBytes), async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body) || !req.body.length || !isMp3Buffer(req.body)) {
        const error = new Error('Un fichier MP3 valide est requis.');
        error.code = 'unsupported-audio';
        throw error;
      }
      const tags = decodeTagHeader(req.get('X-ID3-Tags'));
      const fileName = outputFilename(req.get('X-Output-Filename'), tags, readId3TextTags(req.body));
      const recordingId = String(req.get('X-Recognition-Recording') || '');
      let artwork = null;
      if (recordingId) {
        if (!RECOGNITION_ID_RE.test(recordingId)) {
          const error = new Error('Identifiant de correspondance invalide.');
          error.code = 'recognition-invalid-id';
          throw error;
        }
        const recording = await recognizer.getRecording(recordingId);
        artwork = recording && recording.artwork;
      }
      const result = rewriteMissingId3Tags(req.body, tags, artwork);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-ID3-Written', result.written.join(','));
      res.setHeader('X-Output-Filename', fileName);
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fileName));
      res.send(result.buffer);
    } catch (error) {
      responseError(res, error);
    }
  });
}

module.exports = register;
module.exports.isMp3Buffer = isMp3Buffer;
module.exports.decodeTagHeader = decodeTagHeader;
