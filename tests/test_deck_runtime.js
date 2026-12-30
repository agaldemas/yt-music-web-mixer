// English summary: Verify DeckRuntime identity/records and the chapter chain ownership.
// tests/test_deck_runtime.js — « Qui joue quoi » (js/deck-runtime.js) et
// l'enchaînement comme PROPRIÉTÉ de la voie.
//
// Ce que ce fichier épingle :
//   - `keyOf` : une seule identité (`yt:`, `sc:`, `local:`), vide sans source ;
//   - `set` fusionne, une clé neuve efface plage / propriétaire / suite ;
//   - `find`, `ownerOf`, `clear`, et une seule souscription `onChange` ;
//   - ▶ sur une piste d'une compilation pose la suite sur la voie
//     (`DeckRuntime.next`), y compris en enjambant une piste décochée ;
//   - `DeckPlayback.next` consomme la suite UNE fois, la fait jouer sur l'autre
//     voie, et ne fait rien quand il n'y a plus rien (dernière piste).
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate, label) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return true;
    await tick();
  }
  ok(false, label + ' (délai dépassé)');
  return false;
}

// --- Une compilation de trois pistes, la deuxième décochée ----------------
const TRACKS = [
  { index: 1, start: 0, end: 100, dur: 100, title: 'Un', artist: '', enabled: true },
  { index: 2, start: 100, end: 200, dur: 100, title: 'Deux', artist: '', enabled: false },
  { index: 3, start: 200, end: 300, dur: 100, title: 'Trois', artist: '', enabled: true },
];

function makeEntry(index, over) {
  return Object.assign({
    index: index,
    id: 'compil' + String(index).padStart(5, '0'),
    src: 'yt',
    addedAt: 1700000000000,
    title: 'Entrée ' + index,
    uploader: 'Robert Keizers',
    duration: 300,
    cueAt: 0,
    cueEndAt: 0,
    thumbnailUrl: '',
    resolved: true,
    cached: false,
    ready: false,
    status: 'queued',
    progress: null,
    file: '',
    included: true,
    chapters: [],
  }, over || {});
}

