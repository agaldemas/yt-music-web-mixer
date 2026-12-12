/* English summary: Expose read-only music-library metadata and confined local-audio streams. */
/* server/routes/library.js — Dossier musique servi en lecture seule
 *
 *   GET /api/library            → { configured, name, audio: true }
 *   GET /api/library/file?path= → flux du MP3 (Range supporté)
 *
 * Pas de jeton d'en-tête pour le fichier : un élément `<audio>` ne peut pas
 * porter d'en-tête personnalisé. Cette route accepte `?t=<jeton>` (même
 * modèle que le flux SSE /api/msg/events) et reste bornée par le filtre
 * réseau privé, la racine unique et la vérification realpath.
 */

'use strict';

const path = require('path');
const { LOCAL_TOKEN, limits } = require('../config');
const { detectRoot, resolveFile, mimeFor } = require('../library');

module.exports = function register(app) {
  app.get('/api/library', (req, res) => {
    const root = detectRoot(limits.musicRoot);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      configured: !!root,
      name: root ? path.basename(root) : '',
      audio: true,
    });
  });

  app.get('/api/library/file', (req, res) => {
    if (String(req.query.t || '') !== LOCAL_TOKEN) {
      return res.status(403).json({ error: 'Accès local non autorisé.', code: 'local-auth-required' });
    }
    const root = detectRoot(limits.musicRoot);
    if (!root) return res.status(404).json({ error: 'Aucun dossier musique configuré.', code: 'library-missing' });

    const file = resolveFile(root, req.query.path);
    if (!file) return res.status(404).json({ error: 'Fichier introuvable.', code: 'library-no-file' });

    res.setHeader('Cache-Control', 'no-store');
    res.type(mimeFor(file));
    res.sendFile(file, { acceptRanges: true, dotfiles: 'deny' }, (err) => {
      if (!err || res.headersSent) return;
      res.status(err.statusCode === 416 ? 416 : 404).json({ error: 'Lecture impossible.', code: 'library-send-failed' });
    });
  });
};
