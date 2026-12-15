/* English summary: Verify local folder discovery, file resolution, persistence, and playlist writes. */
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

function fakeFile(name, size, text) {
  return {
    name: name,
    size: size,
    type: 'audio/mpeg',
    slice: function () { return this; },
    arrayBuffer: function () { return Promise.resolve(new ArrayBuffer(8)); },
    text: function () { return Promise.resolve(text || ''); },
  };
}

function fileHandle(name, size, text) {
  const handle = {
    kind: 'file',
    name: name,
    getFile: function () { return Promise.resolve(fakeFile(handle.name, size, text)); },
  };
  return handle;
}

function dirHandle(name, children) {
  const handle = {
    kind: 'directory',
    name: name,
    listCalls: 0,
    entries: async function* () {
      handle.listCalls += 1;
      for (const key of Object.keys(children)) yield [key, children[key]];
    },
    getFileHandle: function (file) {
      const parts = String(file).split('/');
      let node = handle;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const next = node.children && node.children[parts[i]];
        if (!next) return Promise.reject(Object.assign(new Error('introuvable'), { name: 'NotFoundError' }));
        node = next;
      }
      const target = node.children && node.children[parts[parts.length - 1]];
      if (!target) return Promise.reject(Object.assign(new Error('introuvable'), { name: 'NotFoundError' }));
      return Promise.resolve(target);
    },
    children: children,
  };
  return handle;
}

function makeWindow(fallbackFiles) {
  const win = {
    console: console,
    showDirectoryPicker: null,
  };
  win.window = win;
  const body = {
    appendChild: function (node) { node.parentNode = body; },
    removeChild: function (node) { node.parentNode = null; },
  };
  win.document = {
    body: body,
    createElement: function () {
      const listeners = {};
      const input = {
        files: fallbackFiles || [],
        setAttribute: function (name) { input[name] = true; },
        addEventListener: function (name, callback) { listeners[name] = callback; },
        click: function () {
          const event = fallbackFiles ? 'change' : 'cancel';
          if (listeners[event]) listeners[event]();
        },
      };
      win.lastPicker = input;
      return input;
    },
  };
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
                delete: function (key) { delete store[String(key)]; },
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
  const sandbox = { window: win, document: win.document, console: console, Map: Map, Promise: Promise, Array: Array, String: String };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return win.FolderLibrary;
}

