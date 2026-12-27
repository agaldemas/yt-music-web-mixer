// English summary: Verify the settings modal hides the inert "Serveur" tab in the Android shell.
// tests/test_settings_modal.js — Fenêtre « ⚙️ Paramètres » (js/settings-modal.js).
//
// Dans l'application Android, les limites d'extraction vivent dans le serveur
// embarqué, qui ne les lit pas : l'onglet « Serveur » y promettait un réglage
// sans effet. Le module doit donc ne pas le proposer du tout dans ce shell,
// sans toucher au desktop. Ce fichier le prouve sur le vrai balisage
// (`index.html`) et le vrai module, une fois avec `ReactNativeWebView`, une
// fois sans.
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

const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const CONFIG_SRC = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
const MODAL_SRC = fs.readFileSync(path.join(ROOT, 'js', 'settings-modal.js'), 'utf8');

function build(options) {
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:5410/', runScripts: 'outside-only' });
  const win = dom.window;
  if (options && options.mobile) win.ReactNativeWebView = { postMessage() {} };

  // Dépendances lues sur `window` par le module.
  win.eval(CONFIG_SRC);
  win.YTSearch = { getApiKey: () => '', setApiKey: () => {} };
  win.I18n = {
    t: (key) => key,
    bindText: (node, key) => { if (node) node.textContent = key; },
    bindAttribute: () => {},
    apply: () => {},
  };
  win.LocalAPI = { fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }) };
  win.Mixer = { setStepOptions: () => {}, setAutoXf: () => {} };
  win.PlaylistMix = { setFadeSec: () => {}, getFadeSec: () => 1 };
  win.state = { searches: { A: {}, B: {} }, apiKey: '' };
  win.SEARCH = { getApiKey: () => '', setApiKey: () => {} };

  win.eval(MODAL_SRC);
  win.SettingsModal.init({ syncModeSelect: () => {} });
  return { dom, win };
}

// --- Desktop : les deux onglets restent disponibles -----------------------
{
  const { dom, win } = build({ mobile: false });
  const doc = win.document;
  ok(!!doc.querySelector('.modal-tab-btn[data-tab="tab-server"]'), 'desktop : onglet « Serveur » présent');
  ok(!!doc.getElementById('tab-server'), 'desktop : panneau Serveur présent');
  ok(!!doc.getElementById('btn-save-server-config'), 'desktop : enregistrement des limites présent');
  doc.getElementById('settings-btn').click();
  ok(doc.getElementById('settings-modal').hidden === false, 'desktop : la fenêtre s’ouvre');
  const serverTab = doc.querySelector('.modal-tab-btn[data-tab="tab-server"]');
  serverTab.click();
  ok(doc.getElementById('tab-server').hidden === false
    && doc.querySelector('.modal-tab-btn[data-tab="tab-client"]').classList.contains('active') === false,
    'desktop : l’onglet Serveur s’active au clic');
  dom.window.close();
}

// --- Shell Android : l'onglet trompeur disparaît ------------------------
{
  const { dom, win } = build({ mobile: true });
  const doc = win.document;
  ok(doc.querySelector('.modal-tab-btn[data-tab="tab-server"]') === null,
    'Android : onglet « Serveur » absent de la fenêtre');
  ok(doc.getElementById('tab-server') === null, 'Android : panneau Serveur retiré du document');
  ok(doc.getElementById('btn-save-server-config') === null,
    'Android : plus aucun bouton d’enregistrement de limites');
  ok(!!doc.querySelector('.modal-tab-btn[data-tab="tab-client"]'), 'Android : l’onglet Client reste');
  ok(doc.getElementById('tab-client').hidden === false, 'Android : le contenu Client reste affiché');

  // La fenêtre et ses autres réglages continuent de fonctionner.
  doc.getElementById('settings-btn').click();
  ok(doc.getElementById('settings-modal').hidden === false, 'Android : la fenêtre s’ouvre toujours');
  doc.querySelector('[data-close-modal="settings"]').click();
  ok(doc.getElementById('settings-modal').hidden === true, 'Android : la croix referme la fenêtre');
  ok(doc.getElementById('xf-step-percent').value !== '',
    'Android : le palier de crossfade reste piloté par la fenêtre');

  // Un clic sur l'onglet Client ne casse pas la boucle des onglets.
  doc.querySelector('.modal-tab-btn[data-tab="tab-client"]').click();
  ok(doc.getElementById('tab-client').hidden === false, 'Android : l’onglet Client reste cliquable');
  dom.window.close();
}

if (failures) {
  console.log('\n' + failures + ' test(s) en échec.');
  process.exit(1);
}
console.log('\nFenêtre Paramètres : OK');
