/* English summary: Serve an explicit frontend allowlist and reject unknown static paths. */
/* server/routes/static.js — Frontend en statique, liste blanche explicite
 *
 * Jamais `express.static(ROOT)` : chaque page et chaque dossier servi est
 * nommé. Le 404 final ferme la liste — tout ce qui n'est pas déclaré ici
 * n'est pas accessible, y compris les caches et les fichiers de travail.
 */

'use strict';

const path = require('path');
const express = require('express');
const { ROOT } = require('../config');

module.exports = function register(app) {
  app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
  app.get('/sequencer', (req, res) => res.sendFile(path.join(ROOT, 'sequencer.html')));
  app.get('/sequencer.html', (req, res) => res.sendFile(path.join(ROOT, 'sequencer.html')));
  app.get('/test-progress', (req, res) => res.sendFile(path.join(ROOT, 'tests', 'test-progress.html')));
  app.use('/css', express.static(path.join(ROOT, 'css')));
  app.use('/js', express.static(path.join(ROOT, 'js')));
  app.use('/assets', express.static(path.join(ROOT, 'assets')));
  app.use('/locales/web', express.static(path.join(ROOT, 'locales', 'web'), { index: false, dotfiles: 'deny' }));
  app.get('/favicon.ico', (req, res) => res.sendFile(path.join(ROOT, 'favicon.ico')));
  app.get('/audio-file.png', (req, res) => res.sendFile(path.join(ROOT, 'audio-file.png')));
  // Asset de la batterie vue du dessus (séquenceur)
  app.get('/battery-set-above.jpeg', (req, res) => res.sendFile(path.join(ROOT, 'battery-set-above.jpeg')));
  app.use((req, res) => res.sendStatus(404));
};
