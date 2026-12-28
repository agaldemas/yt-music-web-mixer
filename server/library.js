/* English summary: Discover a safe local music root and serve confined audio files. */
/* server/library.js — Bibliothèque de MP3 servie depuis un disque
 *
 * Le navigateur ne peut pas lire un chemin disque sans geste utilisateur ; le
 * serveur local, lui, le peut. On expose donc UN dossier racine en lecture
 * seule, et la playlist s'y réfère par chemin relatif (`src: 'local'`).
 *
 * Aucun nom de volume n'est codé en dur. Racine retenue, par ordre :
 *   1. `limits.musicRoot` (POST /api/config) ou `MUSIC_ROOT` (env) — explicite ;
 *   2. le volume où se résolvent réellement les chemins locaux de la playlist
 *      persistée (`cache/queue.json`) — seule information fiable quand
 *      plusieurs disques contiennent de l'audio ;
 *   3. l'unique dossier (volume ou sous-dossier de volume) qui contient un
 *      `playlist.json` — l'app l'écrit elle-même dans le dossier choisi ;
 *   4. plusieurs `playlist.json` : celui dont les entrées recoupent
 *      `cache/queue.json` — égalité, on ne devine pas ;
 *   5. sinon, l'unique volume monté dont la racine contient de l'audio.
 * Aucun candidat = ambigu : on ne devine pas, la route répond « aucun dossier »
 * et l'utilisateur renseigne `MUSIC_ROOT`.
 *
 * Sécurité : chemins relatifs uniquement, extensions audio uniquement, et
 * vérification `realpath` pour qu'aucun lien symbolique ne sorte de la racine.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeRelative } = require('./paths');
const { mimeForFile } = require('./media');

const AUDIO_RE = /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i;

// Table MIME partagée avec le reste du serveur (`media.js`).
const mimeFor = mimeForFile;

function isDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; }
}

function readDirNames(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
}

// Points de montage des supports amovibles, sans nom de volume particulier.
// Mémorisé 30 s : detectRoot()/rootForPaths() le recalculent à chaque requête,
// et les scans disque sont le coût dominant du chemin.
let mountRootsCache = { at: 0, roots: null };
function mountRoots() {
  if (mountRootsCache.roots && Date.now() - mountRootsCache.at < 30000) return mountRootsCache.roots;
  const roots = computeMountRoots();
  mountRootsCache = { at: Date.now(), roots };
  return roots;
}
function computeMountRoots() {
  const bases = ['/Volumes', '/media', '/run/media', '/mnt'];
  const out = [];
  const push = (dir) => { if (dir && !out.includes(dir) && isDir(dir)) out.push(dir); };
  for (const base of bases) {
    for (const entry of readDirNames(base)) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const dir = path.join(base, entry.name);
      push(dir);
      // /media/<user>/<disk> — un niveau de plus quand le volume est imbriqué.
      if (base !== '/Volumes') {
        for (const child of readDirNames(dir)) {
          if (child.isDirectory() || child.isSymbolicLink()) push(path.join(dir, child.name));
        }
      }
    }
  }
  return out;
}

function hasPlaylist(dir) {
  try { return fs.statSync(path.join(dir, 'playlist.json')).isFile(); } catch (_) { return false; }
}

function hasAudioAtRoot(dir) {
  return readDirNames(dir).some((e) => e.isFile() && !hasAppleDoubleSegment(e.name) && AUDIO_RE.test(e.name));
}

// Racine effective, ou null si indéterminée (aucun volume, ou plusieurs).
function detectRoot(forced, hintPaths, mounts) {
  if (forced && isDir(forced)) return path.resolve(forced);
  const hints = hintPaths || queuedLocalPaths();
  const roots = mounts || mountRoots();
  // Priorité aux chemins réels de la playlist : quand deux volumes contiennent
  // de l'audio, c'est le seul indice qui désigne le bon disque.
  const hinted = rootForPaths(hints, roots);
  if (hinted) return hinted;
  const withPlaylist = playlistRoots(roots);
  if (withPlaylist.length === 1) return path.resolve(withPlaylist[0]);
  // Plusieurs dossiers portent un playlist.json : on départage par le contenu.
  if (withPlaylist.length > 1) return rootForPlaylists(withPlaylist, hints);
  const withAudio = roots.filter(hasAudioAtRoot);
  return withAudio.length === 1 ? path.resolve(withAudio[0]) : null;
}

// Dossiers candidats : un volume monté, ou un dossier de premier niveau d'un
// volume — l'utilisateur choisit souvent « /Volumes/DISQUE/Artiste », pas la
// racine du disque, et l'app y écrit son `playlist.json`.
function playlistRoots(mounts) {
  const out = [];
  for (const mount of (mounts || mountRoots())) {
    if (hasPlaylist(mount)) out.push(mount);
    for (const entry of readDirNames(mount)) {
      if (!entry.isDirectory() || hasAppleDoubleSegment(entry.name)) continue;
      const dir = path.join(mount, entry.name);
      if (hasPlaylist(dir)) out.push(dir);
    }
  }
  return out;
}

// Entrées locales d'un `playlist.json`, bornées : le fichier ne sert qu'à
// reconnaître le dossier, pas à être relu en entier.
function playlistPaths(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'playlist.json'), 'utf8'));
    const items = Array.isArray(data) ? data : (data.items || data.entries || []);
    return items
      .filter((item) => item && item.src === 'local' && item.path)
      .map((item) => String(item.path))
      .slice(0, 200);
  } catch (_) {
    return [];
  }
}

// Départage entre plusieurs `playlist.json` : le bon dossier est celui dont la
// playlist recoupe le plus la playlist persistée du serveur. égalité ou aucun
// recoupement → indéterminé (l'utilisateur renseigne `MUSIC_ROOT`).
function rootForPlaylists(dirs, hintPaths) {
  const wanted = new Set((hintPaths || []).filter((rel) => safeRelative(rel)));
  if (!wanted.size) return null;
  let best = null;
  let bestScore = 0;
  let tie = false;
  for (const dir of dirs || []) {
    let score = 0;
    for (const rel of playlistPaths(dir)) if (wanted.has(rel)) score += 1;
    if (score > bestScore) { best = dir; bestScore = score; tie = false; }
    else if (score === bestScore && score > 0) tie = true;
  }
  return best && !tie ? path.resolve(best) : null;
}


// Volume où le plus de chemins se résolvent réellement (égalité : le premier
// montage testé). Aucune supposition sur le nom du disque.
function rootForPaths(rels, mounts) {
  const wanted = (rels || []).filter((rel) => safeRelative(rel));
  if (!wanted.length) return null;
  let best = null;
  let bestScore = 0;
  for (const mount of (mounts || mountRoots())) {
    let score = 0;
    for (const rel of wanted) if (resolveFile(mount, rel)) score += 1;
    if (score > bestScore) { bestScore = score; best = mount; }
  }
  return best ? path.resolve(best) : null;
}

// Chemins locaux de la playlist persistée, relus au plus toutes les 10 s :
// ils servent uniquement de sonde pour choisir le volume.
const QUEUE_FILE = path.join(__dirname, '..', 'cache', 'queue.json');
let queueHint = { at: 0, paths: [] };

function queuedLocalPaths(limit) {
  if (Date.now() - queueHint.at < 10000) return queueHint.paths;
  let paths = [];
  try {
    const data = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    const entries = Array.isArray(data) ? data : (data.entries || []);
    paths = entries
      .filter((entry) => entry && entry.src === 'local' && entry.path)
      .slice(0, limit || 8)
      .map((entry) => entry.path);
  } catch (_) {
    paths = [];
  }
  queueHint = { at: Date.now(), paths };
  return paths;
}

// Chemin relatif valide et sûr, ou null. Aucune normalisation silencieuse :
// un chemin douteux est refusé, jamais « réparé ». Règles communes dans
// `server/paths.js` ; ici on exige en plus une extension audio.
// Un fichier AppleDouble (« ._morceau.mp3 ») porte une extension audio mais
// contient un resource fork macOS : on le refuse plutôt que de servir des
// octets que le décodeur rejette ensuite.
function hasAppleDoubleSegment(value) {
  return String(value || '').split('/').some((seg) => seg.indexOf('._') === 0);
}

function safeRelative(rel) {
  const value = normalizeRelative(rel);
  if (!value || hasAppleDoubleSegment(value) || !AUDIO_RE.test(value)) return null;
  return value;
}

// Résout un fichier à l'intérieur de la racine. Retourne le chemin absolu
// réel ou null (hors racine, absent, dossier, mauvais type).
function resolveFile(root, rel) {
  const safe = safeRelative(rel);
  if (!root || !safe) return null;
  let rootReal;
  try { rootReal = fs.realpathSync(root); } catch (_) { return null; }
  let absReal;
  try { absReal = fs.realpathSync(path.resolve(rootReal, safe)); } catch (_) { return null; }
  if (absReal !== rootReal && !absReal.startsWith(rootReal + path.sep)) return null;
  try {
    if (!fs.statSync(absReal).isFile()) return null;
  } catch (_) { return null; }
  return absReal;
}

module.exports = {
  AUDIO_RE, mimeFor, detectRoot, rootForPaths, rootForPlaylists, playlistRoots, mountRoots, safeRelative, resolveFile,
};
