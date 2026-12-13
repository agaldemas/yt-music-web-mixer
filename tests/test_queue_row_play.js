/* English summary: Verify row play targets the free deck and crossfades to it. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const calls = { loads: [], plays: [], pauses: [], ramps: [], crossfades: [], resumes: [], takes: 0, folderAssociation: 0, localProbes: 0, serverLoads: 0 };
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
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8'), sandbox);

const state = win.state;
function fakePlayer(deck, status) {
  return {
    status,
    getPlayerState() { return this.status; },
    playVideo() { this.status = 1; calls.plays.push(deck); return Promise.resolve(); },
    pauseVideo() { this.status = 2; calls.pauses.push(deck); },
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
  takeover() { calls.takes += 1; return { from: 'B', to: 'A', fading: false, fadeSec: 0.01, resumeAutoMix: true }; },
  resumeFrom(item, deck) {
    calls.resumes.push({ id: item.id, deck });
    return Promise.resolve({ running: true });
  },
  getFadeSec() { return 0.01; },
};
win.YTMixerApp.loadQueuedLocalFile = function (deck, file, filePath, cueAt) {
  calls.loads.push({ deck, name: file.name, filePath, cueAt });
  state.players[deck].status = 2;
  return Promise.resolve(true);
};

(async function () {
  const row = { id: 'Faso/song.mp3', src: 'local', path: 'Faso/song.mp3', cueAt: 12, cueEndAt: 0 };
  await win.YTMixerApp.playQueueItem(row);
  assert.deepStrictEqual(calls.loads[0], { deck: 'A', name: 'song.mp3', filePath: 'Faso/song.mp3', cueAt: 12 });
  assert.deepStrictEqual(calls.plays, ['A']);
  assert.deepStrictEqual(calls.ramps[0], { value: 0, seconds: 0.01 });
  assert.strictEqual(calls.pauses.includes('B'), true);
  assert.deepStrictEqual(calls.resumes, [{ id: row.id, deck: 'A' }], 'le mix reprend après le fondu sur l’entrée suivante du morceau choisi');
  assert.strictEqual(calls.takes, 1, 'la takeover automatique ne dépile pas la ligne sélectionnée');
  assert.strictEqual(win.QueuePanel.count(), 2);

  calls.loads.length = 0; calls.plays.length = 0; calls.pauses.length = 0; calls.ramps.length = 0;
  win.PlaylistMix.status = () => ({ running: false });
  win.PlaylistMix.takeover = () => { calls.takes += 1; return null; };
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
  win.LocalAPI = {
    fetch() { calls.localProbes += 1; return Promise.resolve({ ok: false, status: 404 }); },
  };
  win.YTMixerApp.loadLocalUrl = () => { calls.serverLoads += 1; return Promise.resolve(true); };
  let localError = '';
  try { await win.YTMixerApp.playQueueItem(row); } catch (error) { localError = error.message; }
  assert.strictEqual(localError, 'Fichier absent de MUSIC_DIV2. Associez le dossier de la playlist.');
  assert.strictEqual(calls.localProbes, 1, 'le chemin du serveur est testé une fois avant lecture locale');
  assert.strictEqual(calls.serverLoads, 0, 'ne pas charger un flux local déjà introuvable');
  assert.strictEqual(calls.folderAssociation, 1, 'échec du chemin serveur local révèle l’association de dossier');

  console.log('Playlist row play: deck selection, crossfade, automatic resume, and local-file fallback verified.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
