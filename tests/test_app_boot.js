/* English summary: Boot the real page in jsdom and verify the app wires itself without errors. */
// tests/test_app_boot.js — Filet de sécurité du découpage de `js/app.js`.
//
// Charge `index.html` puis chaque `<script src>` **dans l'ordre du document**,
// laisse `init()` s'exécuter et vérifie :
//   1. aucune exception, aucune promesse rejetée non gérée ;
//   2. la page est réellement câblée (état global, API publique, écouteurs) ;
//   3. aucun fichier `js/*.js` n'est orphelin (déplacé mais oublié dans le HTML).
//
// C'est le garde-fou des étapes 1 à 6 de `improve-app.js.md` : un module qu'on
// déplace et qu'on oublie de charger casse ce test, pas la démo.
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

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
// Ordre d'exécution = ordre des balises, comme un navigateur.
const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);

// --- 3. Aucun module orphelin ------------------------------------------------
// Tout `js/*.js` doit être chargé par une page du dépôt (index.html ou
// sequencer.html). Un fichier déplacé sans balise `<script>` passerait
// inaperçu partout ailleurs.
const pages = ['index.html', 'sequencer.html']
  .map((p) => fs.readFileSync(path.join(ROOT, p), 'utf8'))
  .join('\n');
const orphans = fs.readdirSync(path.join(ROOT, 'js'))
  .filter((f) => f.endsWith('.js'))
  .filter((f) => !pages.includes('js/' + f));
ok(orphans.length === 0, 'aucun js/*.js orphelin' + (orphans.length ? ' (non chargés : ' + orphans.join(', ') + ')' : ''));

