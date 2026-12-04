/* server/server.js — Serveur local du mixer (Express)
 *
 * Sert le frontend en statique + les routes API du mode DJ.
 *
 * PRINCIPE : l'audio YouTube est téléchargé UNE FOIS par morceau via
 * `yt-dlp -x` (qui gère lui-même le contournement des verrous YouTube),
 * extrait en MP3 par ffmpeg, puis CACHÉ sur disque. Les chargements
 * suivants resservent le fichier → instantané. Plus de relais CDN fragile.
 *
 * Routes :
 *   GET /api/health       → { ffmpeg, cache:"disk" }. Pas de yt-dlp ici.
 *   GET /api/streams/:id  → métadonnées (titre, vignette, auteur) via
 *                           oEmbed YouTube. Rapide (~0,15 s). PAS de yt-dlp.
 *   GET /api/meta/:id     → métadonnées enrichies (vues, date ISO, durée).
 *   GET /api/audio/:id    → sert le MP3 (extraction au 1er appel).
 *   GET /api/download/:id → comme /api/audio mais en téléchargement.
 *   GET /api/description/:id → description seule (cache 24 h).
 *
 * Ce fichier ne garde que le montage Express et les routes. La mécanique
 * est répartie dans des modules voisins :
 *
 *   config.js               constantes, chemins, `limits` (mutable), `caps`
 *   queues.js               extractQueue + cacheManager (singletons)
 *   media.js                ffmpeg, ID3v2, extensions, découpe, loop stamp
 *   youtube-meta.js         oEmbed + yt-dlp métadonnées + cache disque
 *   youtube-description.js  description + cache mémoire
 *   prefetch.js             préchargement des métadonnées (tâche de fond)
 *   extract.js              extraction audio, progression, dédup
 *   messages.js             file FIFO des messages DJ inter-fenêtres
 *   soundcloud.js           source SoundCloud
 *
 * Dépendances : express (npm), yt-dlp + ffmpeg (binaires système).
 *   yt-dlp ≥ nightly 2026.08.18 requis (la stable 2026.07.04 est cassée).
 *   Sans yt-dlp → l'app bascule sur Piped/IFrame.
 *   Sans ffmpeg → yt-dlp -x échoue → 502 sur /api/audio.
 *
 * Cache : ./cache/audio/<videoId>.mp3 et ./cache/meta/<videoId>.json
 * (au .gitignore). Persistant.
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');
const { createMessageStore } = require('./messages');
const { createSoundCloud, RE_SOUND_CLOUD_ID, PREVIEW_BATCH_MAX } = require('./soundcloud');
const buildMp3Filename = require('../js/mp3-filename');

const config = require('./config');
const { extractQueue, cacheManager } = require('./queues');
const { mimeForExt, extOf, cutAudioSegment, buildLoopStamp, setCommentJson } = require('./media');
const { fetchMeta, readMetaCache, fetchMetaEnriched } = require('./youtube-meta');
const { fetchVideoDescription } = require('./youtube-description');
const { schedulePrefetch, isPrefetchRunning, prefetchPending } = require('./prefetch');
const { extractAudio, getExtractProgress, extracting, hasCached, cachePathFor } = require('./extract');

const {
  ROOT, PORT, HOST, YTDLP_BIN, YTDLP_VERSION_TIMEOUT_MS, FFMPEG_TIMEOUT_MS,
  RE_VIDEOID, YTDLP_COOKIES_BROWSER, LOCAL_TOKEN,
  PREFETCH_ENABLED, PREFETCH_RPM, PREFETCH_BATCH_MAX,
  limits, caps,
} = config;

let express;
try {
  express = require('express');
} catch (_) {
  console.error('\n[ERREUR] Module "express" introuvable. Lancez :  npm install\n');
  process.exit(1);
}

let httpServer = null;

const SC_PREFETCH_FLAGS = process.env.SC_PREFETCH_FLAGS === '1';
const soundcloud = createSoundCloud({ queue: extractQueue, bin: YTDLP_BIN,
  searchBin: process.env.SC_SEARCH_YTDLP_BIN || YTDLP_BIN,
  maxDuration: () => limits.maxTrackDurationSec, extractionTimeout: () => limits.ytdlpBinTimeoutMs,
  canPrefetch: () => {
    const { active, pending } = extractQueue.stats();
    return !active && !pending && !isPrefetchRunning() && !prefetchPending();
  },
});

// Adresse source autorisée : loopback, LAN privé (RFC1918), lien-local ou ULA.
// L'écoute reste sur 0.0.0.0 pour le téléphone du salon, mais rien hors du
// réseau domestique ne peut parler au serveur.
function isPrivateAddress(ip) {
  if (!ip) return false;
  let addr = String(ip).trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  if (mapped) addr = mapped[1];
  addr = addr.replace(/%.*$/, ''); // zone id IPv6 (fe80::1%en0)
  if (addr === '::1') return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr)) {
    const parts = addr.split('.').map(Number);
    if (parts.some(n => n > 255)) return false;
    const [a, b] = parts;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true; // lien-local IPv4
    return false;
  }
  const low = addr.toLowerCase();
  if (low.startsWith('fe80') || low.startsWith('fec0')) return true; // lien-local IPv6
  if (/^f[cd][0-9a-f]{0,2}:/.test(low)) return true; // ULA fc00::/7
  return false;
}

// ===== App Express =====
function createApp() {
const app = express();
app.disable('x-powered-by');

// Messages DJ inter-fenêtres : file FIFO en mémoire, diffusée en SSE.
const msgStore = createMessageStore();
const msgStreams = new Set();

function broadcastMessages() {
  const snapshot = msgStore.list();
  const payload = 'event: update\ndata: '
    + JSON.stringify({ head: snapshot.head, pending: snapshot.pending }) + '\n\n';
  for (const stream of msgStreams) {
    try { stream.write(payload); } catch (_) { msgStreams.delete(stream); }
  }
}

// Accès restreint aux appareils du réseau local (plus de filtrage Host :
// l'IP littérale du Mac n'est pas localhost et doit passer).
app.use(function restrictToPrivateNetwork(req, res, next) {
  const remote = (req.socket && (req.socket.remoteAddress || req.socket.remoteIPv6)) || '';
  if (isPrivateAddress(remote)) return next();
  res.status(403).json({ error: 'Accès réservé au réseau local privé.', code: 'private-network-only' });
});

// Backend same-origin, protégé par un jeton de session gardé en mémoire.
function requireLocalToken(req, res, next) {
  // Le flux SSE ne peut pas porter d'en-tête (contrainte EventSource) :
  // il se protège lui-même via ?t=<jeton>, comparé dans sa route.
  if (req.path === '/health' || req.path === '/ready' || req.path === '/session'
      || req.path === '/msg/events') return next();
  if (req.get('X-Local-Token') !== LOCAL_TOKEN) {
    return res.status(403).json({ error: 'Accès local non autorisé.', code: 'local-auth-required' });
  }
  next();
}
app.use('/api', requireLocalToken);

app.use(function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "base-uri 'self'", "object-src 'none'",
    "script-src 'self' https://www.youtube.com https://s.ytimg.com https://w.soundcloud.com", "style-src 'self' 'unsafe-inline'",
    // Tone.js (séquenceur) crée un Worker interne pour son horloge via blob: URL.
    // worker-src hérite de script-src par défaut, on l'autorise explicitement.
    "worker-src 'self' blob:",
    "img-src 'self' data: blob: https://*.ytimg.com https://*.googleusercontent.com https://*.private.coffee https://i1.sndcdn.com",
    "media-src 'self' blob: https:", "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://w.soundcloud.com",
    // googleapis : recherche via l'API YouTube Data v3 quand l'utilisateur a
    // saisi sa clé dans les Paramètres (appel direct navigateur, CORS OK).
    "connect-src 'self' blob: data: https://www.youtube.com https://www.googleapis.com https://*.private.coffee", "form-action 'self'"
  ].join('; '));
  next();
});

// ===== Logging des requêtes (console) =====
app.use(function (req, res, next) {
  var t0 = Date.now();
  res.on('finish', function () {
    if (req.path === '/favicon.ico') return;
    var ms = Date.now() - t0;
    var tag = (req.path.indexOf('/api/') === 0) ? 'API ' : 'HTTP';
    console.log(tag + ' ' + req.method + ' ' + res.statusCode
      + '  ' + String(ms).padStart(5) + 'ms  ' + req.originalUrl);
  });
  next();
});

// --- GET /api/health ---
// État du serveur. PAS de yt-dlp ici (son --version met ~8s et bloquerait).
// yt-dlp sera testé au 1er /api/audio/:id — s'il manque, le client verra un 502.
app.get('/api/session', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token: LOCAL_TOKEN });
});

// --- Messages DJ inter-fenêtres ---
// File FIFO en mémoire : seul le plus ancien message est prenable, et une
// seule fenêtre peut le charger (arbitrage serveur). Aucune persistance.
app.get('/api/msg/list', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const snapshot = msgStore.list();
  res.json({ ok: true, head: snapshot.head, pending: snapshot.pending });
});

app.post('/api/msg/send', express.json({ limit: '8kb' }), (req, res) => {
  try {
    const message = msgStore.add(req.body || {});
    broadcastMessages();
    res.json({ ok: true, message });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
  }
});

app.post('/api/msg/claim', express.json({ limit: '2kb' }), (req, res) => {
  try {
    const result = msgStore.claim((req.body || {}).id, req.get('X-Msg-Client') || '', (req.body || {}).deck);
    broadcastMessages();
    res.json({ ok: true, next: result.next });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid', by: err.by });
  }
});

app.post('/api/msg/expire', express.json({ limit: '2kb' }), (req, res) => {
  try {
    const result = msgStore.expire((req.body || {}).id);
    broadcastMessages();
    res.json({ ok: true, next: result.next });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
  }
});

// EventSource ne peut pas poser d'en-tête : le jeton passe en query.
app.get('/api/msg/events', (req, res) => {
  if (req.query.t !== LOCAL_TOKEN) {
    return res.status(403).json({ ok: false, error: 'Accès local non autorisé.' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const snapshot = msgStore.list();
  res.write('event: update\ndata: '
    + JSON.stringify({ head: snapshot.head, pending: snapshot.pending }) + '\n\n');
  msgStreams.add(res);
  const ping = setInterval(() => {
    try { res.write('event: ping\ndata: {}\n\n'); } catch (_) { /* client parti */ }
  }, 25000);
  req.on('close', () => {
    clearInterval(ping);
    msgStreams.delete(res);
  });
});

