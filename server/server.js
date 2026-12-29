/* English summary: Create the Express application, mount its routes, and start the local server. */
/* server/server.js — Serveur local du mixer (Express)
 *
 * Sert le frontend en statique + les routes API du mode DJ.
 *
 * PRINCIPE : l'audio YouTube est téléchargé UNE FOIS par morceau via
 * `yt-dlp -x` (qui gère lui-même le contournement des verrous YouTube),
 * extrait en MP3 par ffmpeg, puis CACHÉ sur disque. Les chargements
 * suivants resservent le fichier → instantané. Plus de relais CDN fragile.
 *
 * Ce fichier ne fait plus que MONTER l'application : middlewares, routeurs,
 * démarrage. La mécanique est répartie dans des modules voisins :
 *
 *   config.js               constantes, chemins, `limits` (mutable), `caps`
 *   middleware.js           filtre réseau, jeton, CSP, log des requêtes
 *   queues.js               extractQueue + cacheManager (singletons)
 *   media.js                ffmpeg, ID3v2, extensions, découpe, loop stamp
 *   progress.js             progression des extractions (YouTube + SC)
 *   youtube-meta.js         oEmbed + yt-dlp métadonnées + cache disque
 *   youtube-description.js  description + cache mémoire
 *   prefetch.js             préchargement des métadonnées (tâche de fond)
 *   extract.js              extraction audio, progression, dédup
 *   soundcloud-service.js   instance SoundCloud partagée + erreurs HTTP
 *   messages.js             file FIFO des messages DJ inter-fenêtres
 *   routes/system.js        session, health, ready, config
 *   routes/messages.js      messagerie DJ inter-fenêtres (SSE)
 *   routes/youtube.js       streams, description, meta, video-info, prefetch
 *   routes/soundcloud.js    recherche / résolution / flags SoundCloud
 *   routes/audio.js         audio, scratch, download, progress, prepare
 *   routes/static.js        frontend en liste blanche + 404 final
 *
 * Dépendances : express (npm), yt-dlp + ffmpeg (binaires système).
 *   yt-dlp ≥ nightly 2026.08.18 requis (la stable 2026.07.04 est cassée).
 *   Sans yt-dlp → l'app bascule sur Piped/IFrame.
 *   Sans ffmpeg → yt-dlp -x échoue → 502 sur /api/audio.
 *
 * Cache : ./cache/audio/<videoId>.mp3 et ./cache/meta/<videoId>.json
 * (au .gitignore). Persistant.
 *
 * Routes :
 *   GET  /api/health       → { ffmpeg, cache:"disk" }. Pas de yt-dlp ici.
 *   GET  /api/streams/:id  → métadonnées (titre, vignette, auteur) via
 *                            oEmbed YouTube. Rapide (~0,15 s). PAS de yt-dlp.
 *   GET  /api/meta/:id     → métadonnées enrichies (vues, date ISO, durée).
 *   GET  /api/audio/:id    → sert le MP3 (extraction au 1er appel).
 *   GET  /api/download/:id → comme /api/audio mais en téléchargement.
 *   POST /api/prepare/:id  → met le MP3 en cache sans le servir.
 *   GET  /api/description/:id → description seule (cache 24 h).
 */

'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { createMessageStore } = require('./messages');

const config = require('./config');
const { isPrivateAddress, restrictToPrivateNetwork, requireLocalToken, securityHeaders, requestLogger } = require('./middleware');
const { cacheManager } = require('./queues');
const { invalidateOutdatedCache } = require('./extract');

const registerSystem = require('./routes/system');
const registerMessages = require('./routes/messages');
const registerYoutube = require('./routes/youtube');
const registerSoundcloud = require('./routes/soundcloud');
const registerAudio = require('./routes/audio');
const registerQueue = require('./routes/queue');
const registerLibrary = require('./routes/library');
const registerIdentify = require('./routes/identify');
const registerStatic = require('./routes/static');

const { PORT, HOST, YTDLP_BIN, YTDLP_VERSION_TIMEOUT_MS, FFMPEG_TIMEOUT_MS, YTDLP_COOKIES_BROWSER, limits, caps } = config;

let express;
try {
  express = require('express');
} catch (_) {
  console.error('\n[ERREUR] Module "express" introuvable. Lancez :  npm install\n');
  process.exit(1);
}

let httpServer = null;

// ===== App Express =====
function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // Messages DJ : store et flux SSE propres à CETTE application, pour que
  // deux instances créées dans les tests ne partagent pas la même file.
  const ctx = { msgStore: createMessageStore(), msgStreams: new Set(), settings: { musicRoot: limits.musicRoot || '' } };

  app.use(restrictToPrivateNetwork);
  app.use('/api', requireLocalToken);
  app.use(securityHeaders);
  app.use(requestLogger);

  registerSystem(app, ctx);
  registerMessages(app, ctx);
  registerYoutube(app, ctx);
  registerSoundcloud(app, ctx);
  registerAudio(app, ctx);
  registerQueue(app, ctx);
  registerLibrary(app, ctx);
  registerIdentify(app, ctx);

  // Le routeur statique porte la liste blanche ET le 404 final : il est
  // monté en dernier, sinon il avalerait les routes API.
  registerStatic(app, ctx);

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
      // `ffmpeg -version` préfixe tout par « ffmpeg version <n> » : sans ancre,
      // le motif retenait le nom du binaire au lieu du numéro. `yt-dlp
      // --version` n'imprime que le numéro.
      const firstLine = text.split('\n')[0] || '';
      const m = /\bversion\s+(\S+)/i.exec(firstLine) || /^(\S+)/.exec(firstLine);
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
  // Purge unique : un MP3 encodé avec un ancien réglage de qualité garderait ce
  // son pour toujours, et le nouveau réglage passerait inaperçu.
  try { invalidateOutdatedCache((message) => console.log('  ⚠ ' + message)); } catch (_) {}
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
      console.log('  Limite piste DJ : ' + (limits.maxTrackDurationSec > 0 ? Math.round(limits.maxTrackDurationSec / 60) + ' min.' : 'aucune'));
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
