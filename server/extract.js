/* English summary: Extract and cache remote audio while deduplicating requests and reporting progress. */
/* server/extract.js — Extraction audio YouTube vers cache/audio/<id>.mp3
 *
 * C'est le SEUL module qui appelle `yt-dlp -x`. Il gère :
 *   - le cache disque (pas de ré-extraction d'un MP3 déjà présent)
 *   - la déduplication en vol (double-clic, decks A+B)
 *   - la file bornée (`extractQueue`) et le timeout long
 *   - la progression en direct (`progress.js`, exposée par /api/progress)
 *   - l'enrichissement post-extraction (pochette APIC + commentaire popup)
 *
 * Stratégie cookies : 1er essai AVEC cookies navigateur (contourne
 * LOGIN_REQUIRED), retry SANS cookies si l'extraction des cookies échoue.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { CACHE_DIR, YTDLP_BIN, YTDLP_COOKIES_BROWSER, RE_ANTIBOT, RE_COOKIES_ERR, caps, limits } = require('./config');
const { fmtBytes, extOf, embedThumbnail } = require('./media');
const { fetchMetaEnriched, embedPopupMeta } = require('./youtube-meta');
const { extractQueue, cacheManager } = require('./queues');
const progress = require('./progress');

// Chemin du MP3 en cache pour un videoId.
function cachePathFor(videoId) { return path.join(CACHE_DIR, videoId + '.mp3'); }

// Le fichier de cache existe-t-il et est-il non vide ?
function hasCached(videoId) {
  try {
    const st = fs.statSync(cachePathFor(videoId));
    return st.isFile() && st.size > 0;
  } catch (_) { return false; }
}

/**
 * Qualité d'encodage des MP3 présents dans `cache/audio`.
 *
 * Un cache écrit avec un autre réglage sonne comme l'ancien réglage pour
 * toujours : sans cette invalidation, passer à q0 ne s'entendrait que sur les
 * morceaux jamais écoutés. Le tampon est un simple fichier texte ; la purge ne
 * touche qu'aux `.mp3` du cache audio (jamais `cache/queue.json`), et le cache
 * se reconstruit à la première lecture.
 */
const ENCODER_STAMP = 'lame-q0';

function invalidateOutdatedCache(log = () => {}, dir = CACHE_DIR) {
  const stampFile = path.join(dir, '.encoder');
  let installed = '';
  try { installed = fs.readFileSync(stampFile, 'utf8').trim(); } catch (_) {}
  if (installed === ENCODER_STAMP) return 0;
  let removed = 0;
  let files = [];
  try { files = fs.readdirSync(dir); } catch (_) { return 0; }
  for (const name of files) {
    if (!name.endsWith('.mp3')) continue;
    try { fs.unlinkSync(path.join(dir, name)); removed += 1; } catch (_) {}
  }
  try { fs.writeFileSync(stampFile, ENCODER_STAMP); } catch (_) {}
  log('cache audio : ' + removed + ' MP3 d\'un ancien encodage supprimé(s), réextraction à la demande');
  return removed;
}

// Dédup : évite 2 `yt-dlp -x` pour le même videoId (double-clic, decks A+B).
const extracting = new Map();

// Progression en direct des extractions en cours (Map partagée, voir progress.js).
// Insertion : videoId -> { percent, stage, label, updatedAt }
function getExtractProgress(videoId) {
  return progress.getProgress(videoId);
}

// Après extraction réussie : embarque la pochette si MP3, puis résout.
function settleExtracted(videoId, file, resolve) {
  if (extOf(file) !== 'mp3') { resolve(file); return; }
  embedThumbnail(file, videoId).then(() => embedPopupMeta(file, videoId).then(() => resolve(file)));
}

