/* English summary: Verify row play targets the free deck and crossfades to it. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const calls = { loads: [], plays: [], pauses: [], seeks: [], ramps: [], crossfades: [], follows: [], deckErrors: [], stopAtWatches: 0, takes: 0, folderAssociation: 0, localProbes: 0 };
const win = {
  YT_CONFIG: { PLAYER_MODE_DEFAULT: 'piped', STORAGE_KEYS: {} },
  YTWrapper: { STATE: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } },
  YTSearch: {},
  YTMixer: { setCrossfade(value, options) { calls.crossfades.push({ value, options }); } },
  AudioPlayer: {},
  AudioEngine: {
    resume() { return Promise.resolve(); },
    rampCrossfade(value, seconds) { calls.ramps.push({ value, seconds }); },
  },
  PipedStreams: {},
  DeckTransport: {},
  Visualizer: {},
  BPMDetector: {},
  Scratch: {},
  setTimeout,
  clearTimeout,
};
const doc = {
  readyState: 'loading',
  addEventListener() {},
  getElementById() { return null; },
  querySelector() { return null; },
  querySelectorAll() { return []; },
};
const sandbox = { window: win, document: doc, console, Promise, Date, Math, Number, String, Array, Object, setTimeout, clearTimeout };
vm.createContext(sandbox);
// L'identité d'une entrée et l'écriture de la source d'une voie vivent dans
// `DeckRuntime` : le module de lecture les utilise.
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/deck-runtime.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/deck-playback.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8'), sandbox);

// `app.js` n'appelle `init()` que sur DOMContentLoaded (jamais ici) : le module
// de lecture reçoit donc ses dépendances à la main, comme le ferait le boot.
win.DeckPlayback.init({
  showDeckError(deck, message) { calls.deckErrors.push({ deck, message }); },
  startStopAtWatch() { calls.stopAtWatches += 1; },
  updateNowPlaying() {},
});

const state = win.state;
function fakePlayer(deck, status) {
  return {
    status,
    getPlayerState() { return this.status; },
    playVideo() { this.status = 1; calls.plays.push(deck); return Promise.resolve(); },
    pauseVideo() { this.status = 2; calls.pauses.push(deck); },
    seekTo(at) { calls.seeks.push({ deck, at }); },
    // Le chargeur local du module de lecture passe par ici : c'est la couture
    // réelle à espionner, pas une façade réexportée par app.js.
    loadLocalFile(input) {
      calls.loads.push({ deck, input });
      if (this.failLoad) return Promise.reject(this.failLoad);
      return Promise.resolve(true);
    },
  };
}
state.resolvedMode = 'piped';
state.players.A = fakePlayer('A', 2);
state.players.B = fakePlayer('B', 1);
win.FolderLibrary = {
  ensureAccess() { return Promise.resolve(true); },
  resolve(filePath) { return Promise.resolve({ name: filePath.split('/').pop(), size: 1 }); },
};
win.MusicLibrary = { available() { return false; } };
win.QueuePanel = {
  count() { return 2; },
  take() { calls.takes += 1; },
  showFolderAssociation() { calls.folderAssociation += 1; },
};
win.PlaylistMix = {
  status() { return { running: true, deck: 'B', fading: false, fadeSec: 0.01 }; },
  isRunning() { return this.status().running; },
  // §28.14 : la prise de main ne désarme pas le mix (pas de `stop()`). Elle se
  // dit en jouant sur la voie libre (`owner: 'manual'`), puis `follow` déclare
  // le morceau tête de liste — plus de `handoff`/`adopt`/`release`.
  follow(item, deck) {
    calls.follows.push({ id: item.id, deck });
    return { running: true, index: 0, deck };
  },
  getFadeSec() { return 0.01; },
};
// Bascule de mode et mémorisation du morceau courant : dépendances de `loadLocal`.
win.DeckMode = {
  rememberCurrent() {},
  switchTo() { return Promise.resolve(true); },
};

(async function () {
  const row = { id: 'Faso/song.mp3', src: 'local', path: 'Faso/song.mp3', cueAt: 12, cueEndAt: 0 };
  await win.YTMixerApp.playQueueItem(row);
  assert.strictEqual(calls.loads[0].deck, 'A');
  assert.strictEqual(calls.loads[0].input.name, 'song.mp3', 'le fichier résolu est chargé sur la voie');
  // Source publiée par le seul écrivain : les cinq champs décrivent la même voie.
  assert.strictEqual(win.state.sourceKind.A, 'local');
  assert.strictEqual(win.state.videoIds.A, '', 'une entrée locale n’a pas d’id YouTube');
  assert.strictEqual(win.state.localQueuePaths.A, 'Faso/song.mp3', 'le chemin de la ligne est conservé');
  assert.strictEqual(win.state.localFiles.A.name, 'song.mp3');
  assert.deepStrictEqual(calls.seeks[0], { deck: 'A', at: 12 }, 'la ligne se cale à son cue');
  assert.deepStrictEqual(calls.plays, ['A']);
  assert.deepStrictEqual(calls.ramps[0], { value: 0, seconds: 0.01 });
  assert.strictEqual(calls.pauses.includes('B'), true);
  assert.deepStrictEqual(calls.follows, [{ id: row.id, deck: 'A' }],
    'le morceau demandé devient la tête du mix, sans désarmement');
  assert.strictEqual(calls.takes, 0, 'la prise de main ne dépile pas la ligne sélectionnée');
  assert.strictEqual(win.QueuePanel.count(), 2);

  calls.loads.length = 0; calls.plays.length = 0; calls.pauses.length = 0; calls.ramps.length = 0;
  win.PlaylistMix.status = () => ({ running: false });
  state.players.A.status = 1;
  state.players.B.status = 2;
  await win.YTMixerApp.playQueueItem(row);
  assert.strictEqual(calls.loads[0].deck, 'B', 'sans mix auto, A qui joue envoie la sélection sur B');
  assert.deepStrictEqual(calls.plays, ['B']);
  assert.deepStrictEqual(calls.ramps[0], { value: 1, seconds: 0.01 });
  assert.strictEqual(calls.pauses.includes('A'), true);

  state.players.A.status = 2;
  state.players.B.status = 2;
  win.FolderLibrary.resolve = () => Promise.resolve(null);
  win.MusicLibrary.available = () => true;
  win.MusicLibrary.folderName = () => 'MUSIC_DIV2';
  win.MusicLibrary.playableUrl = () => Promise.resolve('/api/library/file?path=missing.mp3');
  calls.loads.length = 0;
  win.LocalAPI = {
    fetch() { calls.localProbes += 1; return Promise.resolve({ ok: false, status: 404 }); },
  };
  let localError = '';
  try { await win.YTMixerApp.playQueueItem(row); } catch (error) { localError = error.message; }
  assert.strictEqual(localError, 'Fichier absent de MUSIC_DIV2. Associez le dossier de la playlist.');
  assert.strictEqual(calls.localProbes, 1, 'le chemin du serveur est testé une fois avant lecture locale');
  assert.strictEqual(calls.loads.length, 0, 'ne pas charger un flux local déjà introuvable');
  assert.strictEqual(calls.folderAssociation, 1, 'échec du chemin serveur local révèle l’association de dossier');

  // --- Échec du chargement manuel : le mix n'est pas laissé figé (§28.14) --
  {
    win.PlaylistMix.status = () => ({ running: true, deck: 'B', fading: false, fadeSec: 0.01 });
    state.players.A.status = 2;
    state.players.B.status = 1;
    calls.follows.length = 0;
    win.LocalAPI = { fetch() { return Promise.resolve({ ok: true, status: 206 }); } };
    // Le chargement lui-même échoue (lecteur audio, fichier illisible).
    state.players.A.failLoad = new Error('lecture impossible');
    let failed = '';
    try { await win.YTMixerApp.playQueueItem(row); } catch (error) { failed = error.message; }
    assert.strictEqual(failed, 'lecture impossible');
    assert.deepStrictEqual(calls.follows, [], 'aucune prise de tête sur un chargement raté');
    assert.strictEqual(win.PlaylistMix.isRunning(), true, 'le mix tourne encore : rien n’a été gelé');
    assert.strictEqual(calls.deckErrors.at(-1).message, 'lecture impossible',
      'l’échec est signalé sur la voie (showDeckError du boot)');
    state.players.A.failLoad = null;
  }

  // --- Mobile : dossier SAF démonté (410) puis remonté ---------------------
  {
    win.PlaylistMix.status = () => ({ running: false });
    state.players.A.status = 2;
    state.players.B.status = 2;
    // Sur mobile `FolderLibrary.resolve` rend l'URL du dossier, jamais un File.
    win.FolderLibrary.resolve = () => Promise.resolve('/api/mobile-folder/file?path=' + encodeURIComponent(row.path));
    calls.loads.length = 0;
    let probes = 0;
    win.LocalAPI = { fetch() { probes += 1; return Promise.resolve({ ok: false, status: 410 }); } };
    let gone = '';
    try { await win.YTMixerApp.playQueueItem(row); } catch (error) { gone = error.message; }
    assert.strictEqual(probes, 1, 'une seule sonde HEAD sur le fichier du dossier');
    assert.match(gone, /clé USB injoignable/, 'un dossier démonté est annoncé comme tel');
    assert.strictEqual(calls.loads.length, 0, 'rien n’est chargé sur un dossier injoignable');

    probes = 0;
    win.LocalAPI = { fetch() { probes += 1; return Promise.resolve({ ok: true, status: 200 }); } };
    await win.YTMixerApp.playQueueItem(row);
    assert.strictEqual(probes, 1, 'un dossier joignable est sondé une fois');
    assert.strictEqual(calls.loads.length, 1, 'puis le fichier du dossier est chargé');
    assert.strictEqual(win.state.localQueuePaths.A, row.path, 'le chargement garde le chemin relatif de la ligne');
  }

  // --- Déverrouillage DSP qui ne se résout jamais ---------------------------
  // Page cachée, onglet en arrière-plan, WebView throttlée : `ctx.resume()` peut
  // rester en attente indéfiniment. L'attendre laissait le ▶ sans aucun effet et
  // sans erreur ; la lecture doit être demandée sans lui.
  {
    win.PlaylistMix.status = () => ({ running: false });
    state.players.A.status = 2;
    state.players.B.status = 2;
    win.FolderLibrary.resolve = () => Promise.resolve({ name: 'Believe.mp3', size: 10 });
    calls.loads.length = 0;
    calls.plays.length = 0;
    win.AudioEngine.resume = () => new Promise(() => {});
    const outcome = await Promise.race([
      win.YTMixerApp.playQueueItem({ id: 'Believe.mp3', src: 'local', path: 'afro/Believe.mp3', cueAt: 0, cueEndAt: 0 }),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 1500)),
    ]);
    assert.notStrictEqual(outcome, 'timeout', 'le ▶ ne doit pas attendre un resume() qui ne se résout jamais');
    assert.strictEqual(calls.plays.length, 1, 'la lecture est demandée malgré le contexte audio suspendu');
    assert.strictEqual(calls.loads.length, 1, 'la source est chargée malgré le contexte audio suspendu');
    win.AudioEngine.resume = () => Promise.resolve();
  }

  console.log('Playlist row play: deck selection, crossfade, automatic resume, local-file fallback and blocked audio-context verified.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
