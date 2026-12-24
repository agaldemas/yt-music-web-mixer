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
