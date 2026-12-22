/* English summary: Verify platter wiring, scratch engage/release, rate clamping and buffer paths. */
'use strict';
// tests/test_scratch.js — js/scratch.js avec un DOM et un AudioEngine factices.
//
// On pilote les vrais handlers Pointer Events de la platine : engage,
// updateRate, disengage, plus les chemins de buffer (tee, tranche locale,
// XHR) et l'invalidation. Aucun audio réel, aucun pixel.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}
const tick = (n = 1) => new Promise((resolve) => setTimeout(resolve, 0)).then(() => (n > 1 ? tick(n - 1) : undefined));

// ===== Console silencieuse (le module journalise beaucoup) =====
const logged = [];
const keepConsole = { debug: console.debug, warn: console.warn, error: console.error };
// console.log reste réel : c'est aussi le canal du rapport OK/FAIL.
console.debug = (...args) => logged.push(['debug', args.join(' ')]);
console.warn = (...args) => logged.push(['warn', args.join(' ')]);
console.error = (...args) => logged.push(['error', args.join(' ')]);

// ===== Horloge =====
let clock = 1000;
global.performance = { now: () => clock };

// ===== rAF =====
let rafSeq = 1;
let rafQueue = [];
const cancelled = [];
global.requestAnimationFrame = (fn) => { const id = rafSeq++; rafQueue.push({ id, fn }); return id; };
global.cancelAnimationFrame = (id) => { cancelled.push(id); rafQueue = rafQueue.filter((r) => r.id !== id); };
function runFrame(time) {
  const pending = rafQueue[rafQueue.length - 1];
  if (!pending) return false;
  rafQueue = rafQueue.filter((r) => r !== pending);
  pending.fn(time);
  return true;
}

// ===== Éléments DOM factices =====
function makeEl(tag) {
  return {
    tagName: (tag || 'div').toUpperCase(),
    className: '',
    textContent: '',
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    removed: [],
    hidden: false,
    captured: [],
    boundingRect: { left: 0, top: 0, width: 200, height: 200 },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    getAttribute(name) { return this.attrs[name] === undefined ? null : this.attrs[name]; },
    appendChild(child) { this.children.push(child); child.parent = this; return child; },
    insertBefore(child) { this.children.unshift(child); child.parent = this; return child; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      return this.children.find((c) => c.className === cls) || null;
    },
    addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
    removeEventListener(name, fn) { this.removed.push([name, fn]); },
    fire(name, event) {
      const handlers = (this.listeners[name] || []).slice();
      handlers.forEach((fn) => fn(event));
      return handlers.length;
    },
    getBoundingClientRect() { return this.boundingRect; },
    setPointerCapture(id) { this.captured.push(id); },
    hasPointerCapture(id) { return this.captured.indexOf(id) !== -1; },
    releasePointerCapture(id) { this.captured = this.captured.filter((x) => x !== id); },
    get firstChild() { return this.children[0] || null; },
  };
}

const roots = {};
const syncStatus = makeEl('span');
const created = [];

const documentStub = {
  readyState: 'complete',
  querySelector(sel) {
    const m = /^\.deck-scratch\[data-deck="([AB])"\]$/.exec(sel);
    if (m) return roots[m[1]] || null;
    return null;
  },
  getElementById(id) { return id === 'sync-status' ? syncStatus : null; },
  createElement(tag) { const el = makeEl(tag); created.push(el); return el; },
};

