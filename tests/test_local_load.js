/* English summary: Verify local file picker wiring, load failures and ID3 helper fallbacks. */
'use strict';
// tests/test_local_load.js — js/local-load.js avec un DOM et un sélecteur factices.
//
// Le module se câble tout seul au chargement (readyState !== 'loading'), donc
// le DOM factice doit exister AVANT le require.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

// ===== DOM factice =====
function makeButton(id) {
  return {
    id: id,
    disabled: false,
    attrs: {},
    listeners: {},
    getAttribute(name) { return this.attrs[name] === undefined ? null : this.attrs[name]; },
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
    fire(name, event) { (this.listeners[name] || []).forEach((fn) => fn(event || {})); },
  };
}

const buttons = {
  'deck-load-local-a': makeButton('deck-load-local-a'),
  'deck-load-local-b': makeButton('deck-load-local-b'),
};
const created = [];
const domListeners = {};

const win = {
  document: {
    readyState: 'complete',
    getElementById: (id) => buttons[id] || null,
    createElement: (tag) => {
      const el = {
        tagName: tag, type: '', accept: '', files: null, onchange: null, clickCount: 0,
        click() { this.clickCount += 1; },
      };
      created.push(el);
      return el;
    },
    addEventListener: (name, fn) => { (domListeners[name] = domListeners[name] || []).push(fn); },
  },
};
global.window = win;
global.document = win.document;

require(path.join(ROOT, 'js/local-load.js'));
const btnA = buttons['deck-load-local-a'];
const btnB = buttons['deck-load-local-b'];