function capabilitySnapshot() {
  const audio = !!caps.ffmpeg && !!caps.ytdlp;
  return {
    ok: true, ready: audio, port: PORT, host: HOST,
    capabilities: { metadata: true, audio, scPreviewBatch: SC_PREFETCH_FLAGS ? PREVIEW_BATCH_MAX : 0 },
    dependencies: {
      ytDlp: !!caps.ytdlp, ytDlpVersion: typeof caps.ytdlp === 'string' ? caps.ytdlp : null,
      ffmpeg: !!caps.ffmpeg, ffmpegVersion: typeof caps.ffmpeg === 'string' ? caps.ffmpeg : null,
    },
    queue: extractQueue.stats(),
    prefetch: { enabled: PREFETCH_ENABLED, pending: prefetchPending(), running: isPrefetchRunning(), maxPerMinute: PREFETCH_RPM },
  };
}

app.get('/api/health', async (req, res) => {
  const snapshot = capabilitySnapshot();
  snapshot.cache = Object.assign({ kind: 'disk' }, await cacheManager.stats());
  res.json(snapshot);
});

app.get('/api/ready', (req, res) => {
  const snapshot = capabilitySnapshot();
  res.status(snapshot.ready ? 200 : 503).json(snapshot);
});

app.get('/api/progress/:id', (req, res) => {
  const id = req.params.id;
  if (!RE_VIDEOID.test(id)) return res.status(400).json({ error: 'videoId invalide.' });
  const p = getExtractProgress(id);
  res.json({ videoId: id, progress: p });
});