(async function () {
  // --- Parcours d'un dossier imbriqué ------------------------------------
  const playlistJson = JSON.stringify({ format: 'ytwm-playlist', version: 2, items: [] });
  const sub = dirHandle('Sub', {
    '02 - Fade.mp3': fileHandle('02 - Fade.mp3', 2000),
    'notes.txt': fileHandle('notes.txt', 10),
    'playlist.json': fileHandle('playlist.json', 10),
  });
  const root = dirHandle('Set', {
    '10 - Outro.mp3': fileHandle('10 - Outro.mp3', 3000),
    '02 - Intro.mp3': fileHandle('02 - Intro.mp3', 1000),
    '.hidden.mp3': fileHandle('.hidden.mp3', 5),
    'cover.jpg': fileHandle('cover.jpg', 5),
    'Sub': sub,
    'playlist.json': fileHandle('playlist.json', 5, playlistJson),
  });

  const win = makeWindow();
  const dbStore = { current: null };
  win.indexedDB = fakeIndexedDb(dbStore);
  const FL = loadLibrary(win);
  ok(typeof FL.scan === 'function' && typeof FL.resolve === 'function', 'API exposée');

  win.showDirectoryPicker = function () { return Promise.resolve(root); };
  const picked = await FL.pick();
  ok(picked === root && FL.hasFolder() && FL.hasDirectory(), 'pick() associe le dossier');
  ok(FL.folderLabel() === 'Set', 'nom du dossier exposé');
  ok((await FL.readPlaylist(root)) === playlistJson, 'playlist.json existant lu depuis le dossier');
  const emptyRoot = dirHandle('NoPlaylist', { '01.mp3': fileHandle('01.mp3', 50) });
  ok((await FL.readPlaylist(emptyRoot)) === null, 'absence de playlist.json signalée par null');

  const rows = await FL.scan();
  ok(root.listCalls === 1 && sub.listCalls === 1, 'chaque répertoire listé une fois par scan');
  ok(rows.length === 3, 'trois morceaux audio trouvés');
  ok(rows.map((r) => r.path).join('|') === '02 - Intro.mp3|10 - Outro.mp3|Sub/02 - Fade.mp3',
    'chemins relatifs triés naturellement');
  ok(rows.every((r) => r.size === 0 && r.file === null), 'scan handle ne lit aucun fichier');
  ok(!rows.some((r) => /playlist\.json|notes\.txt|cover\.jpg|\.hidden/.test(r.path)),
    'playlist.json, fichiers non audio et cachés ignorés');

  const rowsAgain = await FL.scan();
  ok(rowsAgain.map((r) => r.path).join('|') === rows.map((r) => r.path).join('|'),
    'même dossier rescanné sans perdre les entrées');
  ok(root.listCalls === 2 && sub.listCalls === 2, 'chaque répertoire relisté exactement une fois');

  // --- Résolution d'un chemin -------------------------------------------
  const file = await FL.resolve('Sub/02 - Fade.mp3');
  ok(file && file.name === '02 - Fade.mp3', 'résolution d’un chemin imbriqué');
  const again = await FL.resolve('Sub/02 - Fade.mp3');
  ok(again === file, 'résolution mémoïsée');
  ok((await FL.resolve('inconnu.mp3')) === null, 'fichier absent → null');
  ok((await FL.resolve('')) === null, 'chemin vide → null');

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
  let writeMode = '';
  let writeGranted = false;
  let writtenBlob = null;
  pickedHandle.queryPermission = function (options) { return Promise.resolve(options.mode === 'readwrite' && !writeGranted ? 'prompt' : 'granted'); };
  pickedHandle.requestPermission = function (options) { writeMode = options.mode; writeGranted = true; return Promise.resolve('granted'); };
  pickedHandle.createWritable = function () {
    return Promise.resolve({ write: function (blob) { writtenBlob = blob; return Promise.resolve(); }, close: function () { return Promise.resolve(); } });
  };
  const pickedFile = await pickedHandle.getFile();
  const pickedPath = await FL3.registerPickedFile(pickedHandle, pickedFile);
  ok(pickedPath.startsWith('__picked__/') && pickedPath.endsWith('/LOVANA.mp3'), 'fichier seul reçoit un chemin de playlist stable');
  ok((await FL3.resolve(pickedPath)) === pickedFile, 'fichier seul immédiatement résolvable');
  ok(await FL3.requestWriteAccess(pickedPath), 'la permission d’écriture est demandée sur le handle choisi');
  ok(writeMode === 'readwrite', 'la permission demandée est explicitement readwrite');
  const replacement = { name: 'LOVANA-tagged.mp3' };
  ok(await FL3.writeFile(pickedPath, replacement), 'un fichier choisi avec handle peut être remplacé');
  ok(writtenBlob === replacement, 'le contenu reçu est écrit dans le handle');
  pickedHandle.move = function (newName) { pickedHandle.name = newName; return Promise.resolve(); };
  const renamed = await FL3.renameFile(pickedPath, 'Africando-Gombo.mp3', { name: 'tagged bytes' });
  ok(renamed && renamed.path === pickedPath.replace(/[^/]+$/, 'Africando-Gombo.mp3'), 'le handle choisi peut être renommé');
  ok(renamed.file.name === 'Africando-Gombo.mp3', 'le nouveau File reflète le nom final');
  ok(writtenBlob.name === 'tagged bytes', 'les tags sont écrits avant validation du renommage');
  ok(!(await FL3.requestWriteAccess('../escape.mp3')), 'un chemin remontant ne reçoit jamais de handle d’écriture');
  const FL4 = loadLibrary(win);
  ok(await FL4.ensureAccess(), 'handles de fichiers seuls restaurés depuis IndexedDB');
  const renamedPickedPath = pickedPath.replace(/[^/]+$/, 'Africando-Gombo.mp3');
  ok((await FL4.resolve(renamedPickedPath)).name === 'Africando-Gombo.mp3', 'fichier renommé résolu après rechargement');
  ok((await FL4.resolve(pickedPath)) === null, 'ancien chemin de fichier choisi supprimé d’IndexedDB');

  // --- Repli dossier via <input webkitdirectory> -------------------------
  const winNoFolder = makeWindow();
  const FLNoFolder = loadLibrary(winNoFolder);
  ok((await FLNoFolder.pick()) === null, 'annulation du sélecteur de secours → null');
  ok((await FLNoFolder.ensureAccess()) === false, 'ensureAccess() sans dossier connu → false');

  // --- Aucune invite de permission quand le backend sert les fichiers ------
  const promptRoot = dirHandle('Set', { '01.mp3': fileHandle('01.mp3', 10) });
  promptRoot.queryPermission = function () { return Promise.resolve('prompt'); };
  let promptCalls = 0;
  promptRoot.requestPermission = function () { promptCalls += 1; return Promise.resolve('granted'); };
  const winPrompt = makeWindow();
  winPrompt.showDirectoryPicker = function () { return Promise.resolve(promptRoot); };
  const dbPrompt = { current: promptRoot };
  winPrompt.indexedDB = fakeIndexedDb(dbPrompt);
  const FLPrompt = loadLibrary(winPrompt);
  ok((await FLPrompt.ensureAccess({ allowPrompt: false })) === false,
    'ensureAccess({allowPrompt:false}) ne redemande pas l’accès au dossier');
  ok(promptCalls === 0, 'aucune invite navigateur quand le serveur sait lire le fichier');
  ok((await FLPrompt.ensureAccess()) === true && promptCalls === 1,
    'ensureAccess() reste capable de demander l’accès sans backend');

  const fallbackFiles = [
    { name: '01.mp3', webkitRelativePath: 'Album/01.mp3', size: 10, type: 'audio/mpeg' },
    { name: '02.flac', webkitRelativePath: 'Album/CD2/02.flac', size: 20, type: 'audio/flac' },
    { name: 'playlist.json', webkitRelativePath: 'Album/playlist.json', size: 50, type: 'application/json', text: () => Promise.resolve(playlistJson) },
    { name: 'lisezmoi.txt', webkitRelativePath: 'Album/lisezmoi.txt', size: 1, type: 'text/plain' },
  ];
  const win2 = makeWindow(fallbackFiles);
  const FL2 = loadLibrary(win2);
  const fallbackHandle = await FL2.pick();
  ok(!!fallbackHandle && fallbackHandle.fallback && fallbackHandle.name === 'Album',
    'pick() sans File System Access ouvre le sélecteur de dossier');
  ok(win2.lastPicker.webkitdirectory && win2.lastPicker.multiple, 'sélecteur de secours accepte un dossier entier');
  ok(FL2.hasFolder() && FL2.hasDirectory() && FL2.folderLabel() === 'Album', 'dossier de secours adopté');
  ok((await FL2.readPlaylist(fallbackHandle)) === playlistJson, 'playlist.json lu depuis le FileList');
  const fallbackRows = await FL2.scan(fallbackHandle);
  ok(fallbackRows.length === 2 && fallbackRows[0].path === '01.mp3' && fallbackRows[1].path === 'CD2/02.flac',
    'tous les fichiers audio du dossier sont scannés par chemin relatif');
  ok((await FL2.resolve('01.mp3')) !== null, 'fichier du dossier de secours résolvable');
  ok(FL2.adoptFiles([{ name: 'notes.txt', webkitRelativePath: 'Empty/notes.txt', size: 1 }]) === false,
    'dossier sans audio refusé');
  ok(FL2.folderLabel() === 'Album' && (await FL2.scan()).length === 2,
    'sélection sans audio ne remplace pas le dossier utilisable');

  if (failures) { console.error(failures + ' assertion(s) en échec.'); process.exit(1); }
  console.log('Dossier local : toutes les assertions passent.');
})().catch((err) => { console.error(err); process.exit(1); });
