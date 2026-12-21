/* English summary: Validate a relative path shared by the playlist and the music library. */
/* server/paths.js — Validation d'un chemin relatif commun
 *
 * Deux modules reçoivent des chemins relatifs venus du client :
 *   - `queue-store.js`  (entrées de playlist, `src: 'local'`)
 *   - `library.js`      (lecture d'un fichier de la bibliothèque)
 * Les règles sont les mêmes : jamais absolu, jamais remontant, pas de lecteur
 * Windows, pas de caractère de contrôle. Seul `library.js` exige en plus une
 * extension audio reconnue.
 *
 * Aucune normalisation silencieuse : un chemin douteux est refusé, jamais
 * « réparé ». Retourne '' si le chemin est invalide.
 */

'use strict';

const MAX_LENGTH = 500;

function normalizeRelative(raw) {
  const p = typeof raw === 'string' ? raw.trim() : '';
  if (!p || p.length > MAX_LENGTH) return '';
  // Séparateur Windows et lecteur `C:` : hors modèle POSIX relatif.
  if (p.indexOf(String.fromCharCode(92)) !== -1 || /^[A-Za-z]:/.test(p)) return '';
  if (p.startsWith('/')) return '';
  // Segment vide, courant ou remontant.
  if (p.split('/').some((part) => !part || part === '.' || part === '..')) return '';
  if (/[\u0000-\u001f]/.test(p)) return '';
  return p;
}

module.exports = { normalizeRelative, MAX_LENGTH };
