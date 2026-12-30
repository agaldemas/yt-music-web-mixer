/* English summary: Expose YouTube stream, metadata, description, and prefetch endpoints. */
/* server/routes/youtube.js — Métadonnées et préchargement YouTube
 *
 * Aucune de ces routes ne télécharge d'audio : elles servent les métadonnées
 * (oEmbed, cache disque enrichi, description) et alimentent le préchargement
 * de fond. L'audio lui-même est dans routes/audio.js.
 */

'use strict';

const express = require('express');
const { RE_VIDEOID, caps } = require('../config');
const { fetchMeta, readMetaCache, fetchMetaEnriched } = require('../youtube-meta');
const { fetchVideoDescription } = require('../youtube-description');
const { analyzeChapters, readFileChapters, embedFileChapters } = require('../youtube-chapters');
const { hasCached, cachePathFor } = require('../extract');
const { schedulePrefetch } = require('../prefetch');

module.exports = function register(app, ctx) {
  // Couture de test : la route chapitres passe par le module réel sauf si
  // l'application en fournit un autre (`createApp` n'en fournit pas).
  const analyze = (ctx && typeof ctx.analyzeChapters === 'function') ? ctx.analyzeChapters : analyzeChapters;
  // --- GET /api/streams/:id ---
  // Métadonnées via oEmbed (PAS de yt-dlp). ~0,15 s, ne bloque pas l'app.
  // Renvoie un JSON compatible Piped : audioStreams[].url = /api/audio/:id.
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
  // Description YouTube complète via yt-dlp --skip-download --print description.
  // Cache 24 h. Utilisée par le popup hover des résultats de recherche.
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

  // --- GET /api/chapters/:id ---
  // Structure d'une compilation, dans l'ordre de vérité :
  //   1. les frames CHAP du MP3 en cache (source 'file') — instantané, hors ligne,
  //      et c'est ce que le fichier contient réellement ;
  //   2. les chapitres YouTube (`yt-dlp -J`) ;
  //   3. les horodatages de la description.
  // Quand la structure vient du réseau et que le MP3 est déjà en cache, elle y
  // est écrite au passage (idempotent) : le découpage est sauvegardé dans le
  // fichier, pas seulement dans la playlist.
  app.get('/api/chapters/:id', async (req, res) => {
    const id = req.params.id;
    if (!RE_VIDEOID.test(id)) return res.status(400).json({ error: 'videoId invalide.' });
    const src = req.query.src === 'sc' ? 'sc' : 'yt';
    if (src !== 'yt') {
      // SoundCloud ne publie pas de chapitres : liste vide, pas un refus.
      return res.json({ ok: true, id, src, durationSec: 0, source: 'none', tracks: [], warnings: ['unsupported-source'] });
    }

    const cached = hasCached(id);
    if (cached) {
      const fromFile = readFileChapters(cachePathFor(id));
      if (fromFile.length > 1) {
        res.setHeader('Cache-Control', 'no-store');
        return res.json({
          ok: true, id, src: 'yt', source: 'file',
          durationSec: fromFile[fromFile.length - 1].end, tracks: fromFile, warnings: [],
        });
      }
    }

    try {
      const data = await analyze(id);
      if (cached && data.tracks.length > 1) {
        try {
          embedFileChapters(cachePathFor(id), data.tracks);
        } catch (_) {
          // Écriture impossible (fichier verrouillé, disque plein) : la
          // structure reste utilisable depuis la playlist, on ne casse rien.
        }
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json(Object.assign({ ok: true, src: 'yt' }, data));
    } catch (err) {
      const code = err.code === 'antibot' ? 451 : 502;
      if (!res.headersSent) {
        res.status(code).json({ error: err.message || 'Chapitres indisponibles.', isAntiBot: err.code === 'antibot', code: err.code || 'extract' });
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
  // source unique de vérité, cache disque. Utilisée par le popup et par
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
  // Prépare en tâche de fond les métadonnées des résultats d'une recherche.
  // Réponse immédiate (202) : le client ne bloque jamais dessus.
  // Pas de limite de lot : une playlist peut en poster des centaines. Le
  // débit réel est borné en aval par PREFETCH_MAX_QUEUE et PREFETCH_RPM, qui
  // throttlent le travail sans jamais refuser l'entrée.
  app.post('/api/prefetch', express.json({ limit: '256kb' }), (req, res) => {
    const body = req.body || {};
    const ids = body.ids;
    if (!Array.isArray(ids) || !ids.length
      || ids.some(id => typeof id !== 'string' || !RE_VIDEOID.test(id))) {
      return res.status(400).json({ error: 'Lot invalide : identifiants vidéo YouTube attendus.' });
    }
    res.status(202).json({ queued: schedulePrefetch(ids) });
  });
};