// --- Stubs navigateur --------------------------------------------------------
// jsdom n'implémente ni Web Audio, ni fetch, ni les observers, ni la lecture
// média. Sans ces stubs, `init()` lèverait sur du code qui fonctionne très bien
// dans un vrai navigateur : le test mesurerait jsdom, pas l'application.
function makeDom() {
  const dom = new JSDOM(html, {
    url: 'http://localhost:18734/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;

  const listeners = [];
  const realAdd = win.Element.prototype.addEventListener;
  win.Element.prototype.addEventListener = function (type, handler, opts) {
    listeners.push({ el: this, type });
    return realAdd.call(this, type, handler, opts);
  };
  win.__listeners = listeners;

  const json = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  win.fetch = (url) => {
    const u = String(url);
    if (u.includes('/locales/')) return json({});
    if (u.includes('/api/health')) return json({ ok: true, dependencies: { ytDlp: true }, capabilities: { audio: false, scPreviewBatch: 0 } });
    if (u.includes('/api/queue')) return json({ entries: [] });
    if (u.includes('/api/msg/')) return json({ messages: [] });
    if (u.includes('/api/session')) return json({ token: 'test' });
    return json({});
  };

  // Web Audio : suffisant pour construire et détruire une chaîne.
  const node = () => ({
    connect() { return this; }, disconnect() {},
    gain: { value: 0, setTargetAtTime() {}, setValueCurveAtTime() {}, cancelScheduledValues() {} },
    frequency: { value: 0, setTargetAtTime() {} },
    Q: { value: 0 }, type: 'allpass', fftSize: 2048, smoothingTimeConstant: 0.8,
    getByteFrequencyData() {}, getByteTimeDomainData() {},
  });
  class FakeCtx {
    constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 44100; this.destination = node(); }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createGain() { return node(); }
    createBiquadFilter() { return node(); }
    createAnalyser() { return node(); }
    createMediaElementSource() { return node(); }
    createBufferSource() { return Object.assign(node(), { start() {}, stop() {} }); }
    createMediaStreamSource() { return node(); }
    createWaveShaper() { return node(); }
    createBuffer(ch, frames) { return { getChannelData: () => new Float32Array(frames) }; }
    decodeAudioData() { return Promise.resolve({ duration: 0, numberOfChannels: 2, sampleRate: 44100, getChannelData: () => new Float32Array(0) }); }
    close() { return Promise.resolve(); }
  }
  win.AudioContext = FakeCtx;
  win.webkitAudioContext = FakeCtx;
  win.OfflineAudioContext = FakeCtx;

  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.EventSource = class { constructor() { this.readyState = 0; } addEventListener() {} close() {} };
  win.scrollTo = () => {};
  if (!win.URL.createObjectURL) { win.URL.createObjectURL = () => 'blob:test'; win.URL.revokeObjectURL = () => {}; }

  // <audio> : jsdom lève « Not implemented » sur play/pause/load.
  win.HTMLMediaElement.prototype.play = function () { this.paused = false; return Promise.resolve(); };
  win.HTMLMediaElement.prototype.pause = function () { this.paused = true; };
  win.HTMLMediaElement.prototype.load = function () {};
  Object.defineProperty(win.HTMLMediaElement.prototype, 'duration', { get() { return 0; }, configurable: true });

  // L'API IFrame YouTube n'existe pas ici : `init()` doit simplement rester en
  // attente (il n'attend pas sa réponse pour continuer).
  win.YT = undefined;
  win.YTLoaded = true;

  return dom;
}

function hasListener(win, selector, type) {
  const el = win.document.querySelector(selector);
  if (!el) return false;
  return win.__listeners.some((l) => l.el === el && l.type === type);
}

(async function () {
  const errors = [];
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);

  const dom = makeDom();
  const win = dom.window;
  const origError = win.console.error;
  win.console.error = (...args) => { errors.push(args.join(' ')); origError(...args); };

  for (const src of scripts) {
    const file = path.join(ROOT, src);
    if (!fs.existsSync(file)) { ok(false, 'script présent : ' + src); continue; }
    try {
      win.eval(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      errors.push(src + ' → ' + (e && e.message));
    }
  }
  ok(errors.length === 0, 'aucune exception au chargement des scripts' + (errors.length ? ' → ' + errors.join(' | ') : ''));

  // `init()` est asynchrone (locale + /api/health) : laisser tourner.
  await new Promise((r) => setTimeout(r, 300));

  ok(rejections.length === 0, 'aucune promesse rejetée non gérée' + (rejections.length ? ' → ' + rejections.map((r) => (r && r.message) || String(r)).join(' | ') : ''));

  // --- 2. Page réellement câblée --------------------------------------------
  ok(win.document.querySelectorAll('.deck').length === 2, 'deux decks dans la page');
  ok(!!win.state && typeof win.state === 'object', 'window.state exposé');
  ok(typeof win.updateNowPlaying === 'function', 'window.updateNowPlaying exposé');
  const api = win.YTMixerApp || {};
  const expected = ['applyPitch', 'loadLocal', 'playQueueItem', 'switchResolvedMode', 'cueTrack'];
  const missing = expected.filter((k) => typeof api[k] !== 'function');
  ok(missing.length === 0, 'window.YTMixerApp complet' + (missing.length ? ' (manquants : ' + missing.join(', ') + ')' : ''));
  ok(!!win.state.playerMode, 'mode de lecture résolu au boot');

  // Écouteurs des surfaces qui seront déplacées par les étapes 1 à 5.
  ok(hasListener(win, '#player-mode-btn', 'click'), 'écouteur sur le bouton de mode');
  ok(hasListener(win, '#crossfade', 'input'), 'écouteur sur le crossfader');
  ok(hasListener(win, '#settings-btn', 'click'), 'écouteur sur le bouton Paramètres');
  ok(hasListener(win, '#voiceover-toggle', 'click'), 'écouteur sur le bouton micro');
  ok(hasListener(win, '.deck-mute-btn[data-deck="A"]', 'click'), 'écouteur sur le mute de la voie A');
  ok(hasListener(win, '#queue-open-btn', 'click'), 'écouteur sur l\'ouverture de la playlist');

  // --- Surfaces déjà extraites (étape 1 de improve-app.js.md) --------------
  // La fenêtre Paramètres doit s'ouvrir réellement, pas seulement écouter.
  const settingsModal = win.document.getElementById('settings-modal');
  win.document.getElementById('settings-btn').click();
  await new Promise((r) => setTimeout(r, 20));
  ok(!!settingsModal && settingsModal.hidden === false, 'la fenêtre Paramètres s\'ouvre au clic');

  // Réglages de crossfade : valeurs initiales poussées dans les contrôles.
  const stepPercent = win.document.getElementById('xf-step-percent');
  ok(!!stepPercent && stepPercent.value !== '' && hasListener(win, '#xf-step-percent', 'input'),
    'réglages du crossfade câblés (palier)');
  ok(hasListener(win, '#auto-xf', 'change'), 'case Auto XF câblée');

  // --- Étape 2 : barres de voie et fenêtre « + ajout » ---------------------
  ok(typeof win.MessageSend === 'object' && typeof win.MessageSend.applyToDeck === 'function',
    'window.MessageSend exposé');
  ok(hasListener(win, '.deck-msg-send[data-deck="A"]', 'click'), 'écouteur sur « + ajout » de la voie A');
  ok(hasListener(win, '.deck-msg-btn[data-deck="A"]', 'click'), 'écouteur sur la barre de la voie A');
  // La fenêtre d'envoi s'ouvre sur une piste chargée ; sans piste, elle refuse.
  const sendBtn = win.document.querySelector('.deck-msg-send[data-deck="A"]');
  ok(!!sendBtn && sendBtn.disabled === true, '« + ajout » désactivé sans piste chargée');

  // --- Étape 3 : modes de lecture et cycle de vie des lecteurs --------------
  ok(typeof win.DeckMode === 'object'
    && typeof win.DeckMode.createDeckPlayer === 'function'
    && typeof win.DeckMode.switchTo === 'function', 'window.DeckMode exposé');
  win.document.getElementById('player-mode-btn').click();
  ok(win.document.getElementById('player-mode-menu').hidden === false, 'menu de mode s\'ouvre au clic');
  ok(win.document.querySelectorAll('#player-mode-menu [data-mode]').length === 3,
    'menu de mode liste YouTube, SoundCloud et DJ');

  // --- Étape 4 : contrôles DJ (EQ, gain, pitch, filtre, SYNC BPM) -----------
  ok(typeof win.DeckDj === 'object'
    && typeof win.DeckDj.applyPitch === 'function'
    && typeof win.DeckDj.restoreDeckDj === 'function', 'window.DeckDj exposé');
  ok(hasListener(win, '.deck-dj[data-deck="A"] .dj-band[data-band="low"] .dj-fader', 'input'),
    'fader EQ low de la voie A câblé');
  ok(hasListener(win, '.deck-dj[data-deck="B"] .dj-knob', 'input'), 'knob filtre de la voie B câblé');
  ok(hasListener(win, '#sync-bpm', 'click'), 'bouton SYNC BPM câblé');
  ok(win.document.querySelectorAll('.dj-bpm .dj-reset').length === 2,
    'deux boutons « ↺ » de recalcul BPM créés');

  // --- Étape 5 : lecture (ligne de playlist, fichiers locaux, cue) ----------
  ok(typeof win.DeckPlayback === 'object'
    && typeof win.DeckPlayback.playQueueItem === 'function'
    && typeof win.DeckPlayback.loadLocal === 'function'
    && typeof win.DeckPlayback.stop === 'function', 'window.DeckPlayback exposé (play, next, stop, loadLocal)');
  ok(typeof win.YTMixerApp.playQueueItem === 'function'
    && typeof win.YTMixerApp.loadLocal === 'function'
    && typeof win.YTMixerApp.cueTrack === 'function', 'YTMixerApp réexporte le module de lecture');

  process.removeListener('unhandledRejection', onRejection);

  // Modern Web Guidance (urgency table) : une erreur de lecture bloque la
  // suite de l'écoute, donc assertive — `role="alert"` sur le bandeau du deck,
  // pas une simple région polie.
  const decks = Array.from(dom.window.document.querySelectorAll('.deck-error'));
  if (decks.length !== 2) { failures++; console.error('✗ deux bandeaux de deck attendus'); }
  decks.forEach((el) => {
    if (el.getAttribute('role') !== 'alert') {
      failures++;
      console.error('✗ le bandeau d’erreur du deck doit être annoncé (role="alert")');
    }
  });

  dom.window.close();

  if (failures) {
    console.error(failures + ' vérification(s) en échec.');
    process.exit(1);
  }
  console.log('Amorçage de l\'application : toutes les vérifications passent.');
})();
