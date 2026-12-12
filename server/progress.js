/* English summary: Track shared extraction progress for YouTube and SoundCloud sources. */
/* server/progress.js — Progression en direct des extractions audio.
 *
 * Map partagée entre YouTube (`extract.js`) et SoundCloud (`soundcloud.js`) :
 * la route `/api/progress/:id` lit le même état pour les deux sources.
 * Clé = identifiant de cache : `<videoId>` pour YouTube, `sc.<id>` pour
 * SoundCloud (voir `audioRequest()` dans server.js).
 *
 * Entrée : { percent, stage, label, updatedAt }
 *   - percent : 0..100, `null` tant qu'il n'est pas connu
 *   - stage   : 'start' | 'download' | 'convert' | 'error'
 * Une entrée absente signifie « rien en cours ou terminé ».
 */

'use strict';

const entries = new Map();

function setProgress(key, state) {
  if (!key) return;
  entries.set(key, Object.assign({ updatedAt: Date.now() }, state));
}

function getProgress(key) {
  return entries.get(key) || null;
}

function clearProgress(key) {
  entries.delete(key);
}

module.exports = { setProgress, getProgress, clearProgress };