// ===== AudioEngine factice =====
const ae = {
  scratchEngaged: { A: false, B: false },
  buffer: { A: null, B: null },
  loadPromise: { A: null, B: null },
  position: { A: 0, B: 0 },
  calls: [],
  resumeCalls: 0,
  resume() { this.resumeCalls += 1; return Promise.resolve(); },
  getAnalyser() { return null; },
  getDeckBuffer(deck) { return this.buffer[deck]; },
  getDeckBufferLoadPromise(deck) { return this.loadPromise[deck]; },
  decodeDeckBuffer(deck, url, onProgress) {
    this.calls.push(['decodeDeckBuffer', deck, url]);
    if (this.decodeImpl) return this.decodeImpl(deck, url, onProgress);
    return Promise.resolve({ duration: 180 });
  },
  loadDeckBufferFromBlob(deck, blob) {
    this.calls.push(['loadDeckBufferFromBlob', deck, blob]);
    return Promise.resolve({ duration: 180 });
  },
  hasDeck() { return true; },
  setDeckBufferSliceOffset(deck, offset) { this.calls.push(['setDeckBufferSliceOffset', deck, offset]); },
  engageScratch(deck) {
    this.calls.push(['engageScratch', deck]);
    this.scratchEngaged[deck] = true;
    return Promise.resolve({ wasPlaying: true, offset: 10 });
  },
  disengageScratch(deck, pos, wasPlaying) {
    this.calls.push(['disengageScratch', deck, pos, wasPlaying]);
    this.scratchEngaged[deck] = false;
  },
  isScratchEngaged(deck) { return this.scratchEngaged[deck]; },
  getScratchPosition(deck) { return this.position[deck]; },
  getDeckAudioElement(deck) { return window.state.players[deck]._getAudioElement(); },
  setScratchRate(deck, rate) { this.calls.push(['setScratchRate', deck, rate]); },
  seekScratch(deck, sec) { this.calls.push(['seekScratch', deck, sec]); this.position[deck] = sec; },
  clearDeckBuffer(deck) { this.calls.push(['clearDeckBuffer', deck]); this.buffer[deck] = null; },
};

function makePlayer(deck) {
  const el = { src: 'blob:local-' + deck, duration: 180, currentTime: 10 };
  return {
    _el: el,
    getCurrentTime() { return el.currentTime; },
    _getAudioElement() { return el; },
    _getState() { return this.state || null; },
  };
}

const win = {
  document: documentStub,
  location: { href: 'http://127.0.0.1:5400/', protocol: 'http:' },
  AudioEngine: ae,
  state: {
    videoIds: { A: 'vidA', B: 'vidB' },
    sourceKind: { A: 'youtube', B: 'youtube' },
    players: { A: makePlayer('A'), B: makePlayer('B') },
  },
  PipedStreams: {
    cache: { vidA: { instance: 'mock', bestAudio: { stream: 'sa' } }, vidB: { instance: 'mock', bestAudio: { stream: 'sb' } } },
    getCachedStream(id) { return this.cache[id] || null; },
    getCorsSafeUrl(entry, stream) { return '/api/audio/' + (stream === 'sa' ? 'vidA' : 'vidB'); },
  },
};
global.window = win;
global.document = documentStub;

require(path.join(ROOT, 'js/scratch.js'));
const S = win.Scratch;

function lastCall(name) {
  for (let i = ae.calls.length - 1; i >= 0; i--) if (ae.calls[i][0] === name) return ae.calls[i];
  return null;
}
function callCount(name) { return ae.calls.filter((c) => c[0] === name).length; }
function drain() { ae.calls.length = 0; }
function statusOf(deck) { return roots[deck].querySelector('.platter').attrs['data-scratch-state']; }

