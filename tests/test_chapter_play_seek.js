// English summary: Verify a compilation track starts playing at its cue, not at 0.
// tests/test_chapter_play_seek.js — Le ▶ d'une piste de compilation démarre sur
// SON cue : `seekTo(début)` est demandé avant `playVideo()`, et la fin de la
// piste devient la borne d'arrêt (`stopAt`).
//
// Deux chemins couverts :
//   1. `DeckPlayback.playQueueItem` : item de playlist portant cueAt/cueEndAt
//      (ce que pose `playChapter` du panneau) → seekTo(242) puis playVideo() ;
//      la voie enregistre sa clé, sa plage et son propriétaire dans `DeckRuntime` ;
//   2. le wrapper audio piped : un `seekTo` demandé avant que la source soit
//      chargée n'est pas perdu, il est retenu (`pendingSeek`) et appliqué au
//      `canplay` avant la lecture.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

// --- 1. DeckPlayback.playQueueItem -------------------------------------
const calls = { plays: [], seeks: [], decks: [], crossfade: [], ramps: [], fades: [], stopAtWatches: 0, order: [] };
const win = {
  YT_CONFIG: { PLAYER_MODE_DEFAULT: 'piped', STORAGE_KEYS: {} },
  YTWrapper: { STATE: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } },
  YTSearch: {},
  YTMixer: { setCrossfade(value) { calls.crossfade.push(value); } },
  AudioPlayer: {},
  AudioEngine: {
    resume() { return Promise.resolve(); },
    rampCrossfade(value, seconds) { calls.ramps.push({ value, seconds }); },
    fadeDeck(deck, to, seconds) { calls.fades.push({ deck, to, seconds }); return Promise.resolve(to); },
  },
  PipedStreams: {},
  DeckTransport: {},
  Visualizer: {},
  BPMDetector: {},
  Scratch: {},
  MessageSend: {
    queueTopToMessage(item) {
      return { track: { id: item.id, provider: 'youtube' }, cueAt: item.cueAt, cueEndAt: item.cueEndAt };
    },
    applyToDeck(deck, message) { calls.decks.push({ deck, cueAt: message.cueAt, cueEndAt: message.cueEndAt }); },
  },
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
// « Qui joue quoi » : la lecture enregistre, la popup relit. Chargé avant, comme
// dans la page.
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'deck-runtime.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'deck-playback.js'), 'utf8'), sandbox);
// app.js crée `window.state` et expose les transports utilisés par deck-playback.
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8'), sandbox);
win.DeckPlayback.init({
  showDeckError() {},
  startStopAtWatch() { calls.stopAtWatches += 1; },
  updateNowPlaying() {},
});

const state = win.state;
state.resolvedMode = 'piped';
function fakePlayer(deck, status) {
  return {
    status,
    getPlayerState() { return this.status; },
    seekTo(sec) { calls.seeks.push({ deck, sec }); calls.order.push('seek:' + sec); },
    playVideo() { this.status = 1; calls.plays.push(deck); calls.order.push('play:' + deck); return Promise.resolve(); },
    pauseVideo() { this.status = 2; },
  };
}
state.players.A = fakePlayer('A', 2);
state.players.B = fakePlayer('B', 2);
win.PlaylistMix = { status() { return { running: false }; }, getFadeSec() { return 0; } };

// Ce que pose `playChapter` : l'entrée parente avec les bornes de la piste.
const track = {
  id: 'V2MMb6KCHCk', src: 'yt', title: 'Ragga Hardtek Mix 2011',
  track: true, cueAt: 242, cueEndAt: 548, cueFit: true,
};

