/* English summary: Verify the play/pause contract used by a Bluetooth headset and the lock screen. */
/* Test : js/media-buttons.js
 *
 * Le module est l'entrée unique des commandes de transport externes (touche du
 * casque, écran verrouillé). Contrat vérifié, sans mémoire d'état :
 *   - pause arrête tout ce qui produit du son (embed + relais compagnon) ;
 *   - play reprend toute voie qui tient un morceau sans jouer, à sa position ;
 *   - toggle bascule sur l'état réel, une seule fois par appui ;
 *   - le mix automatique est gelé puis repris par lui-même.
 */
'use strict';

const path = require('path');
const fs = require('fs');
const vm = require('vm');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const MODULE_PATH = path.join(PROJECT_ROOT, 'js/media-buttons.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

/** Lecteur minimal : mêmes méthodes que les wrappers Piped / IFrame / AudioPlayer. */
function makePlayer(options) {
  const opts = Object.assign({ state: 2, currentTime: 0, duration: 0 }, options);
  return {
    stateValue: opts.state,
    currentTime: opts.currentTime,
    duration: opts.duration,
    plays: 0,
    pauses: 0,
    getPlayerState() { return this.stateValue; },
    getCurrentTime() { return this.currentTime; },
    getDuration() { return this.duration; },
    playVideo() { this.plays++; this.stateValue = 1; },
    pauseVideo() { this.pauses++; this.stateValue = 2; },
  };
}

function makeEnv(options) {
  const opts = Object.assign({ hidden: false, backgroundAudio: null, playlistMix: null }, options);
  const window = {
    state: { players: { A: makePlayer({ state: 2 }), B: makePlayer({ state: 2 }) } },
  };
  if (opts.backgroundAudio) window.MobileBackgroundAudio = opts.backgroundAudio;
  if (opts.playlistMix) window.PlaylistMix = opts.playlistMix;
  const document = { hidden: opts.hidden };
  const sandbox = { window, document, Date, setTimeout, console };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: MODULE_PATH });
  return { window, sandbox, api: window.MediaButtons, background: window.MobileBackgroundAudio };
}

function playingDeck(env, deck, currentTime) {
  const p = env.window.state.players[deck];
  p.stateValue = 1;
  p.currentTime = currentTime == null ? 20 : currentTime;
  p.duration = 200;
  return p;
}

function testPause() {
  console.log('pause()');
  const env = makeEnv();
  const a = playingDeck(env, 'A', 42);
  const b = playingDeck(env, 'B');

  const stopped = env.api.pause();
  assert('les deux voies audibles sont arrêtées', a.stateValue === 2 && b.stateValue === 2);
  assert('une seule pause par voie', a.pauses === 1 && b.pauses === 1);
  assert('les voies arrêtées sont retournées', stopped.join(',') === 'A,B', stopped);
  assert('la position est conservée', a.currentTime === 42, a.currentTime);
  assert('isPlaying() faux après la pause', env.api.isPlaying() === false);

  const idle = makeEnv();
  assert('rien à arrêter : aucune voie touchée', idle.api.pause().length === 0);
}

function testPlay() {
  console.log('play()');
  const env = makeEnv();
  const a = env.window.state.players.A;
  a.currentTime = 42;
  a.duration = 200; // morceau chargé, à l'arrêt

  const resumed = env.api.play();
  assert('la voie en pause reprend', a.stateValue === 1 && a.plays === 1);
  assert('la voie concernée est retournée', resumed.join(',') === 'A', resumed);

  const empty = makeEnv();
  assert('voie vide : aucune reprise', empty.api.play().length === 0);
  assert('voie vide : aucun appel de lecture', empty.window.state.players.A.plays === 0);
}

async function testToggle() {
  console.log('toggle()');
  const env = makeEnv();
  const a = playingDeck(env, 'A', 15);

  env.api.toggle();
  assert('un appui : joue → pause', a.stateValue === 2);
  // Anti-rebond : la même touche livrée deux fois (session native + Media
  // Session de la page) ne doit pas faire pause puis play instantanément.
  env.api.toggle();
  assert('double livraison ignorée', a.stateValue === 2 && a.plays === 0, a.stateValue);
  await new Promise((resolve) => setTimeout(resolve, 260));
  env.api.toggle();
  assert('appui suivant : pause → joue au même point', a.stateValue === 1 && a.currentTime === 15);
}

