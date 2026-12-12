// tests/test_folder_library.js — Dossier de MP3 d'une playlist (js/folder-library.js).
//
// Vérifie le résolveur chemin relatif → File : parcours récursif, extensions,
// playlist.json ignoré, tri naturel, résolution mémoïsée, écriture de
// playlist.json dans le dossier et repli quand aucun handle n'est disponible.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('OK   : ' + label); return; }
  failures += 1;
  console.log('FAIL : ' + label);
}

function fakeFile(name, size) {
  return {
    name: name,
    size: size,
    type: 'audio/mpeg',
    slice: function () { return this; },
    arrayBuffer: function () { return Promise.resolve(new ArrayBuffer(8)); },
  };
}

function fileHandle(name, size) {
  return {
    kind: 'file',
    name: name,
    getFile: function () { return Promise.resolve(fakeFile(name, size)); },
  };
}

function dirHandle(name, children, written) {
  const handle = {
    kind: 'directory',
    name: name,
    entries: async function* () {
      for (const key of Object.keys(children)) yield [key, children[key]];
    },
    getFileHandle: function (file, opts) {
      if (file === 'playlist.json' && opts && opts.create) {
        return Promise.resolve({
          createWritable: function () {
            return Promise.resolve({
              write: function (text) { written.push(text); },
              close: function () { return Promise.resolve(); },
            });
          },
        });
      }
      // getFileHandle('a/b.mp3') : chemin imbriqué, comme Chrome.
      const parts = String(file).split('/');
      let node = handle;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const next = node.children && node.children[parts[i]];
        if (!next) return Promise.reject(new Error('introuvable'));
        node = next;
      }
      const target = node.children && node.children[parts[parts.length - 1]];
      if (!target) return Promise.reject(new Error('introuvable'));
      return Promise.resolve(target);
    },
    children: children,
  };
  return handle;
}

function makeWindow() {
  const win = {
    console: console,
    showDirectoryPicker: null,
  };
  win.window = win;
  return win;
}

