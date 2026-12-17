/* English summary: Verify the Android background handoff of YouTube (IFrame) decks to a local audio relay. */
/* Test : js/mobile-background-audio.js
 *
 * Le module relaye une voie YouTube (IFrame) vers un <audio> same-origin quand
 * la page passe en arrière-plan, et rend le son à l'embed au retour. On simule
 * le DOM, le lecteur YouTube et fetch() pour vérifier ce contrat sans
 * navigateur. Point critique : l'embed n'est coupé qu'une fois le relais
 * réellement audible — sinon un MP3 encore en conversion = silence.
 */
'use strict';

const path = require('path');
const PROJECT_ROOT = path.resolve(__dirname, '..');
const MODULE_PATH = path.join(PROJECT_ROOT, 'js/mobile-background-audio.js');

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

/** Environnement DOM + lecteur + fetch stubs, puis chargement du module. */
function makeEnv(options) {
  const opts = Object.assign(
    { mode: 'iframe', mutedA: false, videoA: 'vidA', playing: false, readyState: 3 },
    options,
  );
  const created = [];
  const listeners = {};
  const fetches = [];

  class MockAudio {
    constructor() {
      this.src = '';
      this.volume = 1;
      this.preload = '';
      this.paused = true;
      this.currentTime = 0;
      this.readyState = opts.readyState;
      this.plays = 0;
      this.loads = 0;
      this._events = {};
      created.push(this);
    }
    addEventListener(type, fn) { (this._events[type] = this._events[type] || []).push(fn); }
    removeEventListener(type, fn) {
      this._events[type] = (this._events[type] || []).filter(f => f !== fn);
    }
    emit(type) { (this._events[type] || []).forEach(fn => fn()); }
    play() { this.paused = false; this.plays++; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() { this.loads++; }
    removeAttribute() { this.src = ''; }
  }

  const player = {
    muted: false,
    seeked: null,
    played: false,
    getPlayerState() { return opts.playing ? 1 : 2; },
    getCurrentTime() { return 42.5; },
    getVolume() { return 80; },
    mute() { this.muted = true; },
    unMute() { this.muted = false; },
    seekTo(sec) { this.seeked = sec; },
    playVideo() { this.played = true; },
  };

  delete require.cache[MODULE_PATH];
  global.Audio = MockAudio;
  global.setInterval = function () { return 0; };
  global.fetch = function (url, init) {
    fetches.push({ url, method: (init && init.method) || 'GET' });
    return Promise.resolve({ ok: true, headers: { get: () => null } });
  };
  const realConsole = console;
  global.console = {
    log: realConsole.log.bind(realConsole),
    warn() {}, error() {}, debug() {},
  };
  global.document = {
    hidden: false,
    addEventListener(type, fn) { listeners[type] = fn; },
    querySelectorAll() { return []; },
  };
  global.window = {
    ReactNativeWebView: {},
    state: {
      resolvedMode: opts.mode,
      muted: { A: opts.mutedA, B: false },
      sourceKind: { A: opts.sourceKind || 'youtube', B: 'youtube' },
      videoIds: { A: opts.videoA, B: '' },
      players: { A: player, B: null },
    },
  };

  require(MODULE_PATH);

  return {
    created,
    player,
    fetches,
    console: realConsole,
    setHidden(hidden) {
      global.document.hidden = hidden;
      listeners.visibilitychange();
    },
    setPlaying(playing) { opts.playing = playing; },
  };
}

function main() {
  console.log('=== Test 1 : mode DJ → aucun relais ===');
  {
    const env = makeEnv({ mode: 'piped', playing: true });
    env.setHidden(true);
    assert('aucun <audio> créé en mode DJ', env.created.length === 0, env.created.length);
    assert('embed non coupé', env.player.muted === false);
  }

  console.log('\n=== Test 2 : passage en arrière-plan, relais prêt ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: false });
    env.setPlaying(true);
    env.setHidden(true);
    assert('un <audio> relais créé', env.created.length === 1, env.created.length);
    const el = env.created[0];
    assert('source = /api/audio/:id', /\/api\/audio\/vidA$/.test(el.src), el.src);
    assert('conversion demandée au serveur (POST /api/prepare/vidA)',
      env.fetches.some(f => f.method === 'POST' && /\/api\/prepare\/vidA$/.test(f.url)),
      JSON.stringify(env.fetches));
    assert('lecture lancée', el.paused === false && el.plays === 1);
    assert('volume du lecteur repris (80 %)', Math.abs(el.volume - 0.8) < 0.01, el.volume);
    assert('position reprise (42,5 s − marge)', el.currentTime > 42 && el.currentTime <= 42.5, el.currentTime);
    assert('embed coupé après démarrage du relais', env.player.muted === true);
  }

  console.log('\n=== Test 3 : relais pas encore prêt → l\'embed garde le son ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: false, readyState: 0 });
    env.setPlaying(true);
    env.setHidden(true);
    const el = env.created[0];
    assert('aucune lecture forcée', el.plays === 0, el.plays);
    assert('embed toujours audible (pas de silence)', env.player.muted === false);
    el.readyState = 3;
    el.emit('canplay');
    assert('relais démarré sur canplay', el.plays === 1 && el.paused === false);
    assert('embed coupé maintenant', env.player.muted === true);
  }

  console.log('\n=== Test 4 : retour au premier plan ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: false });
    env.setPlaying(true);
    env.setHidden(true);
    const el = env.created[0];
    el.currentTime = 51.25;
    env.setHidden(false);
    assert('relais arrêté', el.paused === true);
    assert('embed resynchronisé', Math.abs(env.player.seeked - 51.25) < 0.01, env.player.seeked);
    assert('embed réactivé (unMute)', env.player.muted === false);
    assert('embed relancé', env.player.played === true);
  }

  console.log('\n=== Test 5 : voie coupée → pas de relais ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: true, mutedA: true });
    env.setHidden(true);
    assert('aucun <audio> pour une voie muette', env.created.length === 0, env.created.length);
  }

  console.log('\n=== Test 6 : pas de vidéo chargée → pas de relais ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: true, videoA: '' });
    env.setHidden(true);
    assert('aucun <audio> sans identifiant vidéo', env.created.length === 0, env.created.length);
  }

  console.log('\n=== Test 7 : pré-chauffage en premier plan ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: true });
    const prepares = env.fetches.filter(f => /\/api\/prepare\//.test(f.url));
    assert('conversion demandée dès la lecture', prepares.length === 1, prepares.length);
    assert('tampon lancé (load) sans lecture', env.created.every(el => el.plays === 0 && el.loads === 1));
    assert('embed non coupé', env.player.muted === false);
  }

  console.log('\n=== Test 8 : état de lecture exposé au natif ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: false });
    assert('aucune lecture quand tout est à l\'arrêt',
      global.window.MobileBackgroundAudio.isPlaying() === false);
    env.setPlaying(true);
    assert('embed seul (iframe) → lecture signalée au natif',
      global.window.MobileBackgroundAudio.isPlaying() === true);
    env.setHidden(true);
    assert('lecture signalée aussi quand le relais tourne',
      global.window.MobileBackgroundAudio.isPlaying() === true);
    env.setHidden(false);
    env.setPlaying(false);
    assert('tout arrêté : plus de lecture signalée',
      global.window.MobileBackgroundAudio.isPlaying() === false);
  }

  console.log('\n=== Test 9 : mode SoundCloud (widget) relayé aussi ===');
  {
    const env = makeEnv({ mode: 'soundcloud', playing: true, videoA: '88335161', sourceKind: 'soundcloud' });
    env.setHidden(true);
    assert('un relais est créé en mode SoundCloud', env.created.length === 1, env.created.length);
    const el = env.created[0];
    assert('source = /api/audio/:id?src=sc', /\/api\/audio\/88335161\?src=sc$/.test(el.src), el.src);
    assert('conversion demandée avec src=sc',
      env.fetches.some(f => f.method === 'POST' && /\/api\/prepare\/88335161\?src=sc$/.test(f.url)),
      JSON.stringify(env.fetches));
    assert('relais en lecture', el.paused === false && el.plays === 1);
    assert('lecture signalée au natif', global.window.MobileBackgroundAudio.isPlaying() === true);
  }

  console.log(`\nBackground audio (Android) : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
