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
    // L'API réelle n'accepte QU'UN nom par appel : un nom contenant « / » est
    // refusé (c'est ce qui cassait la résolution d'un fichier en sous-dossier
    // alors qu'un mock permissif la laissait passer). Les chemins se parcourent
    // donc segment par segment via getDirectoryHandle.
    getFileHandle: function (file) {
      const target = handle.children && handle.children[String(file)];
      if (!target || target.kind !== 'file') {
        return Promise.reject(Object.assign(new Error('introuvable'), { name: 'NotFoundError' }));
      }
      return Promise.resolve(target);
    },
    getDirectoryHandle: function (dir) {
      const target = handle.children && handle.children[String(dir)];
      if (!target || target.kind !== 'directory') {
        return Promise.reject(Object.assign(new Error('introuvable'), { name: 'NotFoundError' }));
      }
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
  const sandbox = { window: win, document: win.document, console: console, Map: Map, Promise: Promise, Array: Array, String: String, fetch: win.fetch };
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
    '._02 KOFFI DANGER DE MORT-02 KOFFI DANGER DE MORT.mp3': fileHandle('._02 KOFFI DANGER DE MORT-02 KOFFI DANGER DE MORT.mp3', 4096),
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
  ok(rows.length === 4, 'tous les morceaux audio trouvés, hors AppleDouble');
  ok(rows.filter((r) => !r.path.startsWith('.')).map((r) => r.path).join('|') === '02 - Intro.mp3|10 - Outro.mp3|Sub/02 - Fade.mp3',
    'chemins relatifs normaux triés naturellement');
  ok(rows.every((r) => r.size === 0 && r.file === null), 'scan handle ne lit aucun fichier');
  ok(rows.some((r) => r.path === '.hidden.mp3')
    && !rows.some((r) => ['playlist.json', 'notes.txt', 'cover.jpg'].includes(r.path)),
    'playlist.json et fichiers non audio ignorés, audio caché inclus');
  ok(!rows.some((r) => r.path.indexOf('._') === 0),
    'les fichiers AppleDouble (._morceau.mp3) ne sont jamais listés');

  const rowsAgain = await FL.scan();
  ok(rowsAgain.map((r) => r.path).join('|') === rows.map((r) => r.path).join('|'),
    'même dossier rescanné sans perdre les entrées');
  ok(root.listCalls === 2 && sub.listCalls === 2, 'chaque répertoire relisté exactement une fois');

  // The existing playlist.json is overwritten with the fresh folder listing.
  let playlistBlob = null;
  root.children['playlist.json'].createWritable = function () {
    return Promise.resolve({
      write: function (blob) { playlistBlob = blob; return Promise.resolve(); },
      close: function () { return Promise.resolve(); },
    });
  };
  win.Blob = Blob;
  const rebuiltPlaylist = JSON.stringify({ format: 'ytwm-playlist', items: rows.map((row) => row.path) });
  ok(await FL.writePlaylist(rebuiltPlaylist), 'playlist.json existant peut être remplacé');
  ok(await playlistBlob.text() === rebuiltPlaylist, 'le nouveau JSON contient le scan du dossier');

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

  // --- Tous les niveaux de sous-dossiers sont parcourus -------------------
  {
    const d6 = dirHandle('L6', { 'n6.mp3': fileHandle('n6.mp3', 6) });
    const d5 = dirHandle('L5', { 'n5.mp3': fileHandle('n5.mp3', 5), L6: d6 });
    const d4 = dirHandle('L4', { 'n4.mp3': fileHandle('n4.mp3', 4), L5: d5 });
    const d3 = dirHandle('L3', { 'n3.mp3': fileHandle('n3.mp3', 3), L4: d4 });
    const d2 = dirHandle('L2', { 'n2.mp3': fileHandle('n2.mp3', 2), L3: d3 });
    const d1 = dirHandle('L1', { 'n1.mp3': fileHandle('n1.mp3', 1), L2: d2 });
    const deepRoot = dirHandle('Deep', { 'n0.mp3': fileHandle('n0.mp3', 0), L1: d1 });

    const deepWin = makeWindow();
    const deepStore = { current: null };
    deepWin.indexedDB = fakeIndexedDb(deepStore);
    const FLDeep = loadLibrary(deepWin);
    let directoryPickerCalls = 0;
    deepWin.showDirectoryPicker = function () {
      directoryPickerCalls++;
      return Promise.resolve(deepRoot);
    };
    await FLDeep.pick();
    await FLDeep.pick();
    ok(directoryPickerCalls === 2, 'le picker web s’ouvre à chaque nouvel appel même avec un handle');
    const deepPaths = (await FLDeep.scan()).map((r) => r.path);
    ok(deepPaths.length === 7 && deepPaths.includes('L1/L2/L3/L4/L5/L6/n6.mp3'),
      'tous les fichiers des sous-dossiers profonds sont inclus (' + deepPaths.length + ')');
    ok(d6.listCalls === 1, 'le sixième niveau est également parcouru');
    ok((await FLDeep.resolve('L1/L2/L3/L4/L5/L6/n6.mp3')).name === 'n6.mp3',
      'un fichier profondément imbriqué est résolvable');

    // Le repli webkitdirectory conserve aussi les chemins à grande profondeur.
    const deepFallback = makeWindow([
      { name: 'a.mp3', webkitRelativePath: 'Root/a.mp3', size: 1, type: 'audio/mpeg' },
      { name: 'g.mp3', webkitRelativePath: 'Root/1/2/3/4/5/6/g.mp3', size: 1, type: 'audio/mpeg' },
    ]);
    const FLFallbackDeep = loadLibrary(deepFallback);
    await FLFallbackDeep.pick();
    const fallbackDeepPaths = (await FLFallbackDeep.scan()).map((r) => r.path);
    ok(fallbackDeepPaths.includes('1/2/3/4/5/6/g.mp3'),
      'le repli dossier conserve les pistes au-delà de quatre sous-dossiers');
  }

  // --- Un sous-dossier illisible n'efface pas les autres -------------------
  {
    const broken = {
      kind: 'directory',
      name: 'Broken',
      entries: async function* () { throw Object.assign(new Error('droits refusés'), { name: 'NotAllowedError' }); },
    };
    const readable = dirHandle('Ok', { 'ok.mp3': fileHandle('ok.mp3', 3) });
    const guardRoot = dirHandle('Guard', {
      'root.mp3': fileHandle('root.mp3', 1),
      Broken: broken,
      Ok: readable,
    });
    const guardWin = makeWindow();
    const FLGuard = loadLibrary(guardWin);
    guardWin.showDirectoryPicker = function () { return Promise.resolve(guardRoot); };
    await FLGuard.pick();
    const guardPaths = (await FLGuard.scan()).map((r) => r.path);
    ok(guardPaths.length === 2 && guardPaths.includes('Ok/ok.mp3') && guardPaths.includes('root.mp3'),
      'un sous-dossier illisible est ignoré, les autres sont quand même inclus (' + guardPaths.join(', ') + ')');
  }

  // --- Le parcours reste borné et descend toujours (40 dossiers frères) ----
  {
    const siblings = {};
    for (let i = 0; i < 40; i += 1) {
      const dirName = 'D' + String(i).padStart(2, '0');
      siblings[dirName] = dirHandle(dirName, {
        Leaf: dirHandle('Leaf', { 't.mp3': fileHandle('t.mp3', i) }),
      });
    }
    const wideRoot = dirHandle('Wide', siblings);
    const wideWin = makeWindow();
    const FLWide = loadLibrary(wideWin);
    wideWin.showDirectoryPicker = function () { return Promise.resolve(wideRoot); };
    await FLWide.pick();
    const widePaths = (await FLWide.scan()).map((r) => r.path);
    ok(widePaths.length === 40 && widePaths.includes('D07/Leaf/t.mp3'),
      'quarante sous-dossiers frères sont tous parcourus (' + widePaths.length + ')');
  }

  // No arbitrary count cap: include every audio file found.
  const manyChildren = Object.fromEntries(Array.from({ length: 2005 }, (_, index) => {
    const name = 'Track-' + String(index).padStart(4, '0') + '.mp3';
    return [name, fileHandle(name, 1)];
  }));
  const manyRoot = dirHandle('Many', manyChildren);
  const manyWin = makeWindow();
  const FLMany = loadLibrary(manyWin);
  manyWin.showDirectoryPicker = function () { return Promise.resolve(manyRoot); };
  await FLMany.pick();
  ok((await FLMany.scan()).length === 2005, 'tous les fichiers audio sont inclus sans plafond de 2000');

  // SAF must win over any WebView-exposed browser directory API.
  const hybridWin = makeWindow();
  let nativePickerCalls = 0;
  let webPickerCalls = 0;
  hybridWin.ReactNativeWebView = { postMessage: function () { nativePickerCalls++; } };
  hybridWin.showDirectoryPicker = function () {
    webPickerCalls++;
    return Promise.resolve(dirHandle('WebChooser', { 'wrong.mp3': fileHandle('wrong.mp3', 1) }));
  };
  hybridWin.fetch = function () {
    return Promise.resolve({ ok: true, json: function () {
      return Promise.resolve({ configured: true, name: 'NativeChooser', files: [] });
    } });
  };
  const FLHybrid = loadLibrary(hybridWin);
  const hybridPick = FLHybrid.pick();
  ok(nativePickerCalls === 1 && webPickerCalls === 0,
    'React Native always opens SAF instead of a WebView file/directory picker');
  await FLHybrid.acceptMobileFolder(true);
  ok((await hybridPick).native, 'native folder chooser response adopted in hybrid WebView');

  // --- Picker de dossier SAF Android via le shell React Native --------------
  const mobileWin = makeWindow();
  let postedMessage = '';
  let nativePickRequests = 0;
  mobileWin.ReactNativeWebView = { postMessage: function (value) {
    postedMessage = value;
    nativePickRequests++;
  } };
  let nativeRows = [{ path: 'CD1/01 - Intro.mp3', name: '01 - Intro.mp3', size: 1234 }];
  const mobileFetches = [];
  mobileWin.fetch = function (url, options) {
    mobileFetches.push({ url, options });
    return Promise.resolve({ ok: true, json: function () {
      return Promise.resolve({
        configured: true,
        name: 'Audio',
        files: nativeRows,
      });
    } });
  };
  const FLMobile = loadLibrary(mobileWin);
  // Le dossier SAF est relu dès le chargement du module : une playlist
  // restaurée reste jouable sans re-choisir le dossier à la main.
  await FLMobile.restore();
  ok(FLMobile.hasFolder(), 'dossier SAF restauré au chargement, sans geste utilisateur');
  const mobilePick = FLMobile.pick();
  ok(JSON.parse(postedMessage).type === 'pick-folder', 'Android demande le sélecteur natif de dossier');
  await FLMobile.acceptMobileFolder(true);
  const mobileResult = await mobilePick;
  ok(mobileResult && mobileResult.native && mobileResult.name === 'Audio', 'sélection SAF adoptée');
  ok(FLMobile.hasDirectory(), 'dossier SAF reste associé après le premier choix');
  ok((await FLMobile.scan()).length === 1 && mobileFetches[mobileFetches.length - 1].url === '/api/mobile-folder?refresh=1',
    'le scan Android relit le dossier, pas la liste mise en cache');
  nativeRows = nativeRows.concat([
    { path: 'CD1/02.mp3', name: '02.mp3', size: 99 },
    { path: 'CD1/._02.mp3', name: '._02.mp3', size: 4096 },
    { path: '._01 - Intro.mp3', name: '._01 - Intro.mp3', size: 4096 },
  ]);
  const refreshedRows = await FLMobile.scan();
  ok(refreshedRows.length === 2 && refreshedRows.some((row) => row.path === 'CD1/02.mp3'),
    'les nouveaux morceaux apparus dans le dossier entrent au prochain scan');
  ok(!refreshedRows.some((row) => row.path.indexOf('._') === 0 || row.path.indexOf('/._') !== -1),
    'les fichiers AppleDouble du dossier SAF sont écartés au scan');
  const secondMobilePick = FLMobile.pick();
  ok(nativePickRequests === 2 && JSON.parse(postedMessage).type === 'pick-folder',
    'un second appel rouvre le sélecteur SAF même avec un dossier déjà associé');
  await FLMobile.acceptMobileFolder(true);
  ok((await secondMobilePick).native, 'le second choix SAF est correctement adopté');
  ok((await FLMobile.readPlaylist()) === null, 'playlist.json ne remplace jamais le scan Android');
  ok((await FLMobile.resolve('CD1/01 - Intro.mp3')) === '/api/mobile-folder/file?path=CD1%2F01%20-%20Intro.mp3',
    'fichier SAF résolu par l’URL de streaming locale');
  const savedNativePlaylist = JSON.stringify({ format: 'ytwm-playlist', version: 2, items: refreshedRows });
  ok(await FLMobile.writePlaylist(savedNativePlaylist)
    && mobileFetches[mobileFetches.length - 1].url === '/api/mobile-folder/playlist'
    && mobileFetches[mobileFetches.length - 1].options.method === 'POST'
    && JSON.parse(mobileFetches[mobileFetches.length - 1].options.body).text === savedNativePlaylist,
    'playlist reconstruite écrite dans le dossier SAF');

  // Clé USB remontée : le scan date d'avant l'éjection, donc le chemin manque.
  // Un rescan de rattrapage doit suffire — sans lui la piste restait
  // « introuvable ou accès refusé » alors que le fichier était revenu.
  nativeRows = nativeRows.concat([{ path: 'CD1/03 - Retour.mp3', name: '03 - Retour.mp3', size: 77 }]);
  const beforeRescan = mobileFetches.length;
  ok((await FLMobile.resolve('CD1/03 - Retour.mp3')) === '/api/mobile-folder/file?path=CD1%2F03%20-%20Retour.mp3',
    'un chemin apparu depuis le dernier scan est résolu après un rescan');
  ok(mobileFetches.slice(beforeRescan).some((call) => call.url === '/api/mobile-folder?refresh=1'),
    'le rattrapage passe par un scan du dossier');
  const afterRescan = mobileFetches.length;
  ok((await FLMobile.resolve('CD1/99 - Fantome.mp3')) === null,
    'un chemin réellement absent rend null');
  ok(mobileFetches.slice(afterRescan).filter((call) => call.url === '/api/mobile-folder?refresh=1').length <= 1,
    'un seul rescan par tentative, jamais de boucle');

  if (failures) { console.error(failures + ' assertion(s) en échec.'); process.exit(1); }
  console.log('Dossier local : toutes les assertions passent.');
})().catch((err) => { console.error(err); process.exit(1); });