// IndexedDB minimal (open/transaction/put/get) : suffit pour vérifier que le
// handle de dossier est mémorisé puis restauré au démarrage.
function fakeIndexedDb(store) {
  return {
    open: function () {
      const req = {};
      Promise.resolve().then(function () {
        const db = {
          transaction: function () {
            const tx = { oncomplete: null, onerror: null };
            tx.objectStore = function () {
              return {
                put: function (value, key) {
                  if (key === 'current') store.current = value;
                  else store[String(key)] = value;
                },
                get: function (key) {
                  const r = {};
                  Promise.resolve().then(function () {
                    r.result = key === 'current' ? store.current : store[String(key)];
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                },
                getAllKeys: function () {
                  const r = {};
                  Promise.resolve().then(function () {
                    r.result = Object.keys(store).filter((key) => key !== 'current').concat(store.current ? ['current'] : []);
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                },
              };
            };
            Promise.resolve().then(function () { if (tx.oncomplete) tx.oncomplete(); });
            return tx;
          },
        };
        req.result = db;
        if (req.onupgradeneeded) req.onupgradeneeded();
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
}

function loadLibrary(win) {
  const code = fs.readFileSync(path.join(ROOT, 'js/folder-library.js'), 'utf8');
  const sandbox = { window: win, console: console, Map: Map, Promise: Promise, Array: Array, String: String };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return win.FolderLibrary;
}

(async function () {
  // --- Parcours d'un dossier imbriqué ------------------------------------
  const written = [];
  const sub = dirHandle('Sub', {
    '02 - Fade.mp3': fileHandle('02 - Fade.mp3', 2000),
    'notes.txt': fileHandle('notes.txt', 10),
    'playlist.json': fileHandle('playlist.json', 10),
  }, written);
  const root = dirHandle('Set', {
    '10 - Outro.mp3': fileHandle('10 - Outro.mp3', 3000),
    '02 - Intro.mp3': fileHandle('02 - Intro.mp3', 1000),
    '.hidden.mp3': fileHandle('.hidden.mp3', 5),
    'cover.jpg': fileHandle('cover.jpg', 5),
    'Sub': sub,
    'playlist.json': fileHandle('playlist.json', 5),
  }, written);

  const win = makeWindow();
  const dbStore = { current: null };
  win.indexedDB = fakeIndexedDb(dbStore);
  const FL = loadLibrary(win);
  ok(typeof FL.scan === 'function' && typeof FL.resolve === 'function', 'API exposée');

  win.showDirectoryPicker = function () { return Promise.resolve(root); };
  const picked = await FL.pick();
  ok(picked === root && FL.hasFolder(), 'pick() associe le dossier');
  ok(FL.folderLabel() === 'Set', 'nom du dossier exposé');

  const rows = await FL.scan();
  ok(rows.length === 3, 'trois morceaux audio trouvés');
  ok(rows.map((r) => r.path).join('|') === '02 - Intro.mp3|10 - Outro.mp3|Sub/02 - Fade.mp3',
    'chemins relatifs triés naturellement');
  ok(rows.every((r) => r.size > 0 && r.file && r.file.name), 'taille et File conservés');
  ok(!rows.some((r) => /playlist\.json|notes\.txt|cover\.jpg|\.hidden/.test(r.path)),
    'playlist.json, fichiers non audio et cachés ignorés');

  // --- Résolution d'un chemin -------------------------------------------
  const file = await FL.resolve('Sub/02 - Fade.mp3');
  ok(file && file.name === '02 - Fade.mp3', 'résolution d’un chemin imbriqué');
  const again = await FL.resolve('Sub/02 - Fade.mp3');
  ok(again === file, 'résolution mémoïsée');
  ok((await FL.resolve('inconnu.mp3')) === null, 'fichier absent → null');
  ok((await FL.resolve('')) === null, 'chemin vide → null');

  // --- Écriture de playlist.json ----------------------------------------
  ok((await FL.writePlaylist('{"a":1}', 'playlist.json')) === 'written', 'playlist.json écrit dans le dossier');
  ok(written.length === 1 && written[0] === '{"a":1}', 'contenu transmis au handle');

  // --- Restauration au démarrage (sans sélecteur de dossier) -------------
  ok(dbStore.current === root, 'handle mémorisé après association');
  const FL3 = loadLibrary(win); // nouvelle instance = page rechargée
  ok(FL3.hasFolder() === false, 'aucun dossier en mémoire au démarrage');
  const restored = await FL3.ensureAccess();
  ok(restored === true, 'dossier restauré depuis IndexedDB, sans sélecteur');
  ok(FL3.hasFolder() === true && FL3.folderLabel() === 'Set', 'dossier utilisable après restauration');
  ok((await FL3.resolve('02 - Intro.mp3')) !== null, 'fichier résolu après restauration');

  // --- Fichier choisi seul : identité et handle persistés -----------------
  const pickedHandle = fileHandle('LOVANA.mp3', 32000);
  const pickedFile = await pickedHandle.getFile();
  const pickedPath = await FL3.registerPickedFile(pickedHandle, pickedFile);
  ok(pickedPath.startsWith('__picked__/') && pickedPath.endsWith('/LOVANA.mp3'), 'fichier seul reçoit un chemin de playlist stable');
  ok((await FL3.resolve(pickedPath)) === pickedFile, 'fichier seul immédiatement résolvable');
  const FL4 = loadLibrary(win);
  ok(await FL4.ensureAccess(), 'handles de fichiers seuls restaurés depuis IndexedDB');
  ok((await FL4.resolve(pickedPath)).name === 'LOVANA.mp3', 'fichier seul résolu après rechargement');

  // --- Repli sans File System Access ------------------------------------
  const win2 = makeWindow();
  const FL2 = loadLibrary(win2);
  ok((await FL2.pick()) === null, 'pick() sans API → null');
  ok((await FL2.ensureAccess()) === false, 'ensureAccess() sans dossier connu → false');
  ok((await FL2.writePlaylist('{}')) === 'unavailable', 'écriture impossible signalée, pas levée');

  const adopted = FL2.adoptFiles([
    { name: '01.mp3', webkitRelativePath: 'Album/01.mp3', size: 10, type: 'audio/mpeg' },
    { name: '02.mp3', webkitRelativePath: 'Album/CD2/02.flac', size: 20, type: 'audio/flac' },
    { name: 'lisezmoi.txt', webkitRelativePath: 'Album/lisezmoi.txt', size: 1, type: 'text/plain' },
  ]);
  ok(adopted === true && FL2.folderLabel() === 'Album', 'repli dossier adopté');
  const fallbackRows = await FL2.scan();
  ok(fallbackRows.length === 2 && fallbackRows[0].path === '01.mp3' && fallbackRows[1].path === 'CD2/02.flac',
    'chemins du repli calculés depuis webkitRelativePath');
  ok((await FL2.resolve('01.mp3')) !== null, 'repli résolvable');

  if (failures) { console.error(failures + ' assertion(s) en échec.'); process.exit(1); }
  console.log('Dossier local : toutes les assertions passent.');
})().catch((err) => { console.error(err); process.exit(1); });
