/* English summary: Fetch, enrich, and cache YouTube video metadata. */
/* server/youtube-meta.js — Métadonnées YouTube (oEmbed + yt-dlp) et cache disque
 *
 * Deux niveaux :
 *   - `fetchMeta` : oEmbed seul (~0,15 s, sans clé) → titre, auteur, vignette.
 *   - `fetchMetaEnriched` : oEmbed + `yt-dlp --skip-download` (vues, date ISO,
 *     durée, description), écrit une fois dans cache/meta/<id>.json puis
 *     servi sans jamais retoucher le réseau. Source unique de vérité pour le
 *     popup, pour /api/meta et pour l'enrichissement du MP3.
 *
 * `embedPopupMeta` est ici parce qu'il consomme `fetchMetaEnriched` et n'écrit
 * que le commentaire ID3 (via media.js) : il ne télécharge aucun audio.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
  META_DIR, YTDLP_BIN, META_TIMEOUT_MS, YTDLP_COOKIES_BROWSER,
  RE_ANTIBOT, RE_COOKIES_ERR, META_OK_TTL_MS, META_ERR_TTL_MS,
} = require('./config');
const { hasMetaStamp, setCommentJson } = require('./media');

// Métadonnées via oEmbed YouTube (PAS de yt-dlp). ~0,15 s, sans clé.
// Renvoie { title, thumbnailUrl, uploader }. duration=0 (oEmbed ne la donne
// pas ; le client la récupère via l'<audio> une fois le MP3 chargé).
function fetchMeta(videoId) {
  return new Promise((resolve, reject) => {
    const oembedUrl = 'https://www.youtube.com/oembed?url='
      + encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)
      + '&format=json';
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 5000);
    fetch(oembedUrl, { signal: ctrl.signal })
      .then((r) => {
        clearTimeout(to);
        if (r.status === 429) {
          const e = new Error('YouTube limite les requêtes oEmbed.');
          e.code = 'rate-limited';
          throw e;
        }
        return r.json();
      })
      .then((data) => {
        if (!data || !data.title) {
          const e = new Error('Vidéo indisponible ou oEmbed vide.');
          e.code = 'notfound';
          return reject(e);
        }
        resolve({
          title: String(data.title || '').trim(),
          thumbnailUrl: 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg',
          uploader: String(data.author_name || '').trim(),
          duration: 0,
        });
      })
      .catch((err) => {
        clearTimeout(to);
        if (err.code === 'rate-limited') return reject(err);
        const e = new Error('Vidéo indisponible (privée, supprimée ou restreinte).');
        e.code = 'notfound';
        reject(e);
      });
  });
}

// ===== Métadonnées enrichies (vues, date ISO, description) — cache disque =====
//
// L'utilisateur veut éviter les requêtes répétées vers l'upstream (yt-dlp /
// oEmbed / Piped) : chaque info est récupérée UNE fois, écrite sur disque
// dans cache/meta/<videoId>.json, puis servie sans jamais retoucher le
// réseau. C'est la source unique de vérité pour le popup (vues, date,
// description) ET pour l'enrichissement du MP3.
//
// Contenu du JSON : { id, title, uploader, duration, thumbnailUrl, views,
// uploadDate, description, fetchedAt }. Note : `views` sert au popup et à
// /api/meta — il n'est PAS embarqué dans le MP3 (inutile dans un fichier
// audio).
//
// TTL : 24 h succès, 30 min échec (négatif caché, comme descCache).

// Dédup en vol + sérialisation : un seul yt-dlp meta à la fois.
const metaFetching = new Map();   // videoId → Promise
let metaQueue = Promise.resolve(); // chaîne globale

function metaPathFor(videoId) { return path.join(META_DIR, videoId + '.json'); }

// Lit le cache disque. Renvoie l'objet ou null (absent/expiré).
function readMetaCache(videoId) {
  try {
    const raw = fs.readFileSync(metaPathFor(videoId), 'utf8');
    const entry = JSON.parse(raw);
    if (!entry || typeof entry !== 'object') return null;
    const ttl = (entry.ok === false) ? META_ERR_TTL_MS : META_OK_TTL_MS;
    if (!entry.fetchedAt || (Date.now() - entry.fetchedAt) > ttl) return null;
    if (entry.ok === false) return { error: true, message: entry.message || 'Métadonnées indisponibles.', code: entry.code || 'extract' };
    return entry;
  } catch (_) { return null; }
}

// Écrit le cache disque de façon atomique (tmp + rename).
function writeMetaCache(videoId, entry) {
  try {
    const tmp = metaPathFor(videoId) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(entry), 'utf8');
    fs.renameSync(tmp, metaPathFor(videoId));
  } catch (_) { /* non bloquant */ }
}