app.get('/api/config', (req, res) => {
  res.json({
    maxTrackDurationSec: limits.maxTrackDurationSec,
    ytdlpBinTimeoutMs: limits.ytdlpBinTimeoutMs,
    scratchMaxDurationSec: limits.scratchMaxDurationSec,
    cookiesBrowser: YTDLP_COOKIES_BROWSER
  });
});

app.post('/api/config', express.json(), (req, res) => {
  const body = req.body || {};
  if (typeof body.maxTrackDurationSec === 'number') {
    limits.maxTrackDurationSec = Math.max(60, Math.min(86400, body.maxTrackDurationSec));
  }
  if (typeof body.ytdlpBinTimeoutMs === 'number') {
    limits.ytdlpBinTimeoutMs = Math.max(10000, Math.min(3600000, body.ytdlpBinTimeoutMs));
  }
  if (typeof body.scratchMaxDurationSec === 'number') {
    limits.scratchMaxDurationSec = Math.max(60, Math.min(7200, body.scratchMaxDurationSec));
  }
  res.json({
    ok: true,
    maxTrackDurationSec: limits.maxTrackDurationSec,
    ytdlpBinTimeoutMs: limits.ytdlpBinTimeoutMs,
    scratchMaxDurationSec: limits.scratchMaxDurationSec
  });
});

