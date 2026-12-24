/**
 * Journal dans l'app Android (js/mobile-debug-log.js).
 *
 * Le panneau remplace un texte de notification incopiable : une capture
 * d'écran suffit. Ces vérifications portent sur ce qui est réellement utilisé
 * pour diagnostiquer — les lignes conservées, leur ordre et le plafond.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'mobile-debug-log.js'), 'utf8');

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

/** DOM minimal : ce que le module touche (createElement, body, readyState). */
function makeDocument() {
  const nodes = [];
  function makeNode(tag) {
    const node = {
      tagName: tag,
      style: {},
      children: [],
      textContent: '',
      id: '',
      appendChild(child) { this.children.push(child); return child; },
      addEventListener() { /* le bouton n'est pas cliqué ici */ },
      setAttribute() { /* aria-label, sans effet en test */ },
      // En-tête de l'app : le bouton y est inséré de préférence au <body>.
      className: '',
    };
    nodes.push(node);
    return node;
  }
  const body = makeNode('body');
  const header = makeNode('div');
  header.className = 'header-actions';
  const listeners = [];
  return {
    document: {
      readyState: 'complete',
      hidden: false,
      body,
      createElement: makeNode,
      querySelector(selector) { return selector === '.header-actions' ? header : null; },
      addEventListener(type, fn) { listeners.push({ type, fn }); },
    },
    nodes,
    listeners,
  };
}

function load() {
  const { document, nodes } = makeDocument();
  const window = { ReactNativeWebView: {} };
  const intervals = [];
  const sandbox = {
    window, document, Date, String, console,
    setInterval: (fn) => { intervals.push(fn); return intervals.length; },
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'js/mobile-debug-log.js' });
  return { log: window.MobileLog, document, nodes, intervals };
}

function run() {
  console.log('module absent hors coquille Android');
  {
    const document = { readyState: 'complete', body: { appendChild() {} }, createElement() { return {}; } };
    const window = {};
    const sandbox = { window, document, Date, String };
    vm.createContext(sandbox);
    vm.runInContext(SOURCE, sandbox, { filename: 'js/mobile-debug-log.js' });
    assert('pas de journal sans ReactNativeWebView', window.MobileLog === undefined);
  }

  console.log('lignes conservées');
  {
    const { log, nodes } = load();
    assert('API exposée', !!log && typeof log.add === 'function');
    assert('démarrage tracé', log.lines().some((line) => line.includes('journal démarré')));
    log.add('natif · toggle');
    log.add('appui · A▶c0 B· · iframe → pause');
    const lines = log.lines();
    assert('les événements s’ajoutent dans l’ordre',
      lines[lines.length - 2].includes('natif · toggle') && lines[lines.length - 1].includes('appui'),
      lines.slice(-2));
    assert('horodatage en tête', /^\d\d:\d\d:\d\d\s/.test(lines[0]), lines[0]);
    assert('bouton « log » ajouté au document', nodes.some((n) => n.tagName === 'button'));
    assert('bouton dans l’en-tête quand il existe', nodes.some((n) => n.tagName === 'button' && n.className === 'header-btn'));
  }

  console.log('plafond');
  {
    const { log } = load();
    for (let i = 0; i < 100; i++) log.add('ligne ' + i);
    const lines = log.lines();
    assert('journal borné à 60 lignes', lines.length === 60, lines.length);
    assert('les plus récentes sont gardées', lines[lines.length - 1].includes('ligne 99'), lines[lines.length - 1]);
    log.clear();
    assert('clear() vide le journal', log.lines().length === 0);
  }

  console.log('panneau');
  {
    const { log, nodes } = load();
    assert('toggle() ouvre le panneau', log.toggle() === true);
    assert('panneau présent dans le document', nodes.some((n) => n.id === 'mobile-log-panel'));
    assert('toggle() le referme', log.toggle() === false);
    // Fermé par défaut : une commande du casque ne doit rien afficher.
    log.add('natif · toggle');
    assert('commande native : panneau fermé par défaut', log.toggle() === true);
    assert('le bouton referme', log.toggle() === false);
    // Battement : la seule mesure qui distingue « page gelée » de « touche non
    // reçue » sur un téléphone.
    log.add('ligne de diagnostic');
    assert('toute ligne est tracée', log.lines().some((l) => l.includes('ligne de diagnostic')));
  }

  console.log(`\nJournal Android : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

run();