(async function () {
  await win.YTMixerApp.playQueueItem(track);
  assert.deepStrictEqual(calls.plays, ['A'], 'la piste part sur la voie libre');
  assert.deepStrictEqual(calls.seeks.map((entry) => entry.sec), [242],
    'la lecture se place au début de la piste de compilation (242), pas à 0');
  assert.strictEqual(calls.order[0], 'seek:242', 'le placement précède la lecture (' + calls.order.join(' → ') + ')');
  assert.strictEqual(calls.order.indexOf('play:A') > 0, true, 'playVideo() vient après le seek');
  assert.strictEqual(state.stopAt.A, 548, 'la fin de la piste est la borne d\'arrêt de la voie');
  assert.strictEqual(calls.stopAtWatches >= 1, true, 'la surveillance de la borne d\'arrêt est armée');
  assert.deepStrictEqual(calls.decks, [{ deck: 'A', cueAt: 242, cueEndAt: 548 }],
    'le deck reçoit le cue du morceau sélectionné');
  // Ordre : le seek est demandé avant que playVideo() n'ait été appelé.
  assert.strictEqual(calls.seeks.length, 1, 'un seul seek, sur le cue');

  // Sans cue (lecture normale d'une entrée) : aucun seek parasite.
  calls.seeks.length = 0; calls.plays.length = 0;
  state.players.A.status = 1;
  state.players.B.status = 2;
  state.stopAt.A = null;
  await win.YTMixerApp.playQueueItem({ id: 'autre000001', src: 'yt', cueAt: 0, cueEndAt: 0 });
  assert.deepStrictEqual(calls.seeks, [], 'une entrée sans cue ne déclenche aucun seek');
  assert.strictEqual(state.stopAt.B, null, 'aucune borne d\'arrêt sans cue de fin');

  // --- 2. Mix en marche : la piste ne lui est PAS rendue ----------------
  // Reproduit le défaut constaté : ▶ sur une piste alors que le mix tournait
  // → `adopt()` reprenait la tête de liste et effaçait `stopAt`, donc on
  // n'entendait pas le morceau demandé jusqu'à sa fin.
  calls.seeks.length = 0; calls.plays.length = 0; calls.decks.length = 0; calls.order.length = 0;
  calls.stops = []; calls.adopts = 0; calls.handoffs = 0; calls.paused = [];
  state.players.A.status = 1;   // STATE.PLAYING
  state.players.B.status = 2;
  // Le mix occupe A avec une AUTRE entrée : la piste de compilation n'a donc
  // aucune raison de prendre cette voie.
  win.DeckRuntime.clear('A');
  win.DeckRuntime.clear('B');
  win.DeckRuntime.set('A', { key: 'yt:autreMix0001' });
  state.stopAt.A = null; state.stopAt.B = null;
  win.PlaylistMix = {
    status() { return { running: true, deck: 'A' }; },
    getFadeSec() { return 4; },
    handoff() { calls.handoffs += 1; return { from: 'A', to: 'B', fadeSec: 4, fading: false, keepMix: true }; },
    stop(opts) { calls.stops.push(opts || {}); return { running: false }; },
    adopt() { calls.adopts += 1; return null; },
    release() {},
  };
  state.players.A.pauseVideo = function () { this.status = 2; calls.paused.push('A'); };
  await win.YTMixerApp.playQueueItem(track);
  assert.strictEqual(calls.handoffs, 0, 'le mix ne prend pas la main sur une piste de compilation');
  assert.deepStrictEqual(calls.stops.length, 1, 'le mix automatique est arrêté avant la piste');
  assert.strictEqual(calls.stops[0].keepPlaying, true, 'le mix s\'arrête sans couper les voies à la main');
  assert.deepStrictEqual(calls.plays, ['B'], 'la piste part sur la voie libre (le mix occupait A)');
  assert.deepStrictEqual(calls.paused, ['A'], 'la voie du mix est mise en pause : une seule piste audible');
  assert.deepStrictEqual(calls.seeks.map((entry) => entry.sec), [242], 'la piste démarre à son cue');
  assert.strictEqual(state.stopAt.B, 548, 'la piste s\'arrête à sa fin, même mix en marche');
  assert.strictEqual(calls.adopts, 0, 'aucun adopt() : la liste ne reprend pas la main');

  // --- 3. Entrée normale, mix en marche : le mix garde la main ----------
  calls.seeks.length = 0; calls.plays.length = 0; calls.order.length = 0;
  calls.handoffs = 0; calls.adopts = 0;
  state.players.A.status = 1;
  state.players.B.status = 2;
  await win.YTMixerApp.playQueueItem({ id: 'autre000002', src: 'yt', title: 'Entrée', cueAt: 0, cueEndAt: 0 });
  assert.strictEqual(calls.handoffs, 1, 'une entrée de playlist rend la main au mix');
  assert.strictEqual(calls.adopts, 1, 'le mix adopte l\'entrée demandée');
  assert.deepStrictEqual(calls.seeks, [], 'aucun seek sans cue');
  win.PlaylistMix = { status() { return { running: false }; }, getFadeSec() { return 0; } };

  // --- 4. La voie qui porte DÉJÀ la compilation se replace au cue --------
  // Recharger une source repart de 0 (et peut échouer) : le morceau demandé
  // doit se jouer sur la voie qui le tient déjà, sans rechargement.
  calls.decks.length = 0; calls.seeks.length = 0; calls.plays.length = 0; calls.order.length = 0;
  state.players.A.status = 1;
  state.players.B.status = 2;
  // En vrai, c'est `updateNowPlaying` qui enregistre la clé au chargement ;
  // ici le chargement est simulé, donc on pose ce qu'il aurait posé.
  win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'V2MMb6KCHCk' }) });
  state.stopAt.A = null; state.stopAt.B = null;
  win.PlaylistMix = { status() { return { running: false }; }, getFadeSec() { return 0; } };
  calls.fades.length = 0;
  await win.YTMixerApp.playQueueItem(track);
  assert.deepStrictEqual(calls.decks, [], 'aucun rechargement quand la source est déjà sur la voie');
  assert.deepStrictEqual(calls.fades.map((f) => f.deck + ':' + f.to),
    ['A:0', 'A:1'], 'la piste en cours s\'efface puis la nouvelle remonte (fondu de bascule)');
  assert.ok(calls.fades[0].seconds > 0, 'le fondu de bascule dure (secondes > 0)');
  assert.deepStrictEqual(calls.plays, ['A'], 'la lecture se fait sur la voie qui porte la compilation');
  assert.deepStrictEqual(calls.seeks, [{ deck: 'A', sec: 242 }], 'un seul seek : sur le cue de la piste');
  assert.strictEqual(state.stopAt.A, 548, 'borne de fin posée sur la même voie');
  // Comparaison champ à champ : l'objet vient de l'autre royaume (sandbox).
  var spanA = win.DeckRuntime.get('A').span || {};
  assert.strictEqual(spanA.from === 242 && spanA.to === 548, true,
    'la plage jouée est enregistrée avec la voie (la popup n’a rien à deviner)');
  assert.strictEqual(win.DeckRuntime.ownerOf('A'), 'chain', 'une piste de compilation appartient à l’enchaînement');

  // --- 4 bis. `play()` directement : le chemin unique ---------------------
  // (Une piste de compilation déjà chargée sur A y reste : la voie se replace
  // au cue au lieu de recharger.)
  // La même mécanique, appelée sans passer par la popup : c'est ce qu'utilise
  // l'enchaînement automatique.
  calls.decks.length = 0; calls.seeks.length = 0; calls.plays.length = 0; calls.order.length = 0;
  state.players.B.status = 2;
  state.stopAt.B = null;
  await win.DeckPlayback.play({
    entry: { id: 'direct00001', src: 'yt', cueAt: 12, cueEndAt: 90 },
    deck: 'B', from: null, seconds: 0, owner: 'manual',
  });
  assert.deepStrictEqual(calls.seeks.map((e) => e.sec), [12], 'play() se place au début de la plage');
  assert.strictEqual(state.stopAt.B, 90, 'play() pose la fin de la plage');
  assert.strictEqual(win.DeckRuntime.get('B').key, 'yt:direct00001', 'play() enregistre la clé de la voie');
  assert.strictEqual(win.DeckRuntime.ownerOf('B'), 'manual', 'play() enregistre le propriétaire');
  assert.strictEqual(win.DeckRuntime.find('yt:direct00001'), 'B', 'et la voie se retrouve par sa clé');

  // --- 5. Wrapper piped : seekTo retenu avant chargement ----------------
  const src = fs.readFileSync(path.join(ROOT, 'js', 'audio-player.js'), 'utf8');
  assert.ok(/pendingSeek/.test(src), 'le wrapper audio retient un seek demandé avant chargement');
  assert.ok(/pendingSeek !== null/.test(src), 'le seek retenu est appliqué au canplay');
  const seekBlock = src.slice(src.indexOf('seekTo: function (sec)'), src.indexOf('seekTo: function (sec)') + 520);
  assert.ok(/readyState\) >= 1/.test(seekBlock) && /state\.pendingSeek = target/.test(seekBlock),
    'seekTo avant source prête pose pendingSeek au lieu de perdre la position');
  const seekAt = src.indexOf('if (state.pendingSeek !== null)');
  const playAt = src.indexOf('if (state.pendingPlay) {', seekAt);
  assert.ok(seekAt > 0 && playAt > seekAt,
    'au canplay, le seek retenu est appliqué avant la lecture');

  console.log('Piste de compilation : lecture au cue, seek retenu avant chargement.');
})().catch((error) => {
  console.error('FAIL : ' + (error && error.message ? error.message : error));
  process.exit(1);
});
