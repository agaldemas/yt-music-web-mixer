/* English summary: Verify SoundCloud catalog selection and playback-mode transitions. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const ytA = 'UD5y5SbQaos', ytB = 'j9QXpfvgSVk', ytNew = 'lfmxnzJAbl8';
const sc = { id: '88335161', url: 'https://soundcloud.com/artist/track', title: 'Track SC', duration: 246 };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function setup(hasBackend, scPreviewBatch = 0) {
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
      loadVideoById(next) {
        if (next === '339400425') queueMicrotask(() => callbacks.onError({ code: 'preview-only' }));
        else this.cueVideoById(next);
      },
      loadLocalFile(file) { this.file = file; this.time = 0; queueMicrotask(callbacks.onReady); return Promise.resolve(); },
    };
    if (id !== undefined) queueMicrotask(callbacks.onReady);
    return p;
  }
  w.YTWrapper = { STATE: { CUED: 5, PLAYING: 1, PAUSED: 2 }, init() {}, createPlayer(_id, opts) { return player(opts, opts.videoId); } };
  w.SCWrapper = { createPlayer(_id, opts) { return player(opts); } };
  w.AudioPlayer = { createAudioPlayer(_deck, opts) { return player(opts); } };
  w.PipedStreams = { fetchStreamInfo: async () => ({ bestAudio: {} }) };
  let delayed, flagsResponse;
  w.LocalAPI = {
    getHealth: async () => ({ dependencies: { ytDlp: hasBackend }, capabilities: { audio: hasBackend, scPreviewBatch } }),
    fetch: async (url, opts) => {
      if (url.endsWith('/prefetch-flags')) {
        assert.deepEqual(JSON.parse(opts.body).ids, ['339400425', sc.id]);
        return new Promise(resolve => { flagsResponse = () => resolve({ ok: true, json: async () => ({ previewOnly: ['339400425'] }) }); });
      }
      if (url.includes('/search?q=late')) return new Promise(resolve => { delayed = () => resolve({ ok: true, json: async () => ({ results: [sc] }) }); });
      if (url.endsWith('/search?q=pages&page=2')) return { ok: true, json: async () => ({ results: [{ ...sc, id: '42' }], nextCursor: null }) };
      if (url.endsWith('/search?q=pages')) return { ok: true, json: async () => ({ results: [sc], nextCursor: '2' }) };
      if (url.includes('/search?q=preview')) return { ok: true, json: async () => ({ results: [{ ...sc, id: '339400425' }, sc] }) };
      return { ok: true, json: async () => url.includes('/resolve') ? { track: sc } : { results: [sc] } };
    },
  };
  // `app.js` publie la source des voies par `DeckRuntime.setSource` : le module
  // se charge avant lui, comme dans `index.html`.
  w.eval(read('js/deck-runtime.js'));
  for (const name of ['search', 'mixer', 'settings-modal', 'message-send', 'deck-mode', 'deck-dj-controls', 'deck-playback', 'app']) w.eval(read('js/' + name + '.js'));
  return { w, delayed: () => delayed(), finishFlags: () => flagsResponse() };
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
    // Le son reste actif par défaut, comme en IFrame et en DJ : le widget
    // SoundCloud démarre muet en interne, deck-mode l'unmute à l'onReady.
    assert.equal(w.state.muted.A, false, 'voie A non muette en mode SoundCloud');
    assert.equal(w.state.muted.B, false, 'voie B non muette en mode SoundCloud');
    assert.equal($('.deck-mute-btn[data-deck=A]').getAttribute('aria-pressed'), 'true', 'bouton A affiche le son actif');
    assert.equal($('.deck-mute-btn[data-deck=B]').getAttribute('aria-pressed'), 'true', 'bouton B affiche le son actif');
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
    const next = $('#deck-results-toolbar-B .deck-nav-next') || w.document.querySelectorAll('.deck-nav-next')[1];
    const prev = next.parentElement.querySelector('.deck-nav-prev');
    await w.state.searches.B.search('pages');
    assert.equal(next.disabled, false);
    next.click();
    await tick();
    assert.ok($('.deck-results[data-deck=B] [data-video-id="42"]'));
    assert.equal(next.disabled, true);
    prev.click();
    await tick();
    assert.ok($('.deck-results[data-deck=B] [data-video-id="88335161"]'));
    await w.state.searches.B.search('preview');
    const previewCard = $('.deck-results[data-deck=B] [data-video-id="339400425"]');
    assert.equal(previewCard.querySelector('.search-result-preview'), null);
    for (let i = 0; i < 2; i++) {
      previewCard.querySelector('button').click();
      await tick();
    }
    assert.equal(previewCard.querySelectorAll('.search-result-preview').length, 1);
    assert.equal(previewCard.querySelector('.search-result-preview').textContent, 'Extrait uniquement');
    assert.ok(!previewCard.classList.contains('is-active'));
    assert.equal($('.deck-results[data-deck=B] [data-video-id="88335161"] .search-result-preview'), null);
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
    await w.YTMixerApp.loadLocal('A', { file: file });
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
  const experiment = setup(true, 4);
  const e = experiment.w;
  try {
    await tick();
    await e.YTMixerApp.switchResolvedMode('soundcloud');
    const search = () => e.state.searches.A.search('preview');
    const cards = () => e.document.querySelectorAll('.deck-results[data-deck=A] .search-result');
    const badges = () => e.document.querySelectorAll('.search-result-preview');
    await search();
    assert.equal(cards().length, 2, 'les résultats précèdent la vérification');
    assert.equal(badges().length, 0);
    experiment.finishFlags();
    await tick();
    assert.equal(badges().length, 1);
    await e.state.searches.A.search('preview2');
    e.document.querySelector('.deck-results-toggle[data-deck=A]').click();
    e.document.querySelector('.deck-results-toggle[data-deck=A]').click();
    experiment.finishFlags();
    await tick();
    assert.equal(badges().length, 0, 'une réponse périmée reste ignorée après réouverture');
  } finally { e.close(); }
  const localQueue = setup(true);
  const lq = localQueue.w;
  try {
    await tick();
    const file = new lq.File(['audio'], 'LOVANA.mp3', { type: 'audio/mpeg' });
    lq.state.resolvedMode = 'piped';
    lq.state.sourceKind.A = 'local';
    lq.state.videoIds.A = '';
    lq.state.localFiles.A = file;
    lq.state.localQueuePaths.A = '__picked__/one/LOVANA.mp3';
    lq.state.players.A.lastLocalTitle = 'LOVANA - Pitiky';
    lq.state.players.A.lastLocalArtist = 'LOVANA';
    lq.state.players.A.getDuration = () => 186;
    let queued = null;
    lq.QueuePanel = { add: async item => { queued = item; return { ok: true }; } };
    lq.document.querySelector('.deck-msg-send[data-deck=A]').click();
    assert.equal(lq.document.getElementById('msg-send-modal').hidden, false, 'fichier local ouvre les cues sans messagerie');
    lq.document.getElementById('msg-cue-slider').value = '12';
    lq.document.getElementById('msg-cue-end').value = '90';
    lq.document.getElementById('msg-send-confirm').click();
    await tick(); await tick();
    assert.equal(queued.src, 'local', 'fichier local envoyé directement à la playlist');
    assert.equal(queued.path, '__picked__/one/LOVANA.mp3', 'chemin local persistable transmis');
    assert.equal(queued.title, 'LOVANA - Pitiky', 'titre ID3 conservé');
    assert.equal(queued.cueAt, 12, 'cue de départ conservé');
    assert.equal(queued.cueEndAt, 90, 'cue de fin conservé');
  } finally { lq.close(); }

  const mobileAdd = setup(true);
  const ma = mobileAdd.w;
  const mobileAdds = [];
  let mobileMessageSends = 0;
  ma.ReactNativeWebView = { postMessage() {} };
  ma.DeckMessages = {
    start: () => {},
    head: () => null,
    pending: () => 0,
    isEnabled: () => true,
    claim: async () => ({ next: null }),
    send: () => { mobileMessageSends++; return Promise.reject(new Error('HTTP 501 not_implemented')); },
  };
  ma.QueuePanel = { init() {}, add: async item => { mobileAdds.push(item); return { ok: true }; } };
  try {
    ma.state.resolvedMode = 'piped';
    ma.state.sourceKind.A = 'youtube';
    ma.state.videoIds.A = ytA;
    ma.state.videoInfo.A = { provider: 'youtube', id: ytA, title: 'Deck track', url: 'https://youtu.be/' + ytA };
    await tick();
    ma.state.players.A.getDuration = () => 213;
    ma.state.players.A.getCurrentTime = () => 40;
    ma.document.querySelector('.deck-msg-send[data-deck=A]').click();
    assert.equal(ma.document.getElementById('msg-send-title').textContent, '♫ Ajouter à la playlist',
      'sur mobile, le modal du deck indique un ajout local, pas un envoi inter-fenêtres');
    ma.document.getElementById('msg-cue-slider').value = '12';
    ma.document.getElementById('msg-cue-end').value = '90';
    ma.document.getElementById('msg-send-confirm').click();
    await tick(); await tick();
    assert.equal(mobileMessageSends, 0, 'l’ajout mobile ne dépend pas de /api/msg/send');
    assert.equal(mobileAdds.length, 1, 'la piste du deck est ajoutée directement à QueuePanel');
    assert.equal(mobileAdds[0].src, 'yt');
    assert.equal(mobileAdds[0].id, ytA);
    assert.equal(mobileAdds[0].cueAt, 12);
    assert.equal(mobileAdds[0].cueEndAt, 90);

    ma.state.sourceKind.A = 'local';
    ma.state.videoIds.A = '';
    ma.state.localFiles.A = '/api/mobile-folder/file?path=Album%2FTrack.mp3';
    ma.state.localQueuePaths.A = '';
    ma.state.players.A.lastLocalPath = 'Album/Track.mp3';
    ma.state.players.A.lastLocalTitle = 'SAF Track';
    ma.document.querySelector('.deck-msg-send[data-deck=A]').click();
    ma.document.getElementById('msg-send-confirm').click();
    await tick(); await tick();
    assert.equal(mobileAdds[1].src, 'local', 'un fichier SAF du deck est ajouté comme entrée locale');
    assert.equal(mobileAdds[1].path, 'Album/Track.mp3', 'le chemin SAF du lecteur est conservé pour la playlist');
  } finally { ma.close(); }
  console.log('Modes : clavier, délai de recherche, mix YT/SC, sélection explicite, fichier local, playlist mobile et Piped vérifiés.');
})().catch(err => { console.error(err); process.exitCode = 1; });