// --- GET /api/streams/:id ---
// Métadonnées via oEmbed (PAS de yt-dlp). ~0,15 s, ne bloque pas l'app.
// Renvoie un JSON compatible Piped pour le frontend (audioStreams[].url = /api/audio/:id).
app.get('/api/streams/:id', async (req, res) => {
  const id = req.params.id;
  if (!RE_VIDEOID.test(id)) return res.status(400).json({ error: 'videoId invalide.' });

  try {
    const meta = await fetchMeta(id);

    let enriched = readMetaCache(id) || {};
    if (enriched.error) enriched = {};
    if (!enriched.id) void fetchMetaEnriched(id).catch(() => {});

    res.json({
      title: meta.title,
      duration: Number(enriched.duration) || Number(meta.duration) || 0,
      thumbnailUrl: meta.thumbnailUrl,
      uploader: meta.uploader,
      proxyUrl: '',
      views: enriched.views || 0,
      uploadDate: enriched.uploadDate || '',
      description: enriched.description || '',
      audioAvailable: !!(caps.ffmpeg && caps.ytdlp),
      audioStreams: (caps.ffmpeg && caps.ytdlp) ? [
        { url: '/api/audio/' + id, format: 'MP3', bitrate: 96, mimeType: 'audio/mpeg', videoOnly: false },
      ] : [],
      videoStreams: [],
    });
  } catch (err) {
    const code = err.code === 'notfound' ? 404 : 502;
    console.error('[api] ✗ /api/streams/' + id + ' → HTTP ' + code + ' (' + (err.code || 'extract') + ') : ' + err.message);
    if (err.code === 'notfound') return res.status(404).json({ error: err.message, code: 'notfound' });
    return res.status(502).json({ error: err.message || 'Extraction échouée.', code: err.code || 'extract' });
  }
});

// --- GET /api/description/:id ---
// Description YouTube complète (celle du "more"/détails) via yt-dlp
// --skip-download --print description. Cache 24 h. Utilisée par le popup
// hover des résultats de recherche. Same-origin → fiable (Piped ne l'est pas).
app.get('/api/description/:id', async (req, res) => {
  const id = req.params.id;
  if (!RE_VIDEOID.test(id)) return res.status(400).json({ error: 'videoId invalide.' });

  try {
    const desc = await fetchVideoDescription(id);
    res.json({ id: id, description: desc });
  } catch (err) {
    // Silencieux : les échecs de description sont fréquents et bénins
    // (vidéo sans description, anti-bot occasionnel) — inutile de les
    // logguer. Le client affiche juste "pas de description".
    const code = err.code === 'antibot' ? 451 : 502;
    if (!res.headersSent) {
      res.status(code).json({ error: err.message || 'Description indisponible.', isAntiBot: err.code === 'antibot', code: err.code || 'extract' });
    }
  }
});

// Métadonnées légères pour l'IFrame : aucun appel à yt-dlp.
app.get('/api/video-info/:id', async (req, res) => {
  const id = req.params.id;
  if (!RE_VIDEOID.test(id)) return res.status(400).json({ error: 'videoId invalide.' });
  try {
    const cached = readMetaCache(id);
    const info = cached && cached.title ? cached : await fetchMeta(id);
    res.json({ title: info.title, uploader: info.uploader, thumbnailUrl: info.thumbnailUrl });
  } catch (err) {
    res.status(err.code === 'rate-limited' ? 429 : 404).json({ error: 'Titre indisponible.' });
  }
});

// --- GET /api/meta/:id ---
// Métadonnées enrichies (vues, date ISO, durée, uploader, description) —
// source unique de vérité, cache disque : 1re génération via oEmbed +
// yt-dlp --skip-download (léger, ~2-10 s), ensuite lecture disque directe,
// ZÉRO requête upstream. TTL 24 h. Utilisée par le popup et par
// l'enrichissement du MP3 (embedPopupMeta).
app.get('/api/meta/:id', async (req, res) => {
  const id = req.params.id;
  if (!RE_VIDEOID.test(id)) return res.status(400).json({ error: 'videoId invalide.' });

  try {
    const meta = await fetchMetaEnriched(id);
    res.json(meta);
  } catch (err) {
    const code = err.code === 'notfound' ? 404 : (err.code === 'antibot' ? 451 : 502);
    console.error('[api] ✗ /api/meta/' + id + ' → HTTP ' + code + ' (' + (err.code || 'extract') + ') : ' + err.message);
    if (!res.headersSent) {
      res.status(code).json({ error: err.message || 'Métadonnées indisponibles.', isAntiBot: err.code === 'antibot', code: err.code || 'extract' });
    }
  }
});

