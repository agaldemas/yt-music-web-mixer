/* English summary: Expose read-only music-library metadata and confined local-audio streams. */
/* server/routes/library.js — Dossier musique servi en lecture seule
 *
 *   GET /api/library            → { configured, name, audio: true }
 *   GET /api/library/file?path= → flux du MP3 (Range supporté)
 *   GET /api/library/chapters?path= → pistes lues dans les frames CHAP du MP3
 *                                     (structure d'une compilation locale)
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
const {
  readFileChapters, readFileYouTubeId, embedFileChapters, analyzeChapters,
} = require('../youtube-chapters');

module.exports = function register(app, ctx) {
  const analyze = (ctx && typeof ctx.analyzeChapters === 'function') ? ctx.analyzeChapters : analyzeChapters;
  app.get('/api/library', (req, res) => {
    const root = detectRoot(limits.musicRoot);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      configured: !!root,
      name: root ? path.basename(root) : '',
      audio: true,
    });
  });

  // Structure d'une compilation chargée depuis le dossier musique : les frames
  // CHAP du fichier d'abord. Sans frames, l'id YouTube porté par ses tags
  // (commentaire YTWM, `purl`, URL d'origine) donne la structure de la vidéo —
  // écrite dans le fichier pour ne plus la redemander. Un MP3 sans rien de tout
  // cela répond 200 avec une liste vide, le client n'affiche rien.
  app.get('/api/library/chapters', async (req, res) => {
    const root = detectRoot(limits.musicRoot);
    res.setHeader('Cache-Control', 'no-store');
    if (!root) return res.status(404).json({ ok: false, error: 'Aucun dossier musique configuré.', code: 'library-missing' });
    const file = resolveFile(root, req.query.path);
    if (!file) return res.status(404).json({ ok: false, error: 'Fichier introuvable.', code: 'library-no-file' });
    let tracks = readFileChapters(file);
    let source = tracks.length > 1 ? 'file' : 'none';
    let warnings = [];
    if (tracks.length < 2) {
      const id = readFileYouTubeId(file);
      if (id) {
        try {
          const found = await analyze(id);
          if (found && Array.isArray(found.tracks) && found.tracks.length > 1) {
            tracks = found.tracks;
            source = found.source || 'yt-chapters';
            warnings = Array.isArray(found.warnings) ? found.warnings : [];
            try {
              embedFileChapters(file, tracks);
            } catch (_) {
              // Fichier verrouillé ou en lecture seule : la structure reste
              // servie, elle sera simplement redemandée la prochaine fois.
            }
          }
        } catch (_) { /* analyse impossible : la réponse reste sans structure */ }
      }
    }
    res.json({
      ok: true,
      source: tracks.length > 1 ? source : 'none',
      durationSec: tracks.length ? tracks[tracks.length - 1].end : 0,
      tracks,
      warnings,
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
