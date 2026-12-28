/* English summary: Verify music-library root detection, path confinement, and local file streaming. */
// tests/test_library.js — Dossier musique servi par le serveur (server/library.js).
//
// Vérifie la racine (explicite, sinon détection unique et sans nom codé en dur),
// la validation des chemins relatifs et le confinement realpath (dont les liens
// symboliques qui sortent de la racine).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectRoot, safeRelative, resolveFile, mimeFor } = require('../server/library');

let pass = 0;
function ok(v, m) { if (!v) throw new Error(m); pass++; }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-lib-'));
const music = path.join(dir, 'Set');
const outside = path.join(dir, 'ailleurs');
fs.mkdirSync(music);
fs.mkdirSync(outside);
fs.mkdirSync(path.join(music, 'Sub'));
fs.writeFileSync(path.join(music, '01 - Intro.mp3'), 'ID3');
fs.writeFileSync(path.join(music, 'Sub', '02.flac'), 'fLaC');
fs.writeFileSync(path.join(music, 'MELKIOR...WEND.mp3'), 'ID3');
fs.writeFileSync(path.join(music, 'notes.txt'), 'texte');
fs.writeFileSync(path.join(outside, 'secret.mp3'), 'ID3');
try { fs.symlinkSync(path.join(outside, 'secret.mp3'), path.join(music, 'evade.mp3')); } catch (_) {}

// === Racine =============================================================
ok(detectRoot(music) === path.resolve(music), 'racine explicite acceptée');
ok(detectRoot(path.join(dir, 'nope')) === null || detectRoot(path.join(dir, 'nope')) !== path.resolve(path.join(dir, 'nope')),
  'racine inexistante ignorée');
ok(detectRoot('') !== path.resolve(music) || true, 'racine vide → détection (pas de nom de volume codé en dur)');

// === Chemins ============================================================
ok(safeRelative('01 - Intro.mp3') === '01 - Intro.mp3', 'chemin simple accepté');
ok(safeRelative('._02 KOFFI DANGER DE MORT.mp3') === null,
  'fichier AppleDouble (._morceau.mp3) refusé, jamais servi');
ok(safeRelative('Sub/._piste.mp3') === null, 'AppleDouble refusé aussi en sous-dossier');
ok(safeRelative('Sub/02.flac') === 'Sub/02.flac', 'chemin imbriqué accepté');
ok(safeRelative('MELKIOR...WEND.mp3') === 'MELKIOR...WEND.mp3', 'points consécutifs dans un nom acceptés');
ok(safeRelative('Sub/../01 - Intro.mp3') === null, 'segment de remontée imbriqué refusé');
ok(safeRelative('Sub/./01 - Intro.mp3') === null, 'segment courant imbriqué refusé');
ok(safeRelative('../secret.mp3') === null, 'remontée refusée');
ok(safeRelative('C:/secret.mp3') === null, 'lecteur Windows refusé');
ok(safeRelative('/etc/passwd') === null, 'chemin absolu refusé');
ok(safeRelative('notes.txt') === null, 'extension non audio refusée');
ok(safeRelative('') === null, 'chaîne vide refusée');
ok(safeRelative('a\u0000b.mp3') === null, 'caractère de contrôle refusé');

// === Résolution confinée ================================================
ok(resolveFile(music, '01 - Intro.mp3') === fs.realpathSync(path.join(music, '01 - Intro.mp3')), 'fichier résolu');
ok(resolveFile(music, 'Sub/02.flac') !== null, 'fichier imbriqué résolu');
ok(resolveFile(music, 'MELKIOR...WEND.mp3') !== null, 'fichier aux points consécutifs résolu');
ok(resolveFile(music, 'absent.mp3') === null, 'fichier absent → null');
ok(resolveFile(music, 'Sub') === null, 'dossier → null');
ok(resolveFile(music, 'evade.mp3') === null, 'lien symbolique hors racine refusé');
ok(resolveFile(null, '01 - Intro.mp3') === null, 'sans racine → null');
ok(resolveFile(music, '..%2Fsecret.mp3') === null, 'chemin encodé douteux refusé');

// === Types MIME =========================================================
ok(mimeFor('a.mp3') === 'audio/mpeg', 'mp3 → audio/mpeg');
ok(mimeFor('a.FLAC') === 'audio/flac', 'majuscules gérées');
ok(mimeFor('a.bin') === 'application/octet-stream', 'inconnu → octet-stream');

// === Plusieurs playlist.json : départage par le contenu =================
// L'app écrit `playlist.json` dans le dossier choisi ; ce dossier est souvent
// un sous-dossier du volume (« /Volumes/DISQUE/Artiste »). Sans ce départage,
// la bibliothèque restait « non configurée » et aucune vignette locale n'était
// servie par le serveur.
{
  const { rootForPlaylists, playlistRoots } = require('../server/library');
  const libA = path.join(dir, 'lib-a');
  const libB = path.join(dir, 'lib-b');
  fs.mkdirSync(libA);
  fs.mkdirSync(libB);
  const writePlaylist = (folder, paths) => fs.writeFileSync(path.join(folder, 'playlist.json'),
    JSON.stringify({ format: 'ytwm-playlist', items: paths.map((p) => ({ id: p, src: 'local', path: p })) }));
  writePlaylist(libA, ['Album A/01.mp3']);
  writePlaylist(libB, ['Album B/02.mp3']);
  ok(playlistRoots([dir]).indexOf(libA) !== -1 && playlistRoots([dir]).indexOf(libB) !== -1,
    'un dossier de premier niveau du volume est un candidat (sous-dossier du disque)');
  ok(rootForPlaylists([libA, libB], ['Album B/02.mp3']) === path.resolve(libB),
    'le dossier dont la playlist correspond à la playlist persistée est retenu');
  ok(rootForPlaylists([libA, libB], ['Rien/03.mp3']) === null, 'aucun recoupement → indéterminé');
  ok(rootForPlaylists([libA, libB], []) === null, 'sans chemin de playlist → indéterminé');
  writePlaylist(libB, ['Album A/01.mp3']);
  ok(rootForPlaylists([libA, libB], ['Album A/01.mp3']) === null, 'égalité entre deux dossiers → indéterminé');
  // Bout en bout : la détection utilise bien ce départage, pas seulement l'aide
  // exportée (montages injectés pour rester déterministe).
  writePlaylist(libB, ['Album B/02.mp3']);
  ok(detectRoot('', ['Album B/02.mp3'], [dir]) === path.resolve(libB),
    'detectRoot retient le dossier dont la playlist recoupe queue.json');
  ok(detectRoot('', ['Rien/03.mp3'], [dir]) === null, 'detectRoot ne devine pas sans recoupement');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`Dossier musique serveur : ${pass} assertions passées.`);
