/* English summary: Verify the Android background handoff of YouTube (IFrame) decks to a local audio relay. */
/* Test : js/mobile-background-audio.js
 *
 * Le module relaye une voie YouTube (IFrame) vers un <audio> same-origin quand
 * la page passe en arrière-plan, et rend le son à l'embed au retour. On simule
 * le DOM et le lecteur YouTube pour vérifier ce contrat, sans navigateur.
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

/** Construit un environnement DOM + lecteur stubs et charge le module. */
function makeEnv(options) {
  const opts = Object.assign({ mode: 'iframe', mutedA: false, videoA: 'vidA', playing: false }, options);
  const created = [];
  const listeners = {};

  class MockAudio {
    constructor() {
      this.src = '';
      this.volume = 1;
      this.preload = '';
      this.paused = true;
      this.currentTime = 0;
      this.plays = 0;
      created.push(this);
    }
    play() { this.paused = false; this.plays++; return Promise.resolve(); }
    pause() { this.paused = true; }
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
      sourceKind: { A: 'youtube', B: 'youtube' },
      videoIds: { A: opts.videoA, B: '' },
      players: { A: player, B: null },
    },
  };

  require(MODULE_PATH);

  return {
    created,
    player,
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
    assert('aucun rendu de volume sur le lecteur', env.player.muted === false);
  }

  console.log('\n=== Test 2 : passage en arrière-plan (IFrame) ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: false });
    env.setPlaying(true);
    env.setHidden(true);
    assert('un <audio> relais créé', env.created.length === 1, env.created.length);
    const el = env.created[0];
    assert('source = /api/audio/:id', /\/api\/audio\/vidA$/.test(el.src), el.src);
    assert('lecture lancée', el.paused === false && el.plays === 1);
    assert('volume du lecteur repris (80 %)', Math.abs(el.volume - 0.8) < 0.01, el.volume);
    assert('position reprise (42,5 s − marge)', el.currentTime > 42 && el.currentTime <= 42.5, el.currentTime);
    assert('embed coupé (mute)', env.player.muted === true);
  }

  console.log('\n=== Test 3 : retour au premier plan ===');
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

  console.log('\n=== Test 4 : voie coupée → pas de relais ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: true, mutedA: true });
    env.setHidden(true);
    assert('aucun <audio> pour une voie muette', env.created.length === 0, env.created.length);
  }

  console.log('\n=== Test 5 : pas de vidéo chargée → pas de relais ===');
  {
    const env = makeEnv({ mode: 'iframe', playing: true, videoA: '' });
    env.setHidden(true);
    assert('aucun <audio> sans identifiant vidéo', env.created.length === 0, env.created.length);
  }

  console.log('\n=== Test 6 : retour au premier plan sans passage en arrière-plan ===');
  {
    // prepareAhead() pré-chauffe le relais dès qu'une voie IFrame joue : c'est
    // voulu (le MP3 est prêt avant la bascule), mais rien ne doit démarrer.
    const env = makeEnv({ mode: 'iframe', playing: true });
    env.setHidden(false);
    assert('relais pré-chauffé mais à l\'arrêt', env.created.every(el => el.paused), env.created.map(el => el.paused));
    assert('aucune lecture lancée', env.created.every(el => el.plays === 0));
    assert('embed non resynchronisé', env.player.seeked === null);
  }

  console.log(`\nBackground audio (Android) : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