async function testMix() {
  console.log('mix automatique');
  const events = [];
  let running = true;
  let paused = false;
  const mix = {
    isRunning: () => running,
    isPaused: () => running && paused,
    pause() { paused = true; events.push('mix.pause'); return true; },
    resume() { paused = false; events.push('mix.resume'); return true; },
  };
  const env = makeEnv({ playlistMix: mix });
  const a = playingDeck(env, 'A');

  env.api.pause();
  assert('le mix est gelé avant la voie', events[0] === 'mix.pause', events);
  assert('la voie audible est mise en pause', a.pauses === 1);

  await new Promise((resolve) => setTimeout(resolve, 260));
  events.length = 0;
  env.api.play();
  assert('le mix reprend sa propre voie', events.join(',') === 'mix.resume', events);
  assert('aucune reprise directe de la voie', a.plays === 0, a.plays);

  // Régression : après une reprise par le mix, la mémoire de pause doit être
  // consommée — sinon l'appui suivant rappelait play() et la pause devenait
  // inatteignable (« on peut mettre en play mais pas en pause »).
  await new Promise((resolve) => setTimeout(resolve, 260));
  events.length = 0;
  paused = false;
  a.stateValue = 1;
  env.api.toggle();
  assert('après une reprise par le mix, l’appui remet en pause', events.join(',') === 'mix.pause', events);
  assert('la voie est bien arrêtée', a.stateValue === 2, a.stateValue);

  // Mix arrêté : la touche reprend la main sur les voies comme avant.
  running = false;
  paused = false;
  events.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 260));
  env.api.play();
  assert('sans mix, la reprise vise la voie', a.plays === 1, a.plays);
  assert('sans mix, rien n’est demandé au mix', events.length === 0, events);
}

async function testRememberedDeck() {
  console.log('mémoire de la voie arrêtée (tous modes)');
  const env = makeEnv();
  const a = playingDeck(env, 'A', 33);

  env.api.pause();
  assert('la voie A est arrêtée', a.stateValue === 2);
  // Après la pause, le lecteur peut rapporter un état trompeur (DJ, buffering,
  // unstarted) ou une durée nulle : la reprise ne doit en dépendre d'aucune
  // façon, elle relance la voie mémorisée.
  a.stateValue = 2;
  a.duration = 0;
  env.window.state.videoIds = { A: '', B: '' };
  a.lastLocalPath = '';

  await new Promise((resolve) => setTimeout(resolve, 260));
  env.api.toggle();
  assert('un appui relance la voie mémorisée', a.plays === 1, a.plays);
  assert('la voie joue à nouveau', a.stateValue === 1);

  // Puis l'appui suivant met de nouveau en pause.
  await new Promise((resolve) => setTimeout(resolve, 260));
  env.api.toggle();
  assert('appui suivant : pause', a.stateValue === 2);
}

async function testAlternance() {
  console.log('alternance stricte (page cachée, état du lecteur menteur)');
  const env = makeEnv();
  const a = playingDeck(env, 'A', 12);
  // En arrière-plan l'iframe rapporte « en pause » alors que le son continue :
  // c'est exactement ce que le journal a montré sur appareil.
  const wait = () => new Promise((resolve) => setTimeout(resolve, 220));
  env.api.toggle();
  assert('premier appui : pause', a.pauses === 1, a.pauses);
  a.stateValue = 2; // le lecteur ment : il dit « en pause »
  await wait();
  env.api.toggle();
  assert('deuxième appui : reprise malgré l’état menteur', a.plays === 1, a.plays);
  await wait();
  env.api.toggle();
  assert('troisième appui : pause', a.pauses === 2, a.pauses);
  // Une action à l'écran rend la main à l'état réel.
  env.api.forget();
  await wait();
  env.api.toggle();
  assert('après forget(), l’état réel décide', a.plays === 2, a.plays);
}

function testPauseMenteur() {
  console.log('pause quand le lecteur se dit arrêté');
  const env = makeEnv();
  const a = env.window.state.players.A;
  // Morceau chargé, mais le lecteur rapporte « en pause » : c'est ce qui rend
  // la touche inopérante en arrière-plan.
  a.duration = 200;
  a.stateValue = 2;
  env.api.pause();
  assert('la pause atteint quand même le lecteur', a.pauses === 1, a.pauses);
  assert('la voie arrêtée est mémorisée', env.api.play().join(',') === 'A');
}

function testIsPlaying() {
  console.log('isPlaying()');
  const env = makeEnv();
  assert('faux quand tout est à l’arrêt', env.api.isPlaying() === false);
  env.window.state.players.B.stateValue = 3; // BUFFERING = bientôt audible
  assert('vrai pendant le buffering', env.api.isPlaying() === true);
}

async function main() {
  if (!fs.existsSync(MODULE_PATH)) {
    console.log('  ✗ module introuvable :', MODULE_PATH);
    process.exit(1);
  }
  testPause();
  testPlay();
  await testToggle();
  await testMix();
  await testRememberedDeck();
  testPauseMenteur();
  await testAlternance();
  testIsPlaying();

  console.log('');
  console.log(pass + ' passed, ' + fail + ' failed');
  if (fail > 0) process.exit(1);
}

Promise.resolve(main()).catch(error => {
  console.error('✗ exception :', error && error.message);
  process.exit(1);
});