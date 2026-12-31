/* English summary: Verify resume-position remembers, invalidates and restores deck positions. */
// tests/test_resume_position.js — reprise de lecture au rechargement.
//
// Le module est chargé dans un faux `window` (localStorage, state, lecteurs) :
// on vérifie qu'une position n'est rendue qu'à la piste qui l'a écrite, qu'elle
// expire en fin de morceau, et que l'objet `restore` respecte le contrat attendu
// par DeckMode.createDeckPlayer.
'use strict';
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let checks = 0;
function ok(cond, label) {
  checks += 1;
  if (cond) { console.log('OK   : ' + label); return; }
  throw new Error('FAIL : ' + label);
}

// --- Faux navigateur ---------------------------------------------------------
const store = new Map();
const listeners = {};
global.window = {
  YT_CONFIG: { STORAGE_KEYS: { LAST_SEEK_A: 'lastSeekA', LAST_SEEK_B: 'lastSeekB' } },
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
  setInterval: () => 0,
  addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
};
global.document = { visibilityState: 'visible', addEventListener: () => {} };

require(path.join(ROOT, 'js/resume-position.js'));
const RP = window.ResumePosition;

// --- Contrat ---------------------------------------------------------------
['read', 'save', 'saveDeck', 'saveAll', 'restore', 'start'].forEach(function (k) {
  ok(typeof RP[k] === 'function', 'ResumePosition.' + k + ' exposé');
});

// --- Écriture / lecture ----------------------------------------------------
ok(RP.read('A', 'CpVmRwE1u9g') === 0, 'aucune position au départ');
ok(RP.save('A', 'CpVmRwE1u9g', 3600.7, 21600) === 3600, 'position enregistrée (arrondie)');
ok(RP.read('A', 'CpVmRwE1u9g') === 3600, 'position relue pour la même piste');
ok(RP.read('B', 'CpVmRwE1u9g') === 0, 'chaque voie a sa propre clé');

// Une autre piste ne reprend pas la position de la précédente.
ok(RP.read('A', 'ApP8nC3aQPQ') === 0, 'piste différente → pas de reprise');
ok(store.has('lastSeekA') === false, 'entrée périmée effacée');

// --- Positions qui ne veulent plus rien dire -------------------------------
RP.save('A', 'ApP8nC3aQPQ', 0.2, 240);
ok(RP.read('A', 'ApP8nC3aQPQ') === 0, 'début de piste → rien à reprendre');
RP.save('A', 'ApP8nC3aQPQ', 239, 240);
ok(RP.read('A', 'ApP8nC3aQPQ') === 0, 'fin de piste → rien à reprendre');

// --- Lecture de l'état réel ------------------------------------------------
const players = {
  A: { time: 1234.8, duration: 7200, getCurrentTime() { return this.time; }, getDuration() { return this.duration; } },
  B: { time: 15, duration: 200, getCurrentTime() { return this.time; }, getDuration() { return this.duration; } },
};
window.state = {
  players,
  ready: { A: true, B: true },
  sourceKind: { A: 'youtube', B: 'youtube' },
  videoIds: { A: 'TLWygV_OGc0', B: 'ApP8nC3aQPQ' },
};
ok(RP.saveDeck('A') === 1234, 'saveDeck lit la position du lecteur');
ok(RP.read('A', 'TLWygV_OGc0') === 1234, 'position de la voie A enregistrée');

// Fin de piste : plus rien à reprendre, l'entrée est effacée.
players.B.time = 199;
ok(RP.saveDeck('B') === 0 && RP.read('B', 'ApP8nC3aQPQ') === 0, 'fin de piste → entrée effacée');

// Voie pas encore prête : aucune position n'est inventée.
window.state.ready.B = false;
players.B.time = 42;
ok(RP.saveDeck('B') === 0, 'voie non prête ignorée');
window.state.ready.B = true;

// Voie non YouTube : rien n'est écrit.
window.state.sourceKind.B = 'local';
window.state.videoIds.B = '';
players.B.time = 42;
ok(RP.saveDeck('B') === 0, 'voie locale ignorée');

// --- Objet restore ---------------------------------------------------------
const restore = RP.restore('A', 'TLWygV_OGc0');
ok(!!restore && restore.videoId === 'TLWygV_OGc0', 'restore porte l\'identifiant');
ok(restore.source === 'youtube' && restore.currentTime === 1234, 'restore porte source + position');
ok(restore.wasPlaying === false, 'restore ne relance pas la lecture (politique autoplay)');
ok(RP.restore('A', 'CpVmRwE1u9g') === null, 'sans position connue → pas de restore');

// --- Enregistrement au départ de la page -----------------------------------
players.A.time = 2222.4;
RP.start();
ok(typeof listeners.pagehide === 'object' && listeners.pagehide.length === 1, 'pagehide écouté');
listeners.pagehide.forEach((fn) => fn());
ok(RP.read('A', 'TLWygV_OGc0') === 2222, 'quitter la page enregistre la position');

console.log('Reprise au rechargement : ' + checks + ' vérifications passées.');