// Point d'entrée public : renvoie les métadonnées enrichies (cache disque
// prioritaire, génération une fois sinon).
function fetchMetaEnriched(videoId) {
  const cached = readMetaCache(videoId);
  if (cached) {
    if (cached.error) {
      const e = new Error(cached.message);
      e.code = cached.code || 'extract';
      return Promise.reject(e);
    }
    return Promise.resolve(cached);
  }
  if (metaFetching.has(videoId)) return metaFetching.get(videoId);

  const p = metaQueue.then(() => runMetaExtract(videoId));
  metaQueue = p.catch(() => {});
  metaFetching.set(videoId, p);
  p.finally(() => metaFetching.delete(videoId)).catch(() => {});
  return p;
}

// Un seul essai de génération : oEmbed (rapide) + yt-dlp --skip-download
// pour views/uploadDate/description. NE télécharge PAS l'audio.
function runMetaExtract(videoId) {
  const result = {};
  // 1) oEmbed : title / uploader / thumbnail (~0,15 s, sans clé).
  return fetchMeta(videoId)
    .then((meta) => {
      result.title = meta.title;
      result.uploader = meta.uploader;
      result.thumbnailUrl = meta.thumbnailUrl;
      return runMetaYtdlp(videoId);
    })
    .then((yt) => {
      result.views = yt.views;
      result.uploadDate = yt.uploadDate;
      result.duration = yt.duration;
      result.description = yt.description;
      result.id = videoId;
      result.fetchedAt = Date.now();
      writeMetaCache(videoId, result);
      return result;
    })
    .catch((err) => {
      // Négatif caché 30 min.
      writeMetaCache(videoId, {
        ok: false, message: err.message || 'Métadonnées indisponibles.',
        code: err.code || 'extract', fetchedAt: Date.now(),
      });
      throw err;
    });
}

// yt-dlp --skip-download --print view_count|upload_date|duration|description.
// Avec cookies navigateur, retry sans cookies si l'extraction des cookies
// échoue (même logique qu'extractAudio). Résout { views, uploadDate,
// duration, description } (valeurs par défaut si champ absent).
function runMetaYtdlp(videoId) {
  const attempt = (withCookies) => new Promise((resolve, reject) => {
    const watchUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId);
    const args = [
      '--skip-download',
      '--no-warnings',
      '--no-playlist',
      '--no-cache-dir',
      '--print', '%(view_count)s\u0001%(upload_date)s\u0001%(duration)s',
      '--print', 'description',
      watchUrl,
    ];
    if (withCookies && YTDLP_COOKIES_BROWSER && YTDLP_COOKIES_BROWSER !== 'none') {
      args.splice(0, 0, '--cookies-from-browser', YTDLP_COOKIES_BROWSER);
    }
    const opts = { maxBuffer: 2 * 1024 * 1024, timeout: META_TIMEOUT_MS };
    execFile(YTDLP_BIN, args, opts, (err, stdout, stderr) => {
      const out = String(stdout || '');
      if (err && RE_ANTIBOT.test(err.message + '\n' + out)) {
        const e = new Error('YouTube exige une vérification anti-bot.');
        e.code = 'antibot';
        return reject(e);
      }
      if (err && /\bHTTP Error 429\b|too many requests/i.test(String(stderr || '') + err.message)) {
        const e = new Error('YouTube limite les requêtes de métadonnées.');
        e.code = 'rate-limited';
        return reject(e);
      }
      if (err) {
        // Erreur d'extraction des cookies → on retente sans cookies.
        if (RE_COOKIES_ERR.test(err.message || '')) return reject({ retryWithoutCookies: true });
        const e = new Error('yt-dlp métadonnées a échoué.');
        e.code = 'extract';
        return reject(e);
      }
      const lines = out.split('\n').map((s) => s.trim());
      // 1re ligne : view_count \x01 upload_date \x01 duration
      const head = (lines.shift() || '').split('\u0001');
      const views = (/^\d+$/.test(head[0] || '')) ? Number(head[0]) : 0;
      const uploadDate = /^\d{8}$/.test(head[1] || '')
        ? head[1].slice(0, 4) + '-' + head[1].slice(4, 6) + '-' + head[1].slice(6, 8)
        : '';
      const duration = (/^\d+$/.test(head[2] || '')) ? Number(head[2]) : 0;
      const description = lines.join('\n').trim();
      resolve({ views, uploadDate, duration, description });
    });
  });

  return attempt(true).catch((err) => {
    if (err && err.retryWithoutCookies) return attempt(false);
    throw err;
  });
}