(async function () {
  // --- 1. Unités pures : identité et enregistrement ----------------------
  const { JSDOM: JSDOM2 } = require('jsdom');
  const bare = new JSDOM2('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const bw = bare.window;
  bw.eval(fs.readFileSync(path.join(ROOT, 'js', 'deck-runtime.js'), 'utf8'));
  const R = bw.DeckRuntime;

  ok(R.keyOf({ src: 'yt', id: 'abc' }) === 'yt:abc', 'clé YouTube = yt:<id>');
  ok(R.keyOf({ src: 'sc', id: '42' }) === 'sc:42', 'clé SoundCloud = sc:<id>');
  ok(R.keyOf({ src: 'local', path: 'A/B.mp3' }) === 'local:A/B.mp3', 'clé local = local:<chemin>');
  ok(R.keyOf({ src: 'local' }) === '' && R.keyOf(null) === '' && R.keyOf({ src: 'yt' }) === '',
    'sans source, pas de clé (jamais de rapprochement par défaut)');

  let changes = 0;
  R.onChange(() => { changes += 1; });
  R.set('A', { key: 'yt:abc', span: { from: 10, to: 20 }, owner: 'chain', next: { position: 0, chapterIndex: 1 } });
  ok(changes === 1, 'une seule souscription, notifiée une fois par écriture');
  ok(R.find('yt:abc') === 'A' && R.ownerOf('A') === 'chain', 'find() retrouve la voie par la clé');
  ok(R.get('A').span.from === 10 && R.get('A').next.chapterIndex === 1, 'plage et suite enregistrées');
  R.set('A', { span: { from: 10, to: 25 } });
  ok(R.get('A').owner === 'chain' && R.get('A').next.chapterIndex === 1,
    'une écriture partielle garde le propriétaire et la suite');
  R.set('A', { key: 'yt:autre' });
  ok(R.get('A').owner === '' && R.get('A').span === null && R.get('A').next === null,
    'une clé neuve efface plage, propriétaire et suite (ils décrivaient l’ancienne source)');
  R.clear('A');
  ok(R.find('yt:autre') === '' && changes === 4, 'clear() efface et notifie');

  // --- 2. La chaîne comme propriété de la voie ---------------------------
  const entries = [makeEntry(0, { chapters: TRACKS })];
  const calls = { applied: [], plays: [], seeks: [], fades: [], ramps: [] };
  const dom = new JSDOM('<!doctype html><html><body>' + HTML + '</body></html>', {
    url: 'http://127.0.0.1:5400/',
    runScripts: 'outside-only',
  });
  const win = dom.window;

  win.YTWrapper = { STATE: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } };
  win.YT_CONFIG = { STORAGE_KEYS: {} };
  win.state = {
    players: {}, resolvedMode: 'piped', stopAt: { A: null, B: null }, playbackErrors: { A: null, B: null },
    videoIds: { A: '', B: '' }, sourceKind: { A: 'youtube', B: 'youtube' }, localQueuePaths: { A: '', B: '' },
    localFiles: { A: null, B: null }, videoInfo: { A: null, B: null },
  };
  function fakePlayer(deck) {
    return {
      status: 2,
      getPlayerState() { return this.status; },
      getCurrentTime() { return 0; },
      seekTo(sec) { this.status = 1; calls.seeks.push({ deck, sec }); },
      playVideo() { this.status = 1; calls.plays.push(deck); return Promise.resolve(); },
      pauseVideo() { this.status = 2; },
    };
  }
  win.state.players.A = fakePlayer('A');
  win.state.players.B = fakePlayer('B');
  win.YTMixer = { setCrossfade(value) { calls.ramps.push(value); } };
  win.AudioEngine = {
    resume() { return Promise.resolve(); },
    rampCrossfade(value, seconds) { calls.ramps.push({ value, seconds }); },
    fadeDeck(deck, to, seconds) { calls.fades.push({ deck, to, seconds }); return Promise.resolve(to); },
  };
  win.MessageSend = {
    queueTopToMessage(item) { return { track: { id: item.id, provider: 'youtube' }, cueAt: item.cueAt, cueEndAt: item.cueEndAt }; },
    applyToDeck(deck, message) { calls.applied.push({ deck, cueAt: message.cueAt, cueEndAt: message.cueEndAt }); },
    syncSendButton() {},
  };
  win.PlaylistMix = { status() { return { running: false }; }, getFadeSec() { return 0; } };
  win.I18n = { t: (key) => key, bindText() {}, bindAttribute() {} };
  win.Document.prototype.querySelectorAll = win.Document.prototype.querySelectorAll;

  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'deck-runtime.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'queue-panel.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'deck-playback.js'), 'utf8'));

  win.fetch = function (url, options) {
    const method = (options && options.method) || 'GET';
    const href = String(url);
    if (method !== 'GET') {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, unchanged: true }) });
    }
    if (/\/api\/chapters\//.test(href) || /\/api\/library\/chapters/.test(href)) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, source: 'entry', tracks: TRACKS }) });
    }
    return Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({
        ok: true, count: entries.length,
        totals: { durationSec: 300 },
        items: entries.map((e) => Object.assign({}, e)),
      }),
    });
  };
  win.LocalAPI = { available: () => true, fetch: win.fetch };
  win.DeckPlayback.init({
    showDeckError() {},
    startStopAtWatch() {},
    updateNowPlaying() {},
  });
  win.QueuePanel.init({
    onPlayItem: (item) => win.DeckPlayback.playQueueItem(item),
  });
  win.QueuePanel.open();
  await tick();
  await tick();
  await waitFor(() => win.document.querySelectorAll('.queue-chapter-play').length === 3,
    'les trois pistes sont affichées');

  const RT = win.DeckRuntime;
  const chapterPlay = (i) => win.document.querySelectorAll('.queue-chapter-play')[i];

  // ▶ sur la première piste : la suite est posée sur la voie, la piste
  // décochée (index 1) est enjambée.
  chapterPlay(0).click();
  await waitFor(() => RT.get('A').owner === 'chain', 'le ▶ arme la voie de la lecture');
  const first = RT.get('A');
  ok(first.key === win.DeckRuntime.keyOf(entries[0]), 'la voie porte la clé de la compilation');
  ok(first.span && first.span.from === 0 && first.span.to === 100, 'la plage jouée est celle de la piste');
  ok(first.next && first.next.position === 0 && first.next.chapterIndex === 2,
    'la suite saute la piste décochée (piste 3, pas la 2)');

  // La fin de la piste est atteinte : `next()` enchaîne sur l'autre voie.
  const advanced = win.DeckPlayback.next('A');
  await tick();
  await tick();
  ok(advanced === true, 'la suite est demandée à la fin de la piste');
  ok(calls.applied.some((c) => c.deck === 'B' && c.cueAt === 200 && c.cueEndAt === 300),
    'elle démarre sur l’AUTRE voie, à ses bornes (200 → 300)');
  ok(RT.get('A').next === null, 'la suite est consommée : un seul enchaînement par piste');
  ok(win.DeckPlayback.next('A') === false, 'un second appel ne relance rien');
  await waitFor(() => RT.get('B').owner === 'chain', 'la nouvelle voie devient propriétaire');
  ok(RT.get('B').next === null, 'dernière piste : aucune suite à poser');

  // Fin de compilation : plus rien à enchaîner, la voie s'arrête normalement.
  ok(win.DeckPlayback.next('B') === false, 'dernière piste : rien à enchaîner');
  ok(win.state.stopAt.B === 300, 'sa borne de fin reste posée (arrêt normal)');

  // Un enregistrement qui change de clé perd la suite : le mix ou une autre
  // entrée ne peuvent pas hériter d'un enchaînement qui ne les concerne pas.
  RT.set('B', { key: 'yt:autre00001' });
  ok(RT.get('B').owner === '' && RT.get('B').next === null,
    'une autre entrée sur la voie efface propriétaire et suite');

  console.log(failures ? '\n' + failures + ' échec(s).' : '\nVoies et enchaînement : une seule vérité.');
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error('FAIL : ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
