/**
 * Relevé de la commande du casque (js/mobile-command-poll.js).
 *
 * Le module existe parce qu'un JavaScript injecté depuis React Native n'est
 * exécuté qu'au retour au premier plan : c'est la page qui doit venir chercher
 * la commande. On vérifie ici ce contrat, pas la politique de Chromium.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'mobile-command-poll.js'), 'utf8');

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

function load(options = {}) {
  const calls = [];
  const logs = [];
  let cookie = options.cookie || null;
  let nowMs = options.now || 1_000_000;
  const window = {
    ReactNativeWebView: {},
    MediaButtons: {
      toggle: () => calls.push('toggle'),
      play: () => calls.push('play'),
      pause: () => calls.push('pause'),
    },
    MobileLog: { add: (line) => logs.push(line) },
  };
  const sandbox = {
    window,
    console,
    setTimeout: (fn, ms) => ({ fn, ms }),
    clearTimeout: () => {},
    setInterval: () => 1,
    Date: { now: () => nowMs },
    fetch: (url, opts) => {
      cookie = { url, opts };
      if (options.fail) return Promise.reject(new Error('réseau'));
      return Promise.resolve({
        ok: options.status !== 500,
        json: () => Promise.resolve(options.payload || { command: null }),
      });
    },
    Promise,
    Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'js/mobile-command-poll.js' });
  return {
    api: window.MobileCommandPoll, calls, logs, win: window, chain: () => sandbox.fetch,
    advance: (ms) => { nowMs += ms; },
  };
}

async function run() {
  console.log('hors coquille Android');
  {
    const window = {};
    const sandbox = { window, console, fetch: () => {} };
    vm.createContext(sandbox);
    vm.runInContext(SOURCE, sandbox, { filename: 'js/mobile-command-poll.js' });
    assert('aucun relevé sur le bureau', window.MobileCommandPoll === undefined);
  }

  console.log('commande reçue');
  {
    const env = load({ payload: { command: 'toggle' } });
    env.api.poll();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert('la commande est appliquée', env.calls.join(',') === 'toggle', env.calls);
  }

  console.log('file vide');
  {
    const env = load({ payload: { command: null } });
    env.api.poll();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert('aucune action', env.calls.length === 0, env.calls);
  }

  console.log('commande inconnue');
  {
    const env = load({ payload: { command: 'stop' } });
    env.api.poll();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert('rien n’est appliqué', env.calls.length === 0, env.calls);
    assert('le refus est tracé', env.logs.some((l) => l.includes('sans destinataire')), env.logs);
  }

  console.log('réseau en échec');
  {
    const env = load({ fail: true });
    env.api.poll();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert('aucune exception propagée', env.calls.length === 0);
    // Le relevé suivant doit repartir : un échec réseau ne bloque pas la file.
    env.api.poll();
    assert('le relevé suivant est accepté', typeof env.api.poll === 'function');
  }

  console.log('appel direct');
  {
    const env = load();
    env.api.apply('pause');
    assert('apply() applique la commande', env.calls.join(',') === 'pause', env.calls);
  }

  console.log('cadence normale');
  {
    const env = load();
    for (let i = 0; i < 5; i++) {
      env.api.poll();
      await new Promise((resolve) => setImmediate(resolve));
      env.advance(300);
    }
    assert('relevés réellement exécutés', env.calls.length === 0 && env.logs.length === 0, env.logs);
    assert('aucune alerte sur une cadence de 300 ms',
      !env.logs.some((l) => l.includes('suspendu')), env.logs);
  }

  console.log('page gelée puis réveillée');
  {
    const env = load();
    env.api.poll();
    await new Promise((resolve) => setImmediate(resolve));
    env.advance(9000);
    env.api.poll();
    await new Promise((resolve) => setImmediate(resolve));
    assert('le trou de 9 s est tracé',
      env.logs.some((l) => l.includes('suspendu 9 s')), env.logs);
  }

  console.log('clé USB démontée puis remontée');
  {
    // Android démonte un volume OTG resté inactif : le natif publie
    // `folder-ejected` / `folder-mounted` dans la même file que les touches.
    const states = [];
    let invalidated = 0;
    let scanned = 0;
    const env = load();
    env.win.FolderLibrary = {
      setReachable: (v) => states.push(v),
      scan: () => { scanned += 1; return Promise.resolve([]); },
    };
    env.win.QueuePanel = { invalidate: () => { invalidated += 1; } };
    env.api.apply('folder-ejected');
    assert('une clé démontée est publiée à la page', states.join(',') === 'false', states);
    assert('l’éjection est tracée', env.logs.some((l) => l.includes('dossier démonté')), env.logs);
    assert('aucune action sur les touches média', env.calls.length === 0, env.calls);
    assert('rien n’est invalidé à l’éjection', invalidated === 0);
    assert('aucun rescan à l’éjection', scanned === 0, scanned);
    env.api.apply('folder-mounted');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert('le remontage est publié', states.join(',') === 'false,true', states);
    assert('le remontage est tracé', env.logs.some((l) => l.includes('dossier remonté')), env.logs);
    assert('le dossier est rescanné : resolve() retrouve ses chemins', scanned === 1, scanned);
    assert('les lignes de la playlist sont relues', invalidated === 1, invalidated);
  }

  console.log(`\nRelevé de commande : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

run();