// ===== Enrichissement du MP3 : commentaire JSON (id/title/uploader/duration/uploadDate) =====
//
// L'utilisateur veut les infos du popup DANS le fichier MP3, dans la limite
// de ~3 ko. Les champs ID3 natifs (title/artist/date/description) sont déjà
// écrits par yt-dlp --embed-metadata, et la pochette YouTube est embarquée
// en APIC par embedThumbnail (AVANT cette étape). On ajoute ici UN
// commentaire JSON compact avec ce qui n'a pas de frame ID3 standard : id
// vidéo, uploader, durée, date de publication ISO. Le nombre de vues n'est
// PAS embarqué (inutile dans un fichier audio).
//
// ⚠ POCHETTE (APIC) : elle est CONSERVÉE telle quelle. On ne fait PAS
// repasser le fichier par ffmpeg pour tagger (ffmpeg -map 0:a droperait la
// frame APIC) : on réécrit le tag ID3 en binaire (parseId3v2 +
// setCommentJson) en ne supprimant que les anciens commentaires COMM, sans
// jamais toucher aux autres frames ni à l'audio (ré-encodage zéro).
//
// Idempotent : hasMetaStamp → skip.
function embedPopupMeta(mp3Path, videoId) {
  return new Promise((resolve) => {
    if (hasMetaStamp(mp3Path)) { resolve(); return; } // déjà enrichi, skip
    fetchMetaEnriched(videoId)
      .then((meta) => {
        let payload = JSON.stringify({
          id: videoId,
          title: String(meta.title || '').slice(0, 500),
          uploader: String(meta.uploader || '').slice(0, 500),
          duration: Number(meta.duration) || 0,
          uploadDate: meta.uploadDate || '',
        });
        // Réduire les champs tout en conservant un JSON valide et <= 3 ko.
        if (Buffer.byteLength(payload, 'utf8') > 3072) {
          const compact = JSON.parse(payload);
          compact.title = String(compact.title || '').slice(0, 240);
          compact.uploader = String(compact.uploader || '').slice(0, 240);
          payload = JSON.stringify(compact);
        }
        return 'YTWM:' + payload; // préfixe détectable (stamp) : description COMM = YTWM
      })
      .then((stamped) => setCommentJson(mp3Path, stamped))
      .catch((err) => {
        console.warn('[server] Métadonnées popup non embarquées (' + videoId + ') :', err.message || err);
        try { fs.unlinkSync(mp3Path + '.meta.mp3'); } catch (_) {}
      })
      .finally(() => resolve());
  });
}

module.exports = {
  fetchMeta, readMetaCache, writeMetaCache, fetchMetaEnriched, runMetaExtract, runMetaYtdlp,
  embedPopupMeta, metaFetching,
};
