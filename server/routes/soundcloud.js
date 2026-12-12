/* English summary: Register SoundCloud search, resolution, and preview routes. */
/* server/routes/soundcloud.js — Recherche, résolution et flags SoundCloud
 *
 * Passe par l'instance partagée de `soundcloud-service.js` : même file
 * d'extraction, mêmes délais, même annulation des lots de préchargement que
 * les routes audio `?src=sc`.
 */

'use strict';

const express = require('express');
const { RE_SOUND_CLOUD_ID } = require('../soundcloud');
const { soundcloud, sendSoundCloudError, SC_PREFETCH_FLAGS } = require('../soundcloud-service');

module.exports = function register(app) {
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
};
