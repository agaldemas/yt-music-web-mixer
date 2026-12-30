/* English summary: Define server paths, limits, capabilities, and shared configuration state. */
/* server/config.js — Configuration et état partagé du serveur
 *
 * Regroupe ce que tous les modules ont besoin de connaître : chemins de
 * cache, binaires externes, délais, expressions régulières de détection
 * et les deux valeurs réellement MUTABLES du serveur :
 *
 *   - `limits`  : réglages modifiables à chaud via POST /api/config
 *   - `caps`    : disponibilité de ffmpeg / yt-dlp, sondée au démarrage
 *
 * Les valeurs mutables vivent dans des objets (et non dans des `let`
 * exportés) : un module qui importe `limits` voit toujours l'objet courant,
 * même après réassignation d'un champ.
 */

'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT) || 5400;

// Écoute par défaut sur toutes les interfaces IPv4 pour que l'app soit
// joignable depuis un autre appareil du réseau local (téléphone, tablette).
const HOST = process.env.HOST || '0.0.0.0';

const CACHE_DIR = path.join(ROOT, 'cache', 'audio');
const META_DIR = path.join(ROOT, 'cache', 'meta');
try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (_) {}
try { fs.mkdirSync(META_DIR, { recursive: true }); } catch (_) {}

const YTDLP_BIN = process.env.YTDLP_BIN || 'yt-dlp';
const YTDLP_VERSION_TIMEOUT_MS = 60000;
const FFMPEG_TIMEOUT_MS = 60000;

const CACHE_MAX_BYTES = Math.max(1024 * 1024, Number(process.env.CACHE_MAX_BYTES) || 2 * 1024 * 1024 * 1024);
const CACHE_MAX_ENTRIES = Math.max(1, Number(process.env.CACHE_MAX_ENTRIES) || 100);
const EXTRACT_CONCURRENCY = Math.max(1, Number(process.env.EXTRACT_CONCURRENCY) || 2);
const EXTRACT_MAX_PENDING = Math.max(1, Number(process.env.EXTRACT_MAX_PENDING) || 16);

const LOCAL_TOKEN = crypto.randomBytes(32).toString('hex');

// Détecte le blocage anti-bot YouTube dans la sortie yt-dlp.
const RE_ANTIBOT = /sign in to confirm|not a bot|botguard|po[-_]?token/i;
const RE_VIDEOID = /^[a-zA-Z0-9_-]{6,15}$/;

// Cookies navigateur : certaines vidéos YouTube exigent une session
// (playability LOGIN_REQUIRED) même avec le client VISIONOS de la nightly.
// yt-dlp lit les cookies du navigateur indiqué. Défaut : aucun.
//   ex : YTDLP_COOKIES_BROWSER=safari  (ou chrome, firefox, edge, brave…)
const YTDLP_COOKIES_BROWSER = process.env.YTDLP_COOKIES_BROWSER || 'none';

// Échec d'extraction des cookies NAVIGATEUR (Chrome fermé, trousseau bloqué,
// base verrouillée…) — distinct de l'anti-bot vidéo. Dans ce cas on retente
// l'extraction SANS --cookies-from-browser (certaines vidéos passent quand même).
const RE_COOKIES_ERR = /unable to (extract|retrieve|read).*cookie|could not find.*cookie|failed to decrypt|keyring|keychain|trousseau|not found in (chrome|safari|firefox|edge|brave|opera|arc)/i;

// Cache des métadonnées enrichies : TTL succès 24 h, échec 30 min.
const META_OK_TTL_MS = 24 * 3600 * 1000;
const META_ERR_TTL_MS = 30 * 60 * 1000;
const META_TIMEOUT_MS = 25000;

// Cache des descriptions : mêmes règles que les métadonnées.
const DESC_OK_TTL_MS = 24 * 3600 * 1000;
const DESC_ERR_TTL_MS = 30 * 60 * 1000;
const DESC_TIMEOUT_MS = 25000;

// Chapitres d'une compilation : une seule valeur de plafond pour la route,
// le store de playlist et l'écriture ID3 (CHAP/CTOC).
const CHAPTERS_MAX = 500;
const CHAPTERS_OK_TTL_MS = 24 * 3600 * 1000;
const CHAPTERS_ERR_TTL_MS = 30 * 60 * 1000;
const CHAPTERS_TIMEOUT_MS = 30000;

// Préchargement des métadonnées (tâche de fond, rate-limitée).
const PREFETCH_ENABLED = process.env.PREFETCH_ENABLED !== '0';
const PREFETCH_RPM = Math.min(60, Math.max(1, Math.floor(Number(process.env.PREFETCH_MAX_PER_MIN) || 5)));
const PREFETCH_GAP_MS = Math.ceil(60000 / PREFETCH_RPM);
// Plafond de travail en cours, PAS une limite de lot : un POST /api/prefetch
// accepte n'importe quelle taille, le surplus est simplement chauffé plus tard.
const PREFETCH_MAX_QUEUE = 40;

// Réglages modifiables à chaud (POST /api/config).
const limits = {
  // 0 = aucune limite (défaut) : une piste longue se décode simplement plus
  // lentement. Mettre une valeur ne sert qu'à protéger une machine fragile.
  maxTrackDurationSec: Math.max(0, Number(process.env.MAX_TRACK_DURATION_SEC) || 0),
  ytdlpBinTimeoutMs: Math.max(10000, Number(process.env.YTDLP_BIN_TIMEOUT_MS) || 600000), // 10 min
  scratchMaxDurationSec: Math.max(60, Number(process.env.SCRATCH_MAX_DURATION_SEC) || 600), // 10 min
  // Dossier musique servi en lecture seule (GET /api/library/file). Vide =
  // détection automatique parmi les volumes montés (playlist.json, puis
  // présence d'audio) — voir server/library.js.
  musicRoot: process.env.MUSIC_ROOT || '',
};

// Disponibilité réelle des binaires : null = pas encore sondé, puis
// false ou la version détectée (string).
const caps = {
  ffmpeg: null,
  ytdlp: null,
};

module.exports = {
  ROOT, PORT, HOST,
  CACHE_DIR, META_DIR,
  YTDLP_BIN, YTDLP_VERSION_TIMEOUT_MS, FFMPEG_TIMEOUT_MS,
  CACHE_MAX_BYTES, CACHE_MAX_ENTRIES,
  EXTRACT_CONCURRENCY, EXTRACT_MAX_PENDING,
  LOCAL_TOKEN,
  RE_ANTIBOT, RE_VIDEOID, RE_COOKIES_ERR,
  YTDLP_COOKIES_BROWSER,
  META_OK_TTL_MS, META_ERR_TTL_MS, META_TIMEOUT_MS,
  DESC_OK_TTL_MS, DESC_ERR_TTL_MS, DESC_TIMEOUT_MS,
  CHAPTERS_MAX, CHAPTERS_OK_TTL_MS, CHAPTERS_ERR_TTL_MS, CHAPTERS_TIMEOUT_MS,
  PREFETCH_ENABLED, PREFETCH_RPM, PREFETCH_GAP_MS, PREFETCH_MAX_QUEUE,
  limits,
  caps,
};
