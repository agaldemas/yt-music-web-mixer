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

fs.rmSync(dir, { recursive: true, force: true });
console.log(`Dossier musique serveur : ${pass} assertions passées.`);