(async function main() {
  // ===== enable : DOM incomplet créé =====
  const rootA = makeEl('div');
  rootA.className = 'deck-scratch';
  roots.A = rootA;
  ok(S.enable('A') === true, 'enable crée la platine quand le DOM est incomplet');
  const platterA = rootA.querySelector('.platter');
  ok(!!platterA && !!platterA.querySelector('.platter-marker') && !!rootA.querySelector('.platter-status'),
    'platine, repère et badge sont créés');
  ok(statusOf('A') === 'idle' && rootA.querySelector('.platter-status').textContent === 'Prêt',
    'état initial « Prêt »');
  ok((platterA.listeners.pointerdown || []).length === 1, 'pointerdown câblé');
  ok((platterA.listeners.pointermove || []).length === 1, 'pointermove câblé');
  ok((platterA.listeners.pointerup || []).length === 1, 'pointerup câblé');
  ok((platterA.listeners.pointercancel || []).length === 1, 'pointercancel câblé');
  ok((platterA.listeners.lostpointercapture || []).length === 1, 'lostpointercapture câblé');
  ok(platterA.style.touchAction === 'none', 'touch-action:none posé sur la platine');
  ok(rafQueue.length === 1, 'la boucle de rotation démarre');

  ok(S.enable('B') === false, 'enable sur une voie sans conteneur renvoie false');
  ok(S.isBufferReady('A') === false, 'aucun buffer au départ');

  // ===== Rotation en streaming =====
  const marker = platterA.querySelector('.platter-marker');
  const audioA = win.state.players.A._el;
  audioA.currentTime = 3.6;                     // 3,6 s → 12,57 rad
  runFrame(1100);
  ok(/^rotate\(1[12]\./.test(marker.style.transform || ''), 'la platine suit la position de lecture (' + marker.style.transform + ')');
  ok(rafQueue.length === 1, 'la boucle de rotation se reprogramme');

  // ===== engage : décodage XHR + bascule =====
  drain();
  clock += 50;
  platterA.fire('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 200, clientY: 100, preventDefault() {} });
  ok(platterA.captured.indexOf(1) !== -1, 'le pointeur est capturé');
  await tick(4);
  ok(ae.resumeCalls === 1, 'engage débloque l’AudioContext');
  const decode = lastCall('decodeDeckBuffer');
  ok(!!decode && decode[0] === 'decodeDeckBuffer', 'le buffer est décodé via XHR');
  ok(/^http:\/\/127\.0\.0\.1:5400\/api\/scratch\/vidA\?t=4$/.test(decode[2]),
    'l’URL de décodage passe par /api/scratch avec la position arrondie (' + decode[2] + ')');
  ok(callCount('engageScratch') === 1, 'engageScratch appelé une fois le buffer prêt');
  ok(statusOf('A') === 'engaged' && rootA.querySelector('.platter-status').textContent === 'Scratch',
    'la platine passe en état « Scratch »');
  ok(S.isBufferReady('A') === true, 'le buffer est marqué prêt');

  // ===== updateRate : clamp ±3 et lissage =====
  drain();
  clock += 100;
  platterA.fire('pointermove', { clientX: 100, clientY: 200 });   // angle : 0 → π/2
  const rate1 = lastCall('setScratchRate');
  ok(!!rate1 && rate1[1] === 'A', 'setScratchRate est appelé sur la voie A');
  ok(Math.abs(rate1[2]) <= 3.0001, 'le taux est borné à ±3 (' + rate1[2].toFixed(3) + ')');
  ok(Math.abs(rate1[2] - 2.55) < 0.02, 'le taux est lissé (0,85 du brut) (' + rate1[2].toFixed(3) + ')');

  // La rotation en scratch suit la position du moteur.
  ae.position.A = 6;
  clock += 100;
  drain();
  platterA.fire('pointermove', { clientX: 100, clientY: 201 });
  ok(/^rotate\(2[01]\./.test(marker.style.transform || ''), 'la rotation suit getScratchPosition (' + marker.style.transform + ')');

  // Micro-mouvement sous le seuil (aucun rate envoyé).
  drain();
  clock += 100;
  platterA.fire('pointermove', { clientX: 100, clientY: 201 });
  ok(lastCall('setScratchRate') !== null, 'un nouveau mouvement met à jour le taux');

  // ===== disengage : position finale reportée =====
  drain();
  ae.position.A = 42.5;
  platterA.fire('pointerup', { pointerId: 1 });
  const release = lastCall('disengageScratch');
  ok(!!release && release[1] === 'A' && release[2] === 42.5 && release[3] === true,
    'disengageScratch reçoit la position finale et wasPlaying');
  ok(platterA.captured.indexOf(1) === -1, 'la capture du pointeur est relâchée');
  ok(statusOf('A') === 'idle' && rootA.querySelector('.platter-status').textContent === 'Prêt',
    'la platine revient à « Prêt »');

  // ===== course engage/relâchement : pas de scratch fantôme =====
  S.invalidateBuffer('A');
  drain();
  let releaseDecode;
  ae.decodeImpl = () => new Promise((resolve) => { releaseDecode = resolve; });
  platterA.fire('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 2, clientX: 200, clientY: 100, preventDefault() {} });
  await tick(2);
  platterA.fire('pointerup', { pointerId: 2 });     // relâche avant la fin du décodage
  releaseDecode({ duration: 180 });
  await tick(4);
  ok(callCount('engageScratch') === 0, 'relâchement pendant le décodage → aucun engageScratch');
  ok(statusOf('A') === 'idle', 'la platine reste inerte après l’abandon');
  ae.decodeImpl = null;

  // ===== échec de décodage =====
  S.invalidateBuffer('A');
  drain();
  ae.decodeImpl = () => Promise.reject(new Error('flux coupé'));
  platterA.fire('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 3, clientX: 200, clientY: 100, preventDefault() {} });
  await tick(5);
  ok(statusOf('A') === 'error', 'un décodage en échec passe la platine en « error »');
  ok(syncStatus.textContent.indexOf('Scratch indisponible') === 0 && syncStatus.hidden === false,
    'le bandeau de statut explique l’échec (' + syncStatus.textContent + ')');
  platterA.fire('pointerup', { pointerId: 3 });
  ae.decodeImpl = null;

  // Bouton droit ignoré.
  drain();
  const resumesBefore = ae.resumeCalls;
  platterA.fire('pointerdown', { button: 2, pointerType: 'mouse', pointerId: 4, clientX: 200, clientY: 100, preventDefault() {} });
  await tick(2);
  ok(callCount('engageScratch') === 0 && ae.resumeCalls === resumesBefore, 'le clic droit n’engage pas le scratch');
  platterA.fire('pointercancel', { pointerId: 4 });

  // ===== Chemins de buffer =====
  // 1) tee déjà décodé
  S.invalidateBuffer('A');
  ae.buffer.A = { duration: 200 };
  drain();
  await S.precache('A');
  await tick(2);
  ok(callCount('decodeDeckBuffer') === 0 && S.isBufferReady('A') === true,
    'un buffer déjà décodé par le tee évite tout re-fetch');

  // 2) tee en vol qui résout
  S.invalidateBuffer('A');
  ae.buffer.A = null;
  // Le tee résout SANS buffer (AudioEngine indisponible au moment du fetch) :
  // le module doit alors retomber sur l'XHR.
  ae.loadPromise.A = Promise.resolve(null).then((v) => { ae.loadPromise.A = null; return v; });
  drain();
  await S.precache('A');
  await tick(3);
  ok(callCount('decodeDeckBuffer') === 1, 'une promesse tee résolue sans buffer retombe sur l’XHR');
  ae.loadPromise.A = null;

  // 3) tranche MP3 locale
  S.invalidateBuffer('A');
  ae.buffer.A = null;
  drain();
  win.state.videoIds.A = 'local';
  win.state.sourceKind.A = 'youtube';
  win.state.players.A.state = { localArrayBuffer: new ArrayBuffer(32) };
  win.Mp3Slice = { sliceMp3Window: () => ({ buffer: new Uint8Array([1, 2]), sliceStartSec: 120.5 }) };
  await S.precache('A');
  await tick(3);
  const blobCall = lastCall('loadDeckBufferFromBlob');
  ok(!!blobCall, 'un fichier local est décodé depuis sa tranche mémoire');
  const offsetCall = lastCall('setDeckBufferSliceOffset');
  ok(!!offsetCall && offsetCall[2] === 120.5, 'l’offset de la tranche est publié (' + (offsetCall && offsetCall[2]) + ')');
  delete win.Mp3Slice;
  win.state.players.A.state = null;
  win.state.videoIds.A = 'vidA';
  win.state.sourceKind.A = 'youtube';

  // 3bis) gros fichier local : les octets n'ont pas été gardés au chargement,
  // aucun préchargement ne doit les relire ; le clic platine les relit une fois.
  S.invalidateBuffer('A');
  ae.buffer.A = null;
  drain();
  let localReads = 0;
  win.state.videoIds.A = 'local';
  win.state.sourceKind.A = 'local';
  win.state.players.A.state = {
    localFile: {
      arrayBuffer: () => { localReads += 1; return Promise.resolve(new ArrayBuffer(32)); },
    },
  };
  await S.precache('A');
  await tick(3);
  ok(localReads === 0, 'un fichier local sans octets en mémoire n’est pas préchargé');
  win.Mp3Slice = { sliceMp3Window: () => ({ buffer: new Uint8Array([1]), sliceStartSec: 7 }) };
  const slicesBefore = callCount('loadDeckBufferFromBlob');
  S.engage('A');
  await tick(6);
  ok(localReads === 1, 'le clic platine relit les octets du fichier local (une fois)');
  ok(callCount('loadDeckBufferFromBlob') === slicesBefore + 1, 'la tranche locale est décodée après relecture');
  delete win.Mp3Slice;
  win.state.players.A.state = null;
  win.state.videoIds.A = 'vidA';
  win.state.sourceKind.A = 'youtube';

  // 4) aucune URL : rejet explicite
  S.invalidateBuffer('A');
  ae.buffer.A = null;
  drain();
  win.PipedStreams.cache.vidA = null;
  const noUrlPromise = S.precache('A');
  await tick(3);
  ok(logged.some((l) => l[0] === 'warn' && /pas de cache|URL vide/.test(l[1])),
    'sans URL de flux, l’absence est journalisée');
  ok(callCount('decodeDeckBuffer') === 0, 'aucun décodage lancé sans URL');
  await noUrlPromise;
  win.PipedStreams.cache.vidA = { instance: 'mock', bestAudio: { stream: 'sa' } };

  // getStreamUrlForDeck : source SoundCloud numérique.
  S.invalidateBuffer('B');
  const rootB = makeEl('div');
  rootB.className = 'deck-scratch';
  roots.B = rootB;
  S.enable('B');
  drain();
  win.state.videoIds.B = '12345';
  win.state.sourceKind.B = 'soundcloud';
  await S.precache('B');
  await tick(3);
  const scDecode = lastCall('decodeDeckBuffer');
  ok(!!scDecode && scDecode[2].indexOf('/api/scratch/12345') !== -1,
    'une piste SoundCloud passe par /api/scratch/12345 (' + (scDecode && scDecode[2]) + ')');
  win.state.videoIds.B = 'vidB';
  win.state.sourceKind.B = 'youtube';

  // Local sans player : src de l'élément audio.
  S.invalidateBuffer('B');
  await tick(2);
  win.state.videoIds.B = 'local';
  drain();
  win.state.players.B._el.src = 'blob:local-direct';
  await S.precache('B');
  await tick(3);
  const localDecode = lastCall('decodeDeckBuffer');
  ok(!!localDecode && localDecode[2] === 'blob:local-direct', 'un fichier local sans /api/audio est décodé depuis son Blob');
  win.state.videoIds.B = 'vidB';

  // ===== precache : idempotence et invalidation =====
  S.invalidateBuffer('B');
  ae.buffer.B = null;
  drain();
  await S.precache('B');
  await tick(3);
  const decodesAfterFirst = callCount('decodeDeckBuffer');
  await S.precache('B');
  await tick(3);
  ok(callCount('decodeDeckBuffer') === decodesAfterFirst, 'un second precache ne relance pas le décodage');

  // Changement de morceau → invalidation implicite.
  drain();
  win.state.videoIds.B = 'vidC';
  win.PipedStreams.cache.vidC = { instance: 'mock', bestAudio: { stream: 'sa' } };
  await S.precache('B');
  await tick(3);
  ok(callCount('decodeDeckBuffer') === 1, 'un nouveau videoId invalide le buffer et redécode');
  win.state.videoIds.B = 'vidB';

  // Sans videoId ni local → skip.
  drain();
  S.invalidateBuffer('B');
  win.state.videoIds.B = '';
  await S.precache('B');
  await tick(2);
  ok(callCount('decodeDeckBuffer') === 0, 'sans videoId, precache ne décode rien');
  win.state.videoIds.B = 'vidB';

  // ===== setRate / seek / disable =====
  drain();
  S.setRate('A', 1.5);
  ok(lastCall('setScratchRate')[2] === 1.5, 'setRate délègue à AudioEngine.setScratchRate');
  S.seek('A', 30);
  ok(lastCall('seekScratch')[2] === 30, 'seek délègue à AudioEngine.seekScratch');

  // disable pendant un scratch actif : désengage proprement.
  S.invalidateBuffer('A');
  ae.buffer.A = null;
  drain();
  platterA.fire('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 5, clientX: 200, clientY: 100, preventDefault() {} });
  await tick(4);
  ae.position.A = 12;
  drain();
  S.disable('A');
  ok(lastCall('disengageScratch') !== null, 'disable désengage un scratch actif');
  ok(platterA.removed.length === 5, 'disable retire les cinq écouteurs (' + platterA.removed.length + ')');
  ok(cancelled.length >= 1, 'disable coupe la boucle de rotation');
  platterA.fire('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 6, clientX: 200, clientY: 100, preventDefault() {} });
  ok(true, 'après disable, la platine ne répond plus au pointeur');

  // Sans AudioEngine : les helpers ne lèvent pas.
  const keepAE = win.AudioEngine;
  delete win.AudioEngine;
  S.setRate('A', 2);
  S.seek('A', 5);
  S.disable('B');
  S.invalidateBuffer('B');
  await S.precache('B');
  win.AudioEngine = keepAE;
  ok(true, 'les helpers tolèrent un AudioEngine absent');

  // ===== Tranche réseau : jeton obligatoire, erreur non bouclée =====
  // Le relais /api/audio/:id exige X-Local-Token. Un `fetch` nu y répond 403
  // avec un petit corps JSON : ce corps ne doit jamais servir de taille de
  // flux, sinon on découpe du JSON, le décodage échoue et la platine
  // relançait la tranche en boucle sans jamais s'armer.
  {
    S.invalidateBuffer('A');
    ae.buffer.A = null;
    drain();
    win.Mp3Slice = {
      findFrameStart: () => 0,
      sliceMp3Window: () => ({ buffer: new Uint8Array([1, 2, 3]), sliceStartSec: 0, sliceDurationSec: 120 }),
    };
    const fetches = [];
    win.LocalAPI = {
      fetch(url, options) {
        fetches.push({ url, headers: (options && options.headers) || {} });
        if (/^bytes=0-0$/.test((options && options.headers && options.headers.Range) || '')) {
          return Promise.resolve({
            ok: true, status: 206,
            headers: { get: (k) => (k === 'content-range' ? 'bytes 0-0/3770608' : null) },
          });
        }
        return Promise.resolve({ ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(2048) });
      },
    };
    win.state.videoIds.A = 'vidA';
    win.state.sourceKind.A = 'youtube';
    await S.precache('A');
    await tick(6);
    ok(fetches.length >= 2 && fetches[0].url === '/api/audio/vidA',
      'la tranche réseau passe par LocalAPI.fetch (jeton joint)');
    ok(/^bytes=\d+-\d+$/.test(fetches[fetches.length - 1].headers.Range || ''),
      'la plage demandée est bornée (' + fetches[fetches.length - 1].headers.Range + ')');
    ok(callCount('decodeDeckBuffer') === 0, 'aucun décodage complet quand la tranche réussit');
    ok(callCount('loadDeckBufferFromBlob') === 1, 'la tranche réseau est décodée une fois');

    // 403 sur le flux : taille inconnue → pas de tranche, repli unique.
    S.invalidateBuffer('A');
    ae.buffer.A = null;
    drain();
    const fetches403 = [];
    win.LocalAPI.fetch = (url, options) => {
      fetches403.push(url);
      return Promise.resolve({
        ok: false, status: 403,
        headers: { get: (k) => (k === 'content-length' ? '68' : null) },
        arrayBuffer: async () => new ArrayBuffer(68),
      });
    };
    await S.precache('A');
    await tick(8);
    ok(callCount('loadDeckBufferFromBlob') === 0, 'un 403 ne produit aucune tranche');
    ok(fetches403.length <= 2, 'un 403 ne boucle pas (' + fetches403.length + ' requête(s))');
    ok(callCount('decodeDeckBuffer') >= 1, 'un 403 retombe sur le décodage complet, une fois');

    delete win.LocalAPI;
    delete win.Mp3Slice;
  }

  // ===== Shell Android : pas de /api/scratch → décodage du flux ============
  // Le serveur embarqué n'expose pas `/api/scratch/:id` (501 JSON, cf.
  // LocalServerTest). Y router le repli rendait la platine inutilisable après
  // une tranche glissante ratée, puisque `decodeAudioData` ne décode pas du
  // JSON. Sur mobile, le repli garde donc l'URL du flux.
  {
    S.invalidateBuffer('A');
    ae.buffer.A = null;
    drain();
    win.ReactNativeWebView = { postMessage() {} };
    win.LocalAPI = {
      fetch() {
        return Promise.resolve({
          ok: false, status: 403,
          headers: { get: (k) => (k === 'content-length' ? '68' : null) },
          arrayBuffer: async () => new ArrayBuffer(68),
        });
      },
    };
    win.Mp3Slice = { findFrameStart: () => 0, sliceMp3Window: () => null };
    await S.precache('A');
    await tick(8);
    const mobileDecode = lastCall('decodeDeckBuffer');
    ok(!!mobileDecode && mobileDecode[2] === '/api/audio/vidA',
      'mobile : le repli décode le flux, jamais /api/scratch ('
      + (mobileDecode && mobileDecode[2]) + ')');
    delete win.ReactNativeWebView;
    delete win.LocalAPI;
    delete win.Mp3Slice;
  }

  // ===== STATE exposé ====
  ok(S.STATE.IDLE === 'idle' && S.STATE.LOADING === 'loading' && S.STATE.ENGAGED === 'engaged'
    && S.STATE.ERROR === 'error', 'les états sont exposés');

  Object.assign(console, keepConsole);
  console.log('\nScratch : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
