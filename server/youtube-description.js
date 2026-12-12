/* English summary: Fetch and cache YouTube video descriptions. */
/* server/youtube-description.js — Description YouTube + cache mémoire
 *
 * Une description par vidéo, servie depuis cache/meta quand il est déjà
 * rempli (le cas normal après le premier popup), sinon via un unique
 * `yt-dlp --skip-download --print description` sérialisé.
 *
 * Cache mémoire :
 *   - ok=true  : description valide, TTL 24 h
 *   - ok=false : échec récent (vidéo indisponible / anti-bot) → on NE relance
 *     PAS yt-dlp pendant 30 min (évite de saturer le serveur au survol).
 *
 * `descFetching` et `readDescriptionCache` sont exportés : le préchargement
 * les consulte pour ne pas doubler une requête en cours.
 */

'use strict';

const { execFile } = require('child_process');
const {
  YTDLP_BIN, YTDLP_COOKIES_BROWSER, RE_ANTIBOT,
  DESC_OK_TTL_MS, DESC_ERR_TTL_MS, DESC_TIMEOUT_MS,
} = require('./config');
const { readMetaCache, metaFetching } = require('./youtube-meta');

const descCache = new Map();
// Dédup en vol + sérialisation : un seul yt-dlp description à la fois.
const descFetching = new Map();   // videoId → Promise (dédup par vidéo)
let descQueue = Promise.resolve(); // chaîne globale → pas de rafale parallèle

function readDescriptionCache(videoId) {
  const cached = descCache.get(videoId);
  const ttl = cached && cached.ok ? DESC_OK_TTL_MS : DESC_ERR_TTL_MS;
  return cached && Date.now() - cached.fetchedAt < ttl ? cached : null;
}

function fetchVideoDescription(videoId) {
  const meta = readMetaCache(videoId);
  if (meta && !meta.error && typeof meta.description === 'string') return Promise.resolve(meta.description);
  if (metaFetching.has(videoId)) return metaFetching.get(videoId).then(entry => entry.description);
  const cached = readDescriptionCache(videoId);
  if (cached) {
    if (!cached.ok) {
      const e = new Error(cached.message || 'Description indisponible.');
      e.code = cached.code || 'extract';
      return Promise.reject(e);
    }
    return Promise.resolve(cached.desc);
  }
  // Dédup : la même vidéo en cours d'extraction partage la promesse.
  if (descFetching.has(videoId)) return descFetching.get(videoId);

  // Sérialisation : attend la fin de l'extraction précédente.
  const p = descQueue.then(() => runDescExtract(videoId));
  descQueue = p.catch(() => {}); // une erreur ne casse pas la chaîne
  descFetching.set(videoId, p);
  // ⚠ consommer la promesse dérivée (unhandledRejection sinon)
  p.finally(() => descFetching.delete(videoId)).catch(() => {});
  return p;
}

// Un seul essai yt-dlp --skip-download --print description.
function runDescExtract(videoId) {
  return new Promise((resolve, reject) => {
    const watchUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId);
    const args = [
      '--skip-download',
      '--no-warnings',
      '--no-playlist',
      '--no-cache-dir',
      '--print', 'description',
      watchUrl,
    ];
    if (YTDLP_COOKIES_BROWSER && YTDLP_COOKIES_BROWSER !== 'none') {
      args.splice(0, 0, '--cookies-from-browser', YTDLP_COOKIES_BROWSER);
    }
    const opts = { maxBuffer: 2 * 1024 * 1024, timeout: DESC_TIMEOUT_MS };

    execFile(YTDLP_BIN, args, opts, (err, stdout, stderr) => {
      const combined = String(stderr || '') + '\n' + String(stdout || '');
      if (RE_ANTIBOT.test(combined)) {
        const e = new Error('YouTube exige une vérification anti-bot.');
        e.code = 'antibot';
        descCache.set(videoId, { ok: false, message: e.message, code: 'antibot', fetchedAt: Date.now() });
        return reject(e);
      }
      if (err) {
        const e = new Error('yt-dlp description a échoué.');
        e.code = 'extract';
        descCache.set(videoId, { ok: false, message: e.message, code: 'extract', fetchedAt: Date.now() });
        return reject(e);
      }
      const desc = String(stdout || '').trim();
      descCache.set(videoId, { desc: desc, ok: !!desc, message: desc ? '' : 'Aucune description.', code: 'extract', fetchedAt: Date.now() });
      resolve(desc);
    });
  });
}

module.exports = { readDescriptionCache, fetchVideoDescription, runDescExtract, descFetching };