// --- POST /api/prefetch ---
// Prépare en tâche de fond les métadonnées (description, vues, date) des
// résultats d'une recherche. Réponse immédiate (202) : le client ne bloque
// jamais dessus. Le worker est sérialisé et rate-limité (cf. prefetch.js).
app.post('/api/prefetch', express.json({ limit: '8kb' }), (req, res) => {
  const body = req.body || {};
  const ids = body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > PREFETCH_BATCH_MAX
    || ids.some(id => typeof id !== 'string' || !RE_VIDEOID.test(id))) {
    return res.status(400).json({ error: 'Lot invalide : 1 à 20 identifiants vidéo attendus.' });
  }
  res.status(202).json({ queued: schedulePrefetch(ids) });
});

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
  const pending = extractQueue.add(() => soundcloud.extract(id, file))
    .then(() => cacheManager.prune([file])).then(() => file)
    .finally(() => extracting.delete(key));
  extracting.set(key, pending);
  return pending;
}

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

app.post('/api/sc/prefetch-flags', express.json({ limit: '2kb' }), async (req, res) => {
  if (!SC_PREFETCH_FLAGS) return res.json({ previewOnly: [] });
  try { res.json({ previewOnly: await soundcloud.previewFlags(req.body?.ids) }); }
  catch (err) { sendSoundCloudError(res, err); }
});

