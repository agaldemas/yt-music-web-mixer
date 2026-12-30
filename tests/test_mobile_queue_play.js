// English summary: Verify the Android/ephemeral playlist path still plays and persists.
// tests/test_mobile_queue_play.js — La playlist sur Android (file d'attente
// éphémère, sans serveur) : ce que la refonte a pu casser sans que les autres
// tests le voient.
//
// Sur Android, la popup ne parle ni au serveur ni à `/api` : les pistes sont
// posées par l'app (`setLocalItems`), la structure voyage avec l'entrée, et la
// file est recopiée dans `localStorage` à chaque changement. Ce fichier épingle
// donc :
//   - l'identité d'une piste locale est son CHEMIN (`local:<chemin>`), pas son id ;
//   - les pistes d'une compilation importée s'affichent et se déploient ;
//   - `chapterStep` rend une plage jouable + sa suite (l'enchaînement hors serveur) ;
//   - la structure est recopiée dans `localStorage` (sinon elle disparaît au
//     redémarrage de la WebView) ;
//   - la piste en cours est mise en avant depuis `DeckRuntime`, sans serveur.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_KEY = 'ytwm.mobileQueue.v1';
let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('OK   : ' + label); return; }
  failures += 1;
  console.log('FAIL : ' + label);
}

const HTML = `
  <header class="app-header">
    <div class="header-actions">
      <button id="queue-open-btn" class="header-btn" type="button" aria-haspopup="dialog">♫ Playlist<span id="queue-open-count" hidden></span></button>
    </div>
  </header>
  <div class="deck-msg-bar" data-deck="A" hidden><button class="deck-queue-btn" data-deck="A" hidden>♫ File <span class="deck-queue-badge">0</span></button></div>
  <div class="deck-msg-bar" data-deck="B" hidden><button class="deck-queue-btn" data-deck="B" hidden>♫ File <span class="deck-queue-badge">0</span></button></div>
  <div id="queue-modal" class="modal queue-modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue"></div>
    <div class="modal-content">
      <header class="modal-header">
        <h2 id="queue-title">♫ Playlist</h2>
        <button id="queue-mix-toggle" class="queue-file-btn" aria-pressed="false"><span class="queue-mix-icon">▶</span> <span class="queue-mix-label">Lancer le mix</span></button>
        <button id="queue-shuffle" class="queue-file-btn"><span>🔀</span></button>
        <button id="queue-folder-link" class="queue-file-btn" hidden><span>📂</span></button>
        <span id="queue-totals"></span>
        <button id="queue-next" class="queue-file-btn"><span>&gt;&gt;</span></button>
        <button id="queue-close" class="modal-close" data-close-modal="queue">✕</button>
      </header>
      <p id="queue-notice" hidden></p>
      <div class="queue-search-row">
        <label><input id="queue-include-visible" type="checkbox" /><span>Morceaux affichés</span></label>
        <input id="queue-search-input" type="search" />
        <button id="queue-search-clear" hidden>✕</button>
        <span id="queue-search-count"></span>
      </div>
      <div id="queue-mix-status"></div>
      <div id="queue-body" class="queue-body"></div>
    </div>
  </div>
`;

const TRACKS = [
  { index: 1, start: 0, end: 60, dur: 60, title: 'Un', artist: '', enabled: true },
  { index: 2, start: 60, end: 120, dur: 60, title: 'Deux', artist: '', enabled: true },
];

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

