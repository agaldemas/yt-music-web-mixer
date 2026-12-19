/* English summary: Handle audio streaming, scratch slices, downloads, and extraction preparation routes. */
/* server/routes/audio.js — Service de l'audio : lecture, scratch, export
 *
 * Trois routes partagent la même résolution de source (`audioRequest`) et la
 * même extraction dédupliquée (`extractRequestedAudio`) :
 *
 *   GET /api/audio/:id          lecture (extrait au besoin, puis cache disque)
 *   GET /api/scratch/:id        tranche de 3 min pour le décodage PCM du scratch
 *   GET /api/download/:id       export, entier ou découpé IN/OUT
 *
 * `?src=sc` bascule sur SoundCloud ; `yt` est le défaut.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { RE_VIDEOID } = require('../config');
const { RE_SOUND_CLOUD_ID } = require('../soundcloud');
const { soundcloud, sendSoundCloudError } = require('../soundcloud-service');
const { extractQueue, cacheManager } = require('../queues');
const { mimeForExt, extOf, cutAudioSegment, buildLoopStamp, setCommentJson, readId3TextTags, readId3Comments } = require('../media');
const { readMetaCache, embedPopupMeta } = require('../youtube-meta');
const { extractAudio, extracting, hasCached, cachePathFor } = require('../extract');
const progress = require('../progress');
const buildMp3Filename = require('../../js/mp3-filename');
const AudioInfo = require('../../js/audio-info');

// En-tête lu pour la fiche technique : assez pour tous les formats visés.
const HEAD_BYTES = 256 * 1024;

function audioRequest(req) {
  const id = req.params.id;
  const src = req.query.src === undefined ? 'yt' : req.query.src;
  if (src === 'yt' && RE_VIDEOID.test(id)) return { id, src, key: id };
  if (src === 'sc' && RE_SOUND_CLOUD_ID.test(id)) return { id, src, key: 'sc.' + id };
  return null;
}

function extractRequestedAudio({ id, src, key }) {
  soundcloud.cancelPreviewChecks();
  if (src === 'yt') return extractAudio(id);
  const file = cachePathFor(key);
  if (extracting.has(key)) return extracting.get(key);
  if (hasCached(key)) return cacheManager.touch(file).then(() => file);
  const pending = extractQueue.add(() => soundcloud.extract(id, file, (state) => progress.setProgress(key, state)))
    .then(() => cacheManager.prune([file])).then(() => file)
    .finally(() => { progress.clearProgress(key); extracting.delete(key); });
  extracting.set(key, pending);
  return pending;
}

function canDownloadMp3(id) {
  return !extracting.has(id) && hasCached(id);
}

module.exports = function register(app) {
  // --- GET /api/progress/:id ---
  // Progression d'une extraction, YouTube ou SoundCloud (`?src=sc`).
  // `ready` évite au client de sonder /api/download-ready en parallèle.
  app.get('/api/progress/:id', (req, res) => {
    const audio = audioRequest(req);
    if (!audio) return res.status(400).json({ error: 'Identifiant ou source invalide.' });
    const p = progress.getProgress(audio.key);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ videoId: audio.id, ready: canDownloadMp3(audio.key), progress: p });
  });

  // --- GET /api/audio/:id ---
  // Sert le MP3. 1er appel : yt-dlp -x + ffmpeg (~10-15 s) → cache disque.
  // Suivants : sendFile direct (Range natif, seek OK pour le tee/scratch).
  app.get('/api/audio/:id', async (req, res) => {
    const audio = audioRequest(req);
    if (!audio) return res.status(400).json({ error: 'Identifiant ou source invalide.' });
    const { id } = audio;

    try {
      const file = await extractRequestedAudio(audio);
      res.setHeader('Content-Type', mimeForExt(extOf(file)));
      res.sendFile(file, function (err) {
        if (err && !res.headersSent) {
          console.error('[api] ✗ /api/audio/' + id + ' → sendFile: ' + err.message);
          res.status(500).json({ error: 'Fichier audio indisponible.' });
        }
      });
    } catch (err) {
      if (audio.src === 'sc') {
        if (!res.headersSent) sendSoundCloudError(res, err);
        return;
      }
      const code = err.code === 'antibot' ? 451 : (err.code === 'notfound' ? 404 : (err.code === 'no-ffmpeg' || err.code === 'no-yt-dlp' ? 503 : (err.code === 'queue-full' ? 429 : (err.code === 'track-too-long' || err.code === 'live-not-supported' ? 422 : 502))));
      console.error('[api] ✗ /api/audio/' + id + ' → HTTP ' + code + ' (' + (err.code || 'extract') + ') : ' + err.message);
      if (!res.headersSent) {
        res.status(code).json({ error: err.message || 'Extraction audio échouée.', isAntiBot: err.code === 'antibot', code: err.code || 'extract' });
      }
    }
  });

  // --- GET /api/scratch/:id ---
  // Découpe à la volée une tranche de 3 minutes centrée sur le point de lecture
  // (`?t=secondes`) pour un décodage PCM instantané et léger (< 40 Mo de RAM)
  // même sur les mix de plusieurs heures.
  app.get('/api/scratch/:id', async (req, res) => {
    const audio = audioRequest(req);
    if (!audio) return res.status(400).json({ error: 'Identifiant ou source invalide.' });

    const t = Math.max(0, parseFloat(req.query.t) || 0);
    const duration = 180; // 3 minutes
    const start = Math.max(0, t - 30); // 30s avant la position courante

    try {
      const file = await extractRequestedAudio(audio);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('X-Scratch-Start', String(start));
      res.setHeader('X-Scratch-Duration', String(duration));

      const ffmpegProc = spawn('ffmpeg', [
        '-ss', String(start),
        '-t', String(duration),
        '-i', file,
        '-f', 'mp3',
        '-acodec', 'copy',
        'pipe:1'
      ], { stdio: ['ignore', 'pipe', 'ignore'] });

      ffmpegProc.stdout.pipe(res);
      req.on('close', () => {
        try { ffmpegProc.kill('SIGKILL'); } catch (_) {}
      });
    } catch (err) {
      if (!res.headersSent) {
        if (audio.src === 'sc') sendSoundCloudError(res, err);
        else res.status(500).json({ error: 'Extraction de la tranche scratch échouée.' });
      }
    }
  });

  // Route dédiée : une ancienne version du serveur traite HEAD /api/download
  // comme GET et lancerait une extraction si le fichier était absent.
  app.head('/api/download-ready/:id', (req, res) => {
    const audio = audioRequest(req);
    if (!audio) return res.status(400).end();
    res.setHeader('Cache-Control', 'no-store');
    // Un MP3 absent ou en cours d'extraction n'est pas une erreur HTTP.
    res.status(canDownloadMp3(audio.key) ? 200 : 204).end();
  });

  // POST met le MP3 en cache sans servir le fichier (mise en cache automatique
  // des modes YouTube et SoundCloud, où /api/audio n'est jamais appelé).
  // Idempotent : rejoint une extraction déjà en vol via `extracting`.
  // La progression se suit sur GET /api/progress/:id?src=.
  app.post('/api/prepare/:id', (req, res) => {
    const audio = audioRequest(req);
    if (!audio) return res.status(400).json({ error: 'Identifiant ou source invalide.' });
    res.setHeader('Cache-Control', 'no-store');
    if (canDownloadMp3(audio.key)) return res.json({ ready: true, percent: 100 });
    if (!extracting.has(audio.key)) {
      // Best-effort : l'échec est visible dans /api/progress (entrée absente)
      // et ne doit jamais devenir un unhandledRejection.
      extractRequestedAudio(audio).catch((err) => {
        console.warn('[api] ✗ préparation MP3 ' + audio.key + ' : ' + (err.message || err));
      });
    }
    res.status(202).json({ ready: false });
  });

  // GET fiche technique du MP3 en cache, sans jamais lancer d'extraction.
  // Le parseur est celui du navigateur (`js/audio-info.js`, module dual) :
  // mêmes champs et mêmes libellés que la fiche du popup d'identification.
  app.get('/api/audio-info/:id', (req, res) => {
    const audio = audioRequest(req);
    if (!audio) return res.status(400).json({ error: 'Identifiant ou source invalide.' });
    const { key, src } = audio;
    res.setHeader('Cache-Control', 'no-store');
    const file = cachePathFor(key);
    if (!hasCached(key) || !fs.existsSync(file)) {
      return res.json({ cached: false, source: src === 'yt' ? 'youtube' : 'soundcloud' });
    }
    try {
      const fd = fs.openSync(file, 'r');
      let head;
      try {
        const buffer = Buffer.alloc(HEAD_BYTES);
        head = buffer.subarray(0, fs.readSync(fd, buffer, 0, HEAD_BYTES, 0));
      } finally {
        fs.closeSync(fd);
      }
      const size = fs.statSync(file).size;
      let id3Head = head;
      if (head.length >= 10 && head.toString('latin1', 0, 3) === 'ID3') {
        const declared = 10 + (head[6] & 0x7f) * 0x200000 + (head[7] & 0x7f) * 0x4000
          + (head[8] & 0x7f) * 0x80 + (head[9] & 0x7f);
        if (declared > head.length) {
          const boundedLength = Math.min(size, declared, 20 * 1024 * 1024);
          const id3Buffer = Buffer.alloc(boundedLength);
          const id3Fd = fs.openSync(file, 'r');
          try { id3Head = id3Buffer.subarray(0, fs.readSync(id3Fd, id3Buffer, 0, boundedLength, 0)); }
          finally { fs.closeSync(id3Fd); }
        }
      }
      const info = AudioInfo.parse(new Uint8Array(head), size, file);
      if (info && info.container === 'MP3') {
        const tags = info.tags || {};
        const textTags = readId3TextTags(id3Head);
        Object.keys(textTags).forEach((key) => { tags[key] = textTags[key]; });
        const comments = readId3Comments(id3Head);
        tags.comments = comments.filter((row) => row.frame === 'COMM');
        tags.userText = comments.filter((row) => row.frame === 'TXXX');
        const stamp = tags.comments.find((row) => row.ytwm);
        tags.ytwm = stamp ? stamp.ytwm : null;
        info.tags = tags;
      }
      res.json({
        cached: true,
        source: src === 'yt' ? 'youtube' : 'soundcloud',
        fileName: path.basename(file),
        info,
      });
    } catch (error) {
      res.status(500).json({ error: 'Lecture de l’en-tête audio impossible.' });
    }
  });

  // GET copie uniquement un MP3 terminé, sans lancer d'extraction.
  // Avec ?in=<sec>&out=<sec>, ne renvoie que l'intervalle demandé. Le cache n'est
  // jamais modifié et une découpe ratée ne retombe jamais sur le morceau entier.
  app.get('/api/download/:id', async (req, res) => {
    const audio = audioRequest(req);
    if (!audio) return res.status(400).json({ error: 'Identifiant ou source invalide.' });
    const { id, key, src } = audio;
    res.setHeader('Cache-Control', 'no-store');
    if (!canDownloadMp3(key)) {
      return res.status(404).json({ error: 'MP3 non disponible dans le cache.' });
    }

    const meta = src === 'yt' ? readMetaCache(id) : null;
    const sourcePath = cachePathFor(key);
    const wantsCut = req.query.in !== undefined || req.query.out !== undefined;

    // --- Copie intégrale : enrichir l'export sans réécrire le cache de lecture ---
    if (!wantsCut) {
      let downloadPath = sourcePath;
      let temporaryExport = false;
      if (src === 'yt' && extOf(sourcePath) === 'mp3') {
        downloadPath = path.join(path.dirname(sourcePath), path.basename(sourcePath)
          + '.export-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.mp3');
        try {
          fs.copyFileSync(sourcePath, downloadPath, fs.constants.COPYFILE_EXCL);
        } catch (_) {
          return res.status(500).json({ error: 'Copie audio temporaire impossible.' });
        }
        temporaryExport = true;
        // Attendre le stamp avant l'envoi ; les tags standard (dont la description)
        // viennent déjà de yt-dlp et setCommentJson les préserve octet pour octet.
        await embedPopupMeta(downloadPath, id);
      }
      const freshMeta = src === 'yt' ? (readMetaCache(id) || meta) : null;
      res.attachment(buildMp3Filename(freshMeta && freshMeta.title, freshMeta && freshMeta.uploader, id));
      res.sendFile(downloadPath, function (err) {
        if (temporaryExport) {
          try { fs.unlinkSync(downloadPath); } catch (_) {}
        }
        if (err && !res.headersSent) {
          res.removeHeader('Content-Disposition');
          res.status(err.status === 404 ? 404 : 500).json({ error: 'Fichier audio indisponible.' });
        }
      });
      return;
    }

    // --- Extrait IN/OUT ---
    const start = Number(req.query.in);
    const end = Number(req.query.out);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      return res.status(400).json({ error: 'Bornes invalides : 0 ≤ in < out requis.' });
    }
    const totalDuration = meta && Number(meta.duration);
    if (Number.isFinite(totalDuration) && totalDuration > 0 && end > totalDuration + 0.5) {
      return res.status(400).json({ error: 'La borne OUT dépasse la durée du morceau.' });
    }

    const tempPath = sourcePath + '.loop-' + process.pid + '-' + Date.now() + '.mp3';
    const cleanup = function () {
      fs.unlink(tempPath, function (err) {
        if (err && err.code !== 'ENOENT') {
          console.warn('[api] ✗ nettoyage extrait impossible :', err.message);
        }
      });
    };

    try {
      await cutAudioSegment(sourcePath, tempPath, start, end);
    } catch (err) {
      cleanup();
      console.error('[api] ✗ /api/download/' + id + ' → découpe : ' + (err.message || err));
      return res.status(500).json({ error: 'Échec de la découpe audio.' });
    }

    // Provenance : le stamp est posé sur l'extrait, jamais sur le cache.
    const stamp = buildLoopStamp({
      id: id,
      in: start,
      out: end,
      duration: end - start,
      // Le BPM est détecté côté client (BPMDetector) : il arrive en query, jamais
      // inventé côté serveur. Absent ou invalide → null, comme demandé.
      bpm: Number.isFinite(Number(req.query.bpm)) && Number(req.query.bpm) > 0
        ? Number(req.query.bpm) : (meta && Number.isFinite(Number(meta.bpm)) ? Number(meta.bpm) : null),
      title: meta && meta.title,
      uploader: meta && meta.uploader,
    });
    if (stamp) {
      try {
        await setCommentJson(tempPath, stamp);
      } catch (err) {
        console.warn('[api] stamp YTWM non posé (' + id + ') :', err.message || err);
      }
    }

    const ext = buildMp3Filename(meta && meta.title, meta && meta.uploader, id).replace(/\.mp3$/i, '');
    res.attachment(ext + '-loop' + '.mp3');
    res.sendFile(tempPath, function (err) {
      if (err && !res.headersSent) {
        res.removeHeader('Content-Disposition');
        console.error('[api] ✗ /api/download/' + id + ' → envoi extrait : ' + err.message);
        res.status(500).json({ error: 'Extrait audio indisponible.' });
      }
      cleanup();
    });
  });
};
