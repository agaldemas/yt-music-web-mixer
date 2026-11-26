'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const ytA = 'UD5y5SbQaos', ytB = 'j9QXpfvgSVk', ytNew = 'lfmxnzJAbl8';
const sc = { id: '88335161', url: 'https://soundcloud.com/artist/track', title: 'Track SC', duration: 246 };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function setup(hasBackend) {
  const dom = new JSDOM(read('index.html'), { url: 'http://127.0.0.1:5400/', runScripts: 'outside-only' });
  const w = dom.window;
  w.eval(read('js/config.js'));
  w.localStorage.setItem('lastVideoIdA', ytA);
  w.localStorage.setItem('lastVideoIdB', ytB);
  w.localStorage.setItem('playerMode', 'iframe');
  function player(callbacks, id) {
    const p = { id, time: 0, playing: false, seekTo(s) { this.time = s; }, getCurrentTime() { return this.time; },
      playVideo() { this.playing = true; }, pauseVideo() { this.playing = false; },
      getPlayerState() { return this.playing ? 1 : 2; }, mute() {}, unMute() {}, setVolume() {}, dispose() {},
      cueVideoById(next) { this.id = next; this.time = 0; this.playing = false; queueMicrotask(callbacks.onReady); },
      loadVideoById(next) { this.cueVideoById(next); },
      loadLocalFile(file) { this.file = file; this.time = 0; queueMicrotask(callbacks.onReady); return Promise.resolve(); },
    };
    if (id !== undefined) queueMicrotask(callbacks.onReady);
    return p;
  }
  w.YTWrapper = { STATE: { CUED: 5, PLAYING: 1, PAUSED: 2 }, init() {}, createPlayer(_id, opts) { return player(opts, opts.videoId); } };
  w.SCWrapper = { createPlayer(_id, opts) { return player(opts); } };
  w.AudioPlayer = { createAudioPlayer(_deck, opts) { return player(opts); } };
  w.PipedStreams = { fetchStreamInfo: async () => ({ bestAudio: {} }) };
  let delayed;
  w.LocalAPI = {
    getHealth: async () => ({ dependencies: { ytDlp: hasBackend }, capabilities: { audio: hasBackend } }),
    fetch: async url => {
      if (url.includes('/search?q=late')) return new Promise(resolve => { delayed = () => resolve({ ok: true, json: async () => ({ results: [sc] }) }); });
      return { ok: true, json: async () => url.includes('/resolve') ? { track: sc } : { results: [sc] } };
    },
  };
  for (const name of ['search', 'mixer', 'app']) w.eval(read('js/' + name + '.js'));
  return { w, delayed: () => delayed() };
}

(async function () {
  const { w, delayed } = setup(true);
  const $ = selector => w.document.querySelector(selector);
  const deck = name => w.state.players[name];
  try {
    await tick();
    assert.equal(w.state.resolvedMode, 'iframe');
    const menu = $('#player-mode-menu');
    const trigger = $('#player-mode-btn');
    trigger.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    assert.equal(menu.hidden, false);
    assert.equal(w.document.activeElement.dataset.mode, 'iframe');
    w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    assert.equal(w.document.activeElement.dataset.mode, 'soundcloud');
    w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(menu.hidden, true);
    assert.equal(w.document.activeElement, trigger);
    assert.equal(await w.YTMixerApp.switchResolvedMode('soundcloud'), true);
    await w.state.searches.B.search('https://youtu.be/' + ytB);
    assert.equal(w.state.videoIds.B, '');
    const late = w.state.searches.B.search('late');
    assert.equal(await w.YTMixerApp.switchResolvedMode('piped'), true);
    delayed();
    await late;
    assert.equal($('.deck-results[data-deck=B] .search-result'), null, 'réponse SC ignorée après la bascule');
    await w.state.searches.A.search('https://youtu.be/' + ytA);
    await w.state.searches.B.search(sc.url);
    await tick();
    assert.equal(w.state.sourceKind.B, 'soundcloud');
    assert.equal(w.localStorage.getItem('lastVideoIdB'), ytB);
    deck('B').seekTo(48);
    deck('B').playVideo();
    assert.equal(await w.YTMixerApp.switchResolvedMode('iframe'), true);
    assert.equal(w.state.videoIds.B, ytB);
    assert.equal(deck('B').getCurrentTime(), 0);
    assert.equal(deck('B').playing, false);
    await w.YTMixerApp.switchResolvedMode('piped');
    assert.equal(w.state.videoIds.B, sc.id);
    assert.equal(w.state.videoIds.A, ytA);
    assert.equal(deck('B').getCurrentTime(), 48);
    assert.equal(deck('B').playing, true);
    assert.equal($('.search-mode-btn[data-deck=B]').textContent, 'SC');
    const current = deck('B');
    $('.search-mode-btn[data-deck=B]').click();
    assert.equal($('.search-mode-btn[data-deck=B]').textContent, 'YT');
    assert.equal(deck('B'), current);
    await w.YTMixerApp.switchResolvedMode('iframe');
    await w.state.searches.B.search('https://youtu.be/' + ytNew);
    await tick();
    await w.YTMixerApp.switchResolvedMode('piped');
    assert.equal(w.state.videoIds.B, ytNew, 'sélection explicite prioritaire sur le snapshot DJ');
    const file = new w.File(['audio'], 'local.mp3');
    await w.YTMixerApp.loadLocalFile('A', file);
    deck('A').seekTo(12);
    await w.YTMixerApp.switchResolvedMode('soundcloud');
    assert.equal(w.state.videoIds.A, '');
    await w.YTMixerApp.switchResolvedMode('piped');
    assert.equal(deck('A').file, file);
    assert.equal(deck('A').getCurrentTime(), 12);
    assert.equal(w.state.videoIds.B, ytNew, 'voie vide en widget ne perd pas le morceau DJ');
  } finally { w.close(); }
  const offline = setup(false).w;
  try {
    await tick();
    assert.equal(offline.document.querySelector('#player-mode-menu [data-mode=soundcloud]').hidden, true);
    assert.equal(await offline.YTMixerApp.switchResolvedMode('soundcloud'), false);
    assert.equal(await offline.YTMixerApp.switchResolvedMode('piped'), true, 'Piped reste utilisable sans backend');
  } finally { offline.close(); }
  console.log('Modes : clavier, délai de recherche, mix YT/SC, sélection explicite, fichier local et Piped vérifiés.');
})().catch(err => { console.error(err); process.exitCode = 1; });