app.get('/api/sc/search', async (req, res) => {
  soundcloud.cancelPreviewChecks();
  try { res.json(await soundcloud.search(req.query.q, req.query.page)); }
  catch (err) { sendSoundCloudError(res, err); }
});
app.get('/api/sc/resolve', async (req, res) => {
  soundcloud.cancelPreviewChecks();
  try { res.json({ track: await soundcloud.resolve(req.query.url) }); }
  catch (err) { sendSoundCloudError(res, err); }
});
app.get('/api/sc/streams/:id', async (req, res) => {
  soundcloud.cancelPreviewChecks();
  const id = req.params.id;
  if (!RE_SOUND_CLOUD_ID.test(id)) return res.status(400).json({ error: 'Identifiant SoundCloud invalide.' });
  try {
    const track = await soundcloud.resolve(id);
    res.json({ ...track, audioStreams: [{ url: '/api/audio/' + id + '?src=sc', format: 'MP3', mimeType: 'audio/mpeg' }] });
  } catch (err) { sendSoundCloudError(res, err); }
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
// Découpe à la volée une tranche de 3 minutes (180s) centrée sur le point de lecture
// (`?t=secondes`) pour permettre un décodage PCM instantané et ultra-léger (< 40 Mo de RAM)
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

function canDownloadMp3(id) {
  return !extracting.has(id) && hasCached(id);
}

// Route dédiée : une ancienne version du serveur traite HEAD /api/download
// comme GET et lancerait une extraction si le fichier était absent.
app.head('/api/download-ready/:id', (req, res) => {
  const audio = audioRequest(req);
  if (!audio) return res.status(400).end();
  res.setHeader('Cache-Control', 'no-store');
  // Un MP3 absent ou en cours d’extraction n’est pas une erreur HTTP.
  res.status(canDownloadMp3(audio.key) ? 200 : 204).end();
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

  // --- Copie intégrale : comportement historique, inchangé ---
  if (!wantsCut) {
    res.attachment(buildMp3Filename(meta && meta.title, meta && meta.uploader, id));
    res.sendFile(sourcePath, function (err) {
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

// --- Frontend statique allowlisté ---
app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
app.get('/sequencer', (req, res) => res.sendFile(path.join(ROOT, 'sequencer.html')));
app.get('/sequencer.html', (req, res) => res.sendFile(path.join(ROOT, 'sequencer.html')));
app.get('/test-progress', (req, res) => res.sendFile(path.join(ROOT, 'tests', 'test-progress.html')));
app.use('/css', express.static(path.join(ROOT, 'css')));
app.use('/js', express.static(path.join(ROOT, 'js')));
app.use('/assets', express.static(path.join(ROOT, 'assets')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(ROOT, 'favicon.ico')));
app.get('/audio-file.png', (req, res) => res.sendFile(path.join(ROOT, 'audio-file.png')));
// Asset de la batterie vue du dessus (séquenceur)
app.get('/battery-set-above.jpeg', (req, res) => res.sendFile(path.join(ROOT, 'battery-set-above.jpeg')));
app.use((req, res) => res.sendStatus(404));


  return app;
}



// ===== Démarrage =====
// Le diagnostic de démarrage vérifie les deux binaires en parallèle.
// La version standalone de yt-dlp peut mettre plus de 10 s à répondre.
function checkExecutable(bin, args, timeout) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeout }, (err, stdout) => {
      if (err) {
        const reason = err.code === 'ENOENT' ? 'introuvable'
          : err.killed ? 'délai dépassé (' + timeout / 1000 + ' s)'
          : 'échec (' + (err.code ?? err.signal ?? 'inconnu') + ')';
        console.warn('[démarrage] ' + path.basename(bin) + ' : ' + reason);
        return resolve(false);
      }
      const text = String(stdout || '').trim();
      const m = /(?:version\s+)?(\S+)/i.exec(text);
      resolve(m ? m[1] : true);
    });
  });
}
function checkFfmpeg() { return checkExecutable('ffmpeg', ['-version'], FFMPEG_TIMEOUT_MS); }
function checkYtdlp() { return checkExecutable(YTDLP_BIN, ['--version'], YTDLP_VERSION_TIMEOUT_MS); }

async function startServer() {
  const values = await Promise.all([checkFfmpeg(), checkYtdlp()]);
  caps.ffmpeg = values[0];
  caps.ytdlp = values[1];
  const app = createApp();
  await cacheManager.cleanupTemps().catch(() => {});
  return new Promise((resolve, reject) => {
    httpServer = app.listen(PORT, HOST, () => {
      // Adresses réellement utilisables : 0.0.0.0 n'est pas une URL.
      const lanUrls = [];
      if (HOST === '0.0.0.0') {
        const nets = require('os').networkInterfaces();
        for (const name of Object.keys(nets)) {
          for (const net of nets[name] || []) {
            if (net.family === 'IPv4' && !net.internal) lanUrls.push('http://' + net.address + ':' + PORT);
          }
        }
      }
      console.log('');
      console.log('  YT Music Web Mixer — serveur local');
      console.log('  → http://127.0.0.1:' + PORT);
      for (const u of lanUrls) console.log('  → ' + u + '  (depuis un autre appareil du réseau)');
      if (!lanUrls.length && HOST !== '0.0.0.0') console.log('  → http://' + HOST + ':' + PORT);
      console.log('');
      if (caps.ffmpeg) console.log('  ✓ ffmpeg détecté — extraction audio active.');
      else console.log('  ⚠ ffmpeg INTROUVABLE — le mode DJ local est désactivé.');
      console.log('  Cache audio : ' + config.CACHE_DIR);
      console.log('  Cookies navigateur : ' + (YTDLP_COOKIES_BROWSER === 'none' ? 'désactivés (défaut sûr)' : YTDLP_COOKIES_BROWSER));
      console.log('  yt-dlp : ' + (caps.ytdlp ? 'détecté' : 'indisponible') + '.');
      console.log('  Limite piste DJ : ' + Math.round(limits.maxTrackDurationSec / 60) + ' min.');
      console.log('  Ctrl+C pour arrêter.');
      console.log('');
      resolve(httpServer);
    });
    httpServer.once('error', reject);
  });
}

let handlersInstalled = false;
function installProcessHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on('unhandledRejection', (reason) => {
    console.error('[server] ✗ unhandledRejection :', reason instanceof Error ? reason.stack : String(reason));
  });
  process.on('uncaughtException', (err) => {
    console.error('[server] ✗ uncaughtException :', err && err.stack ? err.stack : String(err));
    if (httpServer) {
      httpServer.close(() => process.exit(1));
      setTimeout(() => process.exit(1), 5000).unref();
    } else process.exit(1);
  });
}

if (require.main === module) {
  installProcessHandlers();
  startServer().catch((err) => {
    console.error('[server] démarrage impossible :', err && err.stack ? err.stack : String(err));
    process.exitCode = 1;
  });
}

module.exports = { createApp, startServer, isPrivateAddress };
