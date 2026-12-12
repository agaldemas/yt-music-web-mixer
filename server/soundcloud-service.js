/* English summary: Provide the shared SoundCloud client, extraction, and provider error mapping. */
/* server/soundcloud-service.js — Instance SoundCloud partagée + erreurs HTTP
 *
 * L'instance est un singleton de processus : elle porte sa file d'extraction,
 * ses délais et l'annulation des lots de préchargement. Les routes /api/sc/*
 * et /api/audio?src=sc doivent parler à la même instance, d'où ce module
 * plutôt qu'une construction dans `server.js`.
 */

'use strict';

const { createSoundCloud, PREVIEW_BATCH_MAX } = require('./soundcloud');
const { YTDLP_BIN, limits } = require('./config');
const { extractQueue } = require('./queues');
const { isPrefetchRunning, prefetchPending } = require('./prefetch');

// Exposition optionnelle des badges « aperçu 30 s » dans la recherche.
const SC_PREFETCH_FLAGS = process.env.SC_PREFETCH_FLAGS === '1';

const soundcloud = createSoundCloud({
  queue: extractQueue,
  bin: YTDLP_BIN,
  searchBin: process.env.SC_SEARCH_YTDLP_BIN || YTDLP_BIN,
  maxDuration: () => limits.maxTrackDurationSec,
  extractionTimeout: () => limits.ytdlpBinTimeoutMs,
  canPrefetch: () => {
    const { active, pending } = extractQueue.stats();
    return !active && !pending && !isPrefetchRunning() && !prefetchPending();
  },
});

// Traduit un code d'erreur SoundCloud en statut HTTP + message public.
function sendSoundCloudError(res, err) {
  const code = typeof err.code === 'string' ? err.code : 'extract';
  const status = code.startsWith('invalid-') && code !== 'invalid-audio' ? 400
    : code === 'notfound' ? 404
    : ['queue-full', 'rate-limited'].includes(code) ? 429
    : ['no-ffmpeg', 'no-ffprobe', 'no-yt-dlp'].includes(code) ? 503
    : ['track-too-long', 'live-not-supported', 'preview-only', 'truncated-audio'].includes(code) ? 422 : 502;
  res.status(status).json({ code, error: status === 502 && code !== 'invalid-audio' && code !== 'extract-timeout'
    ? 'La requête SoundCloud a échoué.' : err.message });
}

module.exports = { soundcloud, sendSoundCloudError, SC_PREFETCH_FLAGS, PREVIEW_BATCH_MAX };
