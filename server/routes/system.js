/* English summary: Expose session, health, readiness, and server-configuration routes. */
/* server/routes/system.js — Session, santé, progression, configuration
 *
 * Routes d'état : rien n'y télécharge ni n'extrait d'audio. Le client les
 * interroge au démarrage (jeton, capacités) et pendant une extraction
 * (progression). `POST /api/config` est le seul point qui mute `limits`.
 */

'use strict';

const express = require('express');
const {
  PORT, HOST, LOCAL_TOKEN, YTDLP_COOKIES_BROWSER,
  PREFETCH_ENABLED, PREFETCH_RPM, limits, caps,
} = require('../config');
const { extractQueue, cacheManager } = require('../queues');
const { isPrefetchRunning, prefetchPending } = require('../prefetch');
const { SC_PREFETCH_FLAGS, PREVIEW_BATCH_MAX } = require('../soundcloud-service');
// Version applicative : `package.json` est la seule source de vérité. Le build
// Android la dérive aussi (mobile/android/app/build.gradle), donc un simple
// changement de ce champ suffit à aligner le web, le serveur et l'APK.
const PKG = require('../../package.json');

function capabilitySnapshot() {
  const audio = !!caps.ffmpeg && !!caps.ytdlp;
  return {
    ok: true, ready: audio, port: PORT, host: HOST,
    app: {
      name: PKG.productName || PKG.name,
      version: PKG.version,
      platform: 'web',
    },
    capabilities: { metadata: true, audio, scPreviewBatch: SC_PREFETCH_FLAGS ? PREVIEW_BATCH_MAX : 0 },
    dependencies: {
      ytDlp: !!caps.ytdlp, ytDlpVersion: typeof caps.ytdlp === 'string' ? caps.ytdlp : null,
      ffmpeg: !!caps.ffmpeg, ffmpegVersion: typeof caps.ffmpeg === 'string' ? caps.ffmpeg : null,
    },
    queue: extractQueue.stats(),
    prefetch: { enabled: PREFETCH_ENABLED, pending: prefetchPending(), running: isPrefetchRunning(), maxPerMinute: PREFETCH_RPM },
  };
}

module.exports = function register(app) {
  // --- GET /api/session ---
  app.get('/api/session', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ token: LOCAL_TOKEN });
  });

  // --- GET /api/health ---
  // État du serveur. PAS de yt-dlp ici (son --version met ~8s et bloquerait).
  app.get('/api/health', async (req, res) => {
    const snapshot = capabilitySnapshot();
    snapshot.cache = Object.assign({ kind: 'disk' }, await cacheManager.stats());
    res.json(snapshot);
  });

  app.get('/api/ready', (req, res) => {
    const snapshot = capabilitySnapshot();
    res.status(snapshot.ready ? 200 : 503).json(snapshot);
  });

  app.get('/api/config', (req, res) => {
    res.json({
      maxTrackDurationSec: limits.maxTrackDurationSec,
      ytdlpBinTimeoutMs: limits.ytdlpBinTimeoutMs,
      scratchMaxDurationSec: limits.scratchMaxDurationSec,
      musicRoot: limits.musicRoot || '',
      cookiesBrowser: YTDLP_COOKIES_BROWSER,
    });
  });

  app.post('/api/config', express.json(), (req, res) => {
    const body = req.body || {};
    if (typeof body.maxTrackDurationSec === 'number') {
      // 0 = illimité ; aucune borne haute, une valeur n'est qu'un garde-fou.
      limits.maxTrackDurationSec = Math.max(0, body.maxTrackDurationSec);
    }
    if (typeof body.ytdlpBinTimeoutMs === 'number') {
      limits.ytdlpBinTimeoutMs = Math.max(10000, Math.min(3600000, body.ytdlpBinTimeoutMs));
    }
    if (typeof body.scratchMaxDurationSec === 'number') {
      limits.scratchMaxDurationSec = Math.max(60, Math.min(7200, body.scratchMaxDurationSec));
    }
    // Dossier musique (lecture seule). Chaîne vide = retour à la détection
    // automatique parmi les volumes montés (voir server/library.js).
    if (typeof body.musicRoot === 'string') {
      limits.musicRoot = body.musicRoot.trim().slice(0, 500);
    }
    res.json({
      ok: true,
      maxTrackDurationSec: limits.maxTrackDurationSec,
      ytdlpBinTimeoutMs: limits.ytdlpBinTimeoutMs,
      scratchMaxDurationSec: limits.scratchMaxDurationSec,
      musicRoot: limits.musicRoot || '',
    });
  });
};