(async function main() {
  // ===== Câblage au chargement =====
  ok(typeof win.extractAudioMetadata === 'function', 'window.extractAudioMetadata exposé');
  ok(typeof win.extractCoverImage === 'function', 'window.extractCoverImage exposé');
  ok(btnA.getAttribute('data-handler') === 'local-load.js', 'le bouton A est marqué comme câblé');
  ok((btnA.listeners.click || []).length === 1, 'un seul gestionnaire de clic sur A');
  ok((btnB.listeners.click || []).length === 1, 'le bouton B est câblé aussi');

  // Un second chargement ne rebranche pas le bouton.
  const listenersBefore = (btnA.listeners.click || []).length;
  delete require.cache[require.resolve(path.join(ROOT, 'js/local-load.js'))];
  require(path.join(ROOT, 'js/local-load.js'));
  ok((btnA.listeners.click || []).length === listenersBefore, 'un second chargement ne rebranche pas le bouton');

  // ===== Repli input[type=file] (pas de showOpenFilePicker) =====
  const loaded = [];
  win.YTMixerApp = { loadLocalFile: (deck, file) => { loaded.push([deck, file]); return Promise.resolve(); } };
  created.length = 0;
  btnA.fire('click');
  const input = created[0];
  ok(!!input && input.tagName === 'input' && input.type === 'file', 'sans showOpenFilePicker, un input file est créé');
  ok(input.accept === 'audio/*,video/*', 'l’input accepte audio et vidéo');
  ok(input.clickCount === 1, 'l’input est ouvert');

  input.files = [{ name: 'morceau.mp3' }];
  input.onchange();
  ok(loaded.length === 1 && loaded[0][0] === 'A' && loaded[0][1].name === 'morceau.mp3',
    'le fichier choisi part au deck');
  ok(btnA.disabled === true, 'le bouton est désactivé pendant le chargement');
  await tick();
  ok(btnA.disabled === false, 'le bouton est réactivé après un chargement réussi');

  loaded.length = 0;
  input.files = [];
  input.onchange();
  ok(loaded.length === 0, 'annulation du sélecteur → aucun chargement');

  // ===== Échec du chargement =====
  const errors = [];
  const keepError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  win.YTMixerApp.loadLocalFile = () => Promise.reject(new Error('codec inconnu'));
  created.length = 0;
  btnA.disabled = false;
  btnA.fire('click');
  const failingInput = created[0];
  failingInput.files = [{ name: 'cassé.ogg' }];
  failingInput.onchange();
  ok(btnA.disabled === true, 'le bouton est désactivé pendant le chargement en échec');
  await tick();
  console.error = keepError;
  ok(btnA.disabled === false, 'échec du chargement → bouton réactivé');
  ok(errors.some((e) => /codec inconnu/.test(e)), 'l’échec est journalisé');

  // ===== showOpenFilePicker =====
  const picked = [];
  win.YTMixerApp.loadLocalFile = (deck, file, handle) => {
    picked.push([deck, file && file.name, handle && handle.name]);
    return Promise.resolve();
  };
  let pickerOptions = null;
  win.showOpenFilePicker = async (options) => {
    pickerOptions = options;
    return [{ name: 'handle-1', getFile: async () => ({ name: 'pris.mp3' }) }];
  };

  btnA.disabled = false;
  btnA.fire('click');
  ok(pickerOptions && pickerOptions.multiple === false && pickerOptions.excludeAcceptAllOption === true,
    'showOpenFilePicker reçoit les options attendues');
  ok(!!pickerOptions.types && !!pickerOptions.types[0].accept['audio/*'], 'les types audio sont déclarés');
  await tick();
  await tick();
  ok(picked.length === 1 && picked[0][1] === 'pris.mp3' && picked[0][2] === 'handle-1',
    'le File et son handle partent au deck');
  ok(btnA.disabled === false, 'bouton réactivé après un choix par l’API');

  // Sélection annulée (tableau vide).
  win.showOpenFilePicker = async () => [];
  picked.length = 0;
  btnA.fire('click');
  await tick();
  await tick();
  ok(picked.length === 0, 'tableau vide → aucun chargement');

  // AbortError : silencieux, bouton réactivé.
  const warns = [];
  const keepWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  const abort = new Error('annulé');
  abort.name = 'AbortError';
  btnA.disabled = true;
  win.showOpenFilePicker = async () => { throw abort; };
  btnA.fire('click');
  await tick();
  await tick();
  ok(warns.length === 0, 'AbortError ne produit aucun avertissement');
  ok(btnA.disabled === false, 'AbortError réactive le bouton');

  // Autre erreur : avertissement.
  btnA.disabled = true;
  win.showOpenFilePicker = async () => { throw new Error('permission refusée'); };
  btnA.fire('click');
  await tick();
  await tick();
  console.warn = keepWarn;
  ok(warns.some((w) => /permission refusée/.test(w)), 'une erreur du sélecteur est journalisée');
  ok(btnA.disabled === false, 'bouton réactivé après une erreur du sélecteur');

  // ===== Helpers ID3 =====
  const fallback = win.extractAudioMetadata(new ArrayBuffer(4), 'audio/mpeg', 'titre.mp3');
  ok(fallback.title === 'titre.mp3' && fallback.artist === '', 'sans ID3, le titre est le nom de fichier');
  const noName = win.extractAudioMetadata(new ArrayBuffer(4), 'audio/mpeg');
  ok(noName.title === '' && noName.artist === '', 'sans ID3 ni nom, titre vide');

  let id3Args = null;
  win.ID3 = {
    metadata: (buf, name) => { id3Args = [buf, name]; return { title: 'Tag', artist: 'Artiste' }; },
  };
  const tagged = win.extractAudioMetadata(new ArrayBuffer(8), 'audio/mpeg', 'f.mp3');
  ok(tagged.title === 'Tag' && tagged.artist === 'Artiste', 'window.ID3.metadata est utilisé');
  ok(id3Args && id3Args[1] === 'f.mp3', 'le nom de fichier est transmis à ID3');

  ok(win.extractCoverImage(new ArrayBuffer(4), 'audio/mpeg') === null, 'ID3 sans fonction picture → null');
  win.ID3.picture = () => null;
  ok(win.extractCoverImage(new ArrayBuffer(4), 'audio/mpeg') === null, 'picture() null → null');
  win.ID3.picture = () => ({ bytes: new Uint8Array(0), mime: 'image/png' });
  ok(win.extractCoverImage(new ArrayBuffer(4), 'audio/mpeg') === null, 'image vide → null');

  const keepCreate = globalThis.URL.createObjectURL;
  let objectUrlBlob = null;
  globalThis.URL.createObjectURL = (blob) => { objectUrlBlob = blob; return 'blob:pochette'; };
  win.ID3.picture = () => ({ bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' });
  const url = win.extractCoverImage(new ArrayBuffer(4), 'audio/mpeg');
  ok(url === 'blob:pochette', 'une image non vide produit un object URL');
  ok(objectUrlBlob && objectUrlBlob.type === 'image/jpeg', 'le Blob porte le type MIME de l’image');
  globalThis.URL.createObjectURL = keepCreate;

  console.log('\nLocal load : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