(async function () {
  const dom = new JSDOM('<!doctype html><html><body>' + HTML + '</body></html>', {
    url: 'http://127.0.0.1:5400/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  // La WebView Android fournit ce pont : c'est lui qui décide si la file est
  // recopiée sur l'appareil.
  win.ReactNativeWebView = { postMessage() {} };
  win.state = {
    players: {}, resolvedMode: 'piped', stopAt: { A: null, B: null }, playbackErrors: { A: null, B: null },
    videoIds: { A: '', B: '' }, sourceKind: { A: 'local', B: 'local' },
    localQueuePaths: { A: '', B: '' }, localFiles: { A: null, B: null }, videoInfo: { A: null, B: null },
  };
  win.I18n = { t: (key) => key, bindText() {}, bindAttribute() {} };
  win.YTMixer = { setCrossfade() {} };
  win.AudioEngine = { resume() { return Promise.resolve(); }, fadeDeck() { return Promise.resolve(0); }, rampCrossfade() {} };
  win.MessageSend = { applyToDeck() {}, syncSendButton() {}, queueTopToMessage(item) { return { track: item }; } };
  win.LocalAPI = { available: () => false };  // Android : aucun serveur local

  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'deck-runtime.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'queue-panel.js'), 'utf8'));

  // Démarrage Android réel : la file est relue depuis le stockage de l'appareil
  // (`restoreMobileQueue` → `setLocalItems`), pas posée depuis un serveur.
  win.localStorage.setItem(STORAGE_KEY, JSON.stringify({
    format: 'ytwm-playlist',
    version: 2,
    items: [
      {
        src: 'local', path: 'Culture/compil.mp3', id: 'Culture/compil.mp3', title: 'Culture',
        duration: 120, included: true, chapters: TRACKS,
      },
      {
        src: 'local', path: 'Culture/seul.mp3', id: 'Culture/seul.mp3', title: 'Seul',
        duration: 200, included: true, chapters: [],
      },
    ],
  }));

  const played = [];
  win.QueuePanel.init({ onPlayItem: (item) => { played.push(item); return Promise.resolve(true); } });
  win.QueuePanel.open();
  await tick();
  await tick();

  // --- Identité : le chemin, pas l'id ------------------------------------
  const RT = win.DeckRuntime;
  ok(RT.keyOf(win.QueuePanel.items()[0]) === 'local:Culture/compil.mp3',
    'identité d’une piste locale = son chemin (' + RT.keyOf(win.QueuePanel.items()[0]) + ')');
  ok(RT.keyOf(win.QueuePanel.items()[1]) !== RT.keyOf(win.QueuePanel.items()[0]),
    'deux fichiers du même dossier restent deux entrées');

  // --- Affichage : deux lignes, la compilation dépliée -------------------
  const rows = win.document.querySelectorAll('.queue-row');
  ok(rows.length === 2, 'les deux fichiers importés sont listés (' + rows.length + ')');
  const chapterRows = win.document.querySelectorAll('.queue-chapter-row');
  ok(chapterRows.length === 2, 'les pistes de la compilation sont visibles (' + chapterRows.length + ')');

  // --- Structure recopiée sur l'appareil ---------------------------------
  const saved = JSON.parse(win.localStorage.getItem(STORAGE_KEY) || '{}');
  const savedTracks = (saved.items || [])[0] && (saved.items[0].chapters || []);
  ok(savedTracks.length === 2, 'la structure est recopiée dans localStorage (' + savedTracks.length + ' pistes)');
  ok(savedTracks[0] && savedTracks[0].start === 0 && savedTracks[0].end === 60,
    'les bornes des pistes survivent au redémarrage de la WebView');

  // --- Lecture d'une plage et enchaînement, sans serveur -----------------
  const step = win.QueuePanel.chapterStep({ position: 0, chapterIndex: 0 });
  ok(step && step.entry.cueAt === 0 && step.entry.cueEndAt === 60,
    'une plage jouable porte ses bornes (0 → 60)');
  ok(step.next && step.next.chapterIndex === 1, 'et elle emporte sa suite (piste 2)');
  ok(step.entry.src === 'local', 'la plage reste locale : aucun appel réseau');

  // ▶ d'une piste passe bien par le chemin de lecture unique.
  const playButtons = win.document.querySelectorAll('.queue-chapter-play');
  ok(playButtons.length === 2, 'chaque piste a son bouton ▶');
  playButtons[1].click();
  await tick();
  ok(played.length === 1 && played[0].cueAt === 60 && played[0].track === true,
    '▶ envoie la plage 60 → 120 au chemin de lecture');

  // --- Mise en avant sans serveur ---------------------------------------
  // La piste en cours se déduit de la position réelle de la voie : le lecteur
  // local d'Android en donne le temps, comme le wrapper YouTube.
  win.state.players.A = {
    getPlayerState: () => 1,
    getCurrentTime: () => 61,
    seekTo() {}, playVideo() { return Promise.resolve(); }, pauseVideo() {},
  };
  RT.set('A', { key: 'local:Culture/compil.mp3' });
  await tick();
  const playing = win.document.querySelectorAll('.queue-chapter-row.is-playing');
  ok(playing.length === 1, 'une piste en cours est mise en avant (' + playing.length + ')');
  ok((playing[0].textContent || '').indexOf('Deux') !== -1,
    'c’est la piste annoncée par la voie (' + (playing[0].textContent || '').slice(0, 24) + ')');

  console.log(failures ? '\n' + failures + ' échec(s).' : '\nAndroid : file éphémère, structure et lecture intactes.');
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error('FAIL : ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
