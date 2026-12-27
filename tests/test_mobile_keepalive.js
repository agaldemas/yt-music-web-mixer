/**
 * Veille de page en arrière-plan (js/mobile-keepalive.js).
 *
 * Le module existe pour une seule raison mesurée : une WebView sans média
 * actif est gelée en arrière-plan, et la touche du casque n'a alors plus
 * d'effet. On vérifie ici la règle et ses bornes — pas la politique de
 * Chromium, qu'aucun test unitaire ne peut simuler.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'mobile-keepalive.js'), 'utf8');

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

function load(stateValue, options = {}) {
  const created = [];
  let intervalFn = null;
  const document = {
    body: { appendChild(node) { created.push(node); return node; } },
    createElement(tag) {
      return { tagName: tag, style: {}, plays: 0, paused: true,
        play() {
          this.plays++;
          this.paused = false;
          if (options.refuse) return Promise.reject(new Error('NotAllowedError'));
          return Promise.resolve();
        },
        pause() { this.paused = true; },
        setAttribute() {} };
    },
  };
  const window = { ReactNativeWebView: {}, state: stateValue };
  if (options.mediaButtons) window.MediaButtons = options.mediaButtons;
  const logs = [];
  window.MobileLog = { add: (line) => logs.push(line) };
  const sandbox = {
    window, document, URL: { createObjectURL: () => 'blob:silence' },
    Blob: class { constructor(parts) { this.parts = parts; } },
    ArrayBuffer, DataView, setInterval: (fn) => { intervalFn = fn; return 1; },
    Promise, Error, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'js/mobile-keepalive.js' });
  return { api: window.MobileKeepAlive, created, logs, tick: () => intervalFn && intervalFn() };
}

async function run() {
  console.log('hors coquille Android');
  {
    const window = {};
    const sandbox = { window, document: { body: {}, createElement() {} }, setInterval() {} };
    vm.createContext(sandbox);
    vm.runInContext(SOURCE, sandbox, { filename: 'js/mobile-keepalive.js' });
    assert('aucune veille sur le bureau', window.MobileKeepAlive === undefined);
  }

  console.log('aucun morceau chargé');
  {
    const env = load({ players: {}, videoIds: {}, localQueuePaths: {} });
    assert('veille à l’arrêt', env.api.isRunning() === false);
    assert('aucun <audio> créé', env.created.length === 0);
  }

  console.log('morceau chargé');
  {
    const env = load({ videoIds: { A: 'abc' }, localQueuePaths: {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert('veille lancée', env.api.isRunning() === true);
    assert('un seul <audio> ajouté', env.created.length === 1, env.created.length);
    assert('lecteur silencieux en boucle',
      env.created[0].loop === true && env.created[0].paused === false);
    assert('trace dans le journal', env.logs.some((l) => l.includes('page maintenue')), env.logs);
    env.api.tick();
    assert('pas de second <audio> au relevé suivant', env.created.length === 1, env.created.length);
  }

  console.log('fichier local chargé');
  {
    const env = load({ videoIds: {}, localQueuePaths: { B: 'x.mp3' } });
    await new Promise((resolve) => setImmediate(resolve));
    assert('veille lancée aussi pour un fichier local', env.api.isRunning() === true);
  }

  // Cas mesuré sur appareil : la playlist d'un dossier (clé USB) charge un
  // fichier local *servi par le serveur*. `videoIds`/`localQueuePaths` restent
  // vides — seul le lecteur se souvient de `lastLocalPath`. La veille
  // s'arrêtait donc au démarrage du mix, et la page gelée au bout de quelques
  // minutes ne recevait plus la touche du casque.
  console.log('fichier local servi par URL (playlist, mix, clé USB)');
  {
    const player = { getPlayerState: () => 2, getDuration: () => 200, lastLocalPath: 'x.mp3', lastLocalFileName: 'x.mp3' };
    const mediaButtons = { hasTrack: (deck) => deck === 'A' && !!player.lastLocalPath };
    const env = load(
      { videoIds: { A: '' }, localQueuePaths: { A: '' }, sourceKind: { A: 'local' }, players: { A: player } },
      { mediaButtons },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert('veille lancée sur un fichier local servi par URL', env.api.isRunning() === true);
    assert('un seul <audio> de veille', env.created.length === 1, env.created.length);
    env.api.tick();
    assert('la veille tient au relevé suivant', env.api.isRunning() === true);
  }

  console.log('règle de MediaButtons prioritaire');
  {
    // `hasTrack` de MediaButtons est la règle unique : elle voit des cas que
    // l'état global ne décrit pas (fichier servi par URL).
    const env = load({ videoIds: {}, localQueuePaths: {} }, {
      mediaButtons: { hasTrack: (deck) => deck === 'B' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert('veille lancée quand MediaButtons annonce un morceau', env.api.isRunning() === true);
  }

  console.log('veille interrompue par le système');
  {
    const env = load({ videoIds: { A: 'abc' }, localQueuePaths: {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert('veille lancée', env.api.isRunning() === true);
    // Une interruption audio met l'élément en pause : sans relance, la page
    // redevient gelable et la touche se perd.
    env.created[0].pause();
    env.api.tick();
    assert('la veille relance son élément', env.created[0].paused === false);
    assert('un seul <audio>, pas de doublon', env.created.length === 1, env.created.length);
  }

  console.log('morceau déchargé');
  {
    const env = load({ videoIds: { A: 'abc' }, localQueuePaths: {} });
    await new Promise((resolve) => setImmediate(resolve));
    env.api.tick();
    env.api.tick();
    assert('veille toujours active tant que le morceau est là', env.api.isRunning() === true);
  }

  console.log('lecture refusée');
  {
    const env = load({ videoIds: { A: 'abc' } }, { refuse: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert('veille non signalée comme active', env.api.isRunning() === false);
  }

  console.log(`\nVeille de page : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

run();