// Télécharge + extrait l'audio d'une vidéo vers cache/audio/<id>.mp3.
// Renvoie le chemin du MP3.
function extractAudio(videoId) {
  if (hasCached(videoId)) {
    // MP3 already cached: ensure the current YTWM metadata stamp exists. The
    // helper returns immediately for v2 and upgrades older stamps in background.
    const file = cachePathFor(videoId);
    if (extOf(file) === 'mp3') embedPopupMeta(file, videoId);
    console.log('[extract] ♻ cache disque pour ' + videoId + ' (' + cachePathFor(videoId) + ')');
    return Promise.resolve(file);
  }

  let pending = extracting.get(videoId);
  if (!pending) {
    console.log('[extract] ▶ début extraction ' + videoId);
    // Entrée de progression posée AVANT la file : l'attente et la phase
    // métadonnées (~10 s) ne doivent pas ressembler à un échec côté client.
    progress.setProgress(videoId, { percent: 0, stage: 'start', label: '⏳ Préparation…' });
    pending = extractQueue.add(async () => {
      if (!caps.ffmpeg || !caps.ytdlp) {
        const e = new Error('Extraction audio indisponible : yt-dlp et ffmpeg sont requis.');
        e.code = !caps.ytdlp ? 'no-yt-dlp' : 'no-ffmpeg';
        throw e;
      }
      const info = await fetchMetaEnriched(videoId);
      if (!info.duration || info.duration <= 0) {
        const e = new Error('Les lives et les vidéos sans durée ne sont pas supportés en mode DJ.');
        e.code = 'live-not-supported';
        throw e;
      }
      if (limits.maxTrackDurationSec > 0 && info.duration > limits.maxTrackDurationSec) {
        const e = new Error('Cette piste dépasse la limite de ' + Math.round(limits.maxTrackDurationSec / 60) + ' minutes.');
        e.code = 'track-too-long';
        throw e;
      }
      return runExtract(videoId, true);
    }).then((file) => cacheManager.prune([file]).then(() => file)).catch((err) => {
      if (RE_COOKIES_ERR.test(err.message || '')) {
        console.warn('[extract] ↻ cookies navigateur indisponibles (' + err.message + ') → retry sans cookies');
        return runExtract(videoId, false);
      }
      throw err;
    });
    // ⚠ La promesse dérivée de finally() doit avoir SON propre gestionnaire
    // de rejet : quand extractAudio rejette (ex. anti-bot), cette copie
    // dérivée rejette AUSSI sans être consommée → unhandledRejection → Node
    // (≥ 15) tue le processus, alors que les handlers /api/audio avaient
    // pourtant catché l'erreur. Le .catch() consomme la copie sans changer
    // `pending` (l'erreur reste propagée aux handlers API).
    pending.finally(() => {
      // Filet de sécurité : que l'échec vienne des métadonnées, de la file ou
      // de yt-dlp, aucune entrée de progression ne doit rester orpheline.
      progress.clearProgress(videoId);
      extracting.delete(videoId);
    }).catch(() => {});
    extracting.set(videoId, pending);
  }
  return pending;
}

// Un seul essai yt-dlp -x (avec ou sans cookies). Logs détaillés pour
// chaque issue. Résout avec le chemin du fichier extrait.
function runExtract(videoId, withCookies) {
  return new Promise((resolve, reject) => {
    const watchUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId);
    const outTmpl = path.join(CACHE_DIR, videoId + '.%(ext)s');
    const args = [
      '-x',                       // extract audio (téléchargement + ffmpeg)
      '--audio-format', 'mp3',    // MP3 lisible par <audio> partout
      // Qualité LAME maximale (VBR ~235 kbps). Mesuré contre le flux d'origine
      // (opus 160 kbps, 48 kHz) sur un morceau réel : à q5 (~124 kbps) le SNR
      // par bande tombait à 8,7 dB entre 5 et 10 kHz — le haut du spectre était
      // presque aussi bruyant que le signal, ce qui s'entend comme des cymbales
      // brouillées et des aigus éteints. q0 remonte ce même SNR à ~20 dB pour
      // environ le double de taille ; le cache (2 Gio) absorbe l'écart.
      '--audio-quality', '0',
      '--embed-metadata',         // tags ID3 (title, artist, album, date, genre…) dans le MP3
      '--progress',               // force la sortie de la progression même en mode pipe (non-TTY)
      '--newline',                // émet des retours à la ligne pour le parsing en direct
      '--no-warnings',
      '--no-playlist',
      '--no-cache-dir',
      '-o', outTmpl,
      watchUrl,
    ];
    if (withCookies && YTDLP_COOKIES_BROWSER && YTDLP_COOKIES_BROWSER !== 'none') {
      args.splice(args.indexOf('-x') + 1, 0, '--cookies-from-browser', YTDLP_COOKIES_BROWSER);
    }

    progress.setProgress(videoId, { percent: 0, stage: 'start', label: '⏳ Préparation…' });

    const proc = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      const e = new Error('Délai d\'extraction dépassé (' + Math.round(limits.ytdlpBinTimeoutMs / 1000) + 's).');
      e.code = 'extract-timeout';
      progress.clearProgress(videoId);
      reject(e);
    }, limits.ytdlpBinTimeoutMs);

    const onData = (chunk) => {
      const str = chunk.toString();
      stdout += str;
      const lines = str.split(/[\r\n]+/);
      for (const line of lines) {
        const m = line.match(/\[download\]\s+([\d\.]+)%/);
        if (m) {
          const pct = parseFloat(m[1]);
          if (!isNaN(pct)) {
            progress.setProgress(videoId, { percent: Math.min(99, Math.round(pct)), stage: 'download', label: '⏳ Téléchargement… ' + Math.round(pct) + '%' });
          }
        } else if (/\[ExtractAudio\]|\[ffmpeg\]/i.test(line)) {
          progress.setProgress(videoId, { percent: 99, stage: 'convert', label: '⏳ Encodage MP3…' });
        }
      }
    };

    proc.stdout.on('data', onData);
    proc.stderr.on('data', (chunk) => {
      const str = chunk.toString();
      stderr += str;
      onData(chunk);
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      progress.clearProgress(videoId);
      reject(err);
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      progress.clearProgress(videoId);
      const combined = String(stderr || '') + '\n' + String(stdout || '');

      if (RE_ANTIBOT.test(combined)) {
        const e = new Error('YouTube exige une vérification anti-bot.');
        e.code = 'antibot';
        console.error('[extract] ✗ ANTI-BOT ' + videoId + ' — ' + combined.trim().split('\n').slice(-8).join(' | '));
        return reject(e);
      }
      if (code !== 0) {
        if (/private video|video unavailable|not exist|been removed|not available in your country/i.test(combined)) {
          const e = new Error('Vidéo indisponible.');
          e.code = 'notfound';
          console.error('[extract] ✗ INTROUVABLE ' + videoId + ' — ' + combined.trim().split('\n').slice(-5).join(' | '));
          return reject(e);
        }
        if (/ffmpeg|avconv/i.test(combined) && caps.ffmpeg === false) {
          const e = new Error('ffmpeg est requis pour l\'extraction audio mais n\'est pas trouvé.');
          e.code = 'no-ffmpeg';
          console.error('[extract] ✗ FFMPEG ABSENT ' + videoId);
          return reject(e);
        }
        const e = new Error('yt-dlp -x a échoué : ' + combined.slice(0, 200));
        e.code = 'extract';
        console.error('[extract] ✗ ÉCHEC ' + videoId + ' — ' + combined.trim().split('\n').slice(-5).join(' | '));
        return reject(e);
      }

      if (!hasCached(videoId)) {
        const re = new RegExp('^' + videoId + '\\.(mp3|m4a|opus|webm|aac)$');
        let found = null;
        try {
          for (const f of fs.readdirSync(CACHE_DIR)) {
            if (re.test(f)) { found = path.join(CACHE_DIR, f); break; }
          }
        } catch (_) {}
        if (!found) {
          const e = new Error('yt-dlp a terminé mais aucun fichier audio trouvé dans le cache.');
          e.code = 'extract';
          console.error('[extract] ✗ AUCUN FICHIER ' + videoId + ' — ' + combined.trim().split('\n').slice(-5).join(' | '));
          return reject(e);
        }
        console.log('[extract] ✓ succès ' + videoId + ' → ' + path.basename(found) + ' (' + fmtBytes(fs.statSync(found).size) + ')');
        return settleExtracted(videoId, found, resolve);
      }
      const size = fs.statSync(cachePathFor(videoId)).size;
      console.log('[extract] ✓ succès ' + videoId + ' → ' + path.basename(cachePathFor(videoId)) + ' (' + fmtBytes(size) + ')');
      settleExtracted(videoId, cachePathFor(videoId), resolve);
    });
  });
}

module.exports = {
  cachePathFor, hasCached, extractAudio, runExtract, getExtractProgress, extracting,
  invalidateOutdatedCache, ENCODER_STAMP,
};
