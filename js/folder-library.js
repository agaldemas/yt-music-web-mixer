/* folder-library.js — Dossier local de MP3 d'une playlist
 *
 * Un navigateur ne lit jamais un chemin arbitraire : un MP3 n'est jouable que
 * via un FileSystemDirectoryHandle obtenu par un geste utilisateur
 * (`showDirectoryPicker`). Ce module isole ce point unique et sert de
 * résolveur `chemin relatif → File` au reste de l'app (playlist, mix).
 *
 * Repli sans File System Access (Safari/Firefox) : `<input webkitdirectory>`
 * donne une liste de File avec `webkitRelativePath`. Lecture seule — aucune
 * écriture de playlist.json dans ce mode, le JSON est téléchargé.
 *
 * Le handle vit en mémoire pour la session : après un rechargement de page, le
 * dossier doit être réassocié (un bouton, pas une migration).
 */
(function () {
  'use strict';

  var AUDIO_RE = /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i;
  var PLAYLIST_FILE = 'playlist.json';
  var MAX_FILES = 2000;
  var DB_NAME = 'ytwm-folder';
  var DB_STORE = 'handles';
  var DB_KEY = 'current';

  var handle = null;      // FileSystemDirectoryHandle (Chromium)
  var label = '';         // nom du dossier, affiché une fois dans la popup
  var files = new Map();  // path → File issu d'un dossier (cache + repli sans handle)
  var pickedFiles = new Map(); // path → File choisi seul, disponible dans cette page
  var fileHandles = new Map(); // path → FileSystemFileHandle (fichiers choisis un à un)

  function supported() { return typeof window.showDirectoryPicker === 'function'; }
  function hasFolder() { return !!handle || files.size > 0 || pickedFiles.size > 0; }
  function folderLabel() { return label; }

  // ===== Persistance du handle (IndexedDB) =====
  // Un FileSystemDirectoryHandle est clonable : on le garde pour que la
  // playlist chargée au démarrage reste jouable sans redemander un dossier.
  // IndexedDB absent (tests, vieux navigateur) : no-op silencieux.

  function openDb() {
    if (typeof window.indexedDB === 'undefined' || !window.indexedDB) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var req;
      try { req = window.indexedDB.open(DB_NAME, 1); } catch (_) { return resolve(null); }
      req.onupgradeneeded = function () {
        try { req.result.createObjectStore(DB_STORE); } catch (_) { /* déjà créé */ }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
      return undefined;
    });
  }

  function saveHandle(h) {
    return openDb().then(function (db) {
      if (!db || !h) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readwrite');
          tx.objectStore(DB_STORE).put(h, DB_KEY);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (_) { resolve(false); }
      });
    }).catch(function () { return false; });
  }

  function savePickedHandle(path, h) {
    return openDb().then(function (db) {
      if (!db || !h) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readwrite');
          tx.objectStore(DB_STORE).put(h, 'picked:' + path);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (_) { resolve(false); }
      });
    }).catch(function () { return false; });
  }

  function loadPickedHandles() {
    return openDb().then(function (db) {
      if (!db) return [];
      return new Promise(function (resolve) {
        try {
          var store = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE);
          var req = store.getAllKeys();
          req.onsuccess = function () {
            var keys = (req.result || []).filter(function (key) { return String(key).indexOf('picked:') === 0; });
            Promise.all(keys.map(function (key) {
              return new Promise(function (done) {
                var get = store.get(key);
                get.onsuccess = function () { done({ path: String(key).slice(7), handle: get.result || null }); };
                get.onerror = function () { done(null); };
              });
            })).then(resolve);
          };
          req.onerror = function () { resolve([]); };
        } catch (_) { resolve([]); }
      });
    }).catch(function () { return []; });
  }

  // Donne une identité stable à un fichier choisi seul. Le handle, pas son
  // nom, permet de le retrouver plus tard sans copier son contenu au serveur.
  function registerPickedFile(h, file) {
    if (!file || !file.name) return Promise.resolve(null);
    var token = window.crypto && typeof window.crypto.randomUUID === 'function'
      ? window.crypto.randomUUID()
      : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    var name = String(file.name).replace(/[\/\\\u0000-\u001f]/g, '_').replace(/\.\./g, '_');
    var path = '__picked__/' + token + '/' + name;
    pickedFiles.set(path, file);
    if (h) fileHandles.set(path, h);
    return h ? savePickedHandle(path, h).then(function () { return path; }) : Promise.resolve(path);
  }

  function restorePickedFiles() {
    return loadPickedHandles().then(function (rows) {
      return Promise.all(rows.map(function (row) {
        if (!row || !row.handle || typeof row.handle.getFile !== 'function') return false;
        return permission(row.handle).then(function (access) {
          // Ne pas ouvrir plusieurs dialogues de permission au chargement :
          // un handle refusé reste dans la playlist et se réassocie au clic.
          if (access !== 'granted') return false;
          fileHandles.set(row.path, row.handle);
          return row.handle.getFile().then(function (file) {
            files.set(row.path, file);
            return true;
          }).catch(function () { return false; });
        }).catch(function () { return false; });
      }));
    });
  }

  function loadStoredHandle() {
    return openDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readonly');
          var req = tx.objectStore(DB_STORE).get(DB_KEY);
          req.onsuccess = function () { resolve(req.result || null); };
          req.onerror = function () { resolve(null); };
        } catch (_) { resolve(null); }
      });
    }).catch(function () { return null; });
  }

  function permission(h) {
    if (!h || typeof h.queryPermission !== 'function') return Promise.resolve('granted');
    return h.queryPermission({ mode: 'readwrite' }).catch(function () { return 'denied'; });
  }

  // `requestPermission` exige un geste utilisateur : appelé depuis le clic de
  // démarrage du mix, il ne déclenche pas de sélecteur de dossier.
  function requestAccess(h) {
    if (!h || typeof h.requestPermission !== 'function') return Promise.resolve(false);
    return h.requestPermission({ mode: 'readwrite' })
      .then(function (state) { return state === 'granted'; })
      .catch(function () { return false; });
  }

  // Dossier utilisable sans intervention : handle déjà en mémoire, ou
  // retrouvé dans IndexedDB avec la permission encore accordée.
  function ensureAccess() {
    if (hasFolder()) return Promise.resolve(true);
    return restorePickedFiles().then(function () {
      if (hasFolder()) return true;
      if (!supported()) return false;
      return loadStoredHandle().then(function (h) {
        if (!h) return false;
        return permission(h).then(function (state) {
          if (state === 'granted') { adopt(h); return true; }
          if (state !== 'prompt') return false;
          return requestAccess(h).then(function (ok) {
            if (!ok) return false;
            adopt(h);
            return true;
          });
        });
      });
    }).catch(function () { return false; });
  }

  // Associe un handle (choix utilisateur, réassociation ou restauration).
  function adopt(h) {
    handle = h || null;
    label = h && h.name ? h.name : '';
    files.clear();
    if (h) void saveHandle(h);
  }

  function pick() {
    if (!supported()) return Promise.resolve(null);
    return window.showDirectoryPicker({ mode: 'readwrite' })
      .then(function (h) { adopt(h); return h; })
      .catch(function () { return null; }); // annulation : rien ne change
  }

  // Repli lecture seule : FileList d'un input webkitdirectory, ou drop.
  function adoptFiles(fileList) {
    var list = Array.prototype.slice.call(fileList || []);
    if (!list.length) return false;
    files.clear();
    handle = null;
    label = '';
    list.forEach(function (file) {
      var rel = (file.webkitRelativePath || file.name || '').replace(/\\/g, '/');
      if (!rel) return;
      var parts = rel.split('/');
      if (parts.length > 1) {
        if (!label) label = parts[0];
        parts = parts.slice(1);
      }
      var p = parts.join('/');
      if (!p || !AUDIO_RE.test(p)) return;
      files.set(p, file);
    });
    return files.size > 0;
  }

  function isAudio(name) { return AUDIO_RE.test(String(name || '')); }

  function sortRows(rows) {
    return rows.sort(function (a, b) {
      return a.path.localeCompare(b.path, 'fr', { numeric: true, sensitivity: 'base' });
    });
  }

  // Parcours récursif borné. Ne lit pas le contenu des fichiers.
  function scan(dirHandle) {
    var root = dirHandle || handle;
    var out = [];

    if (!root || typeof root.entries !== 'function') {
      // Repli : ce qui a déjà été adopté côté input fichier.
      files.forEach(function (file, p) {
        out.push({ path: p, name: file.name, size: file.size, file: file });
      });
      return Promise.resolve(sortRows(out));
    }

    async function walk(dir, prefix) {
      for await (const entry of dir.entries()) {
        if (out.length >= MAX_FILES) return;
        const name = entry[0];
        const ent = entry[1];
        if (name === PLAYLIST_FILE || name.charAt(0) === '.') continue;
        const p = prefix ? prefix + '/' + name : name;
        if (ent.kind === 'directory') { await walk(ent, p); continue; }
        if (!isAudio(name)) continue;
        try {
          const file = await ent.getFile();
          out.push({ path: p, name: name, size: file.size, file: file });
        } catch (_) { /* fichier illisible : ignoré */ }
      }
    }

    return walk(root, '').then(function () { return sortRows(out); });
  }

  // chemin relatif → File, mémorisé. null si le dossier n'est pas associé ou
  // si le fichier a disparu (dossier déplacé, fichier renommé).
  function resolve(path) {
    var p = String(path || '');
    if (!p) return Promise.resolve(null);
    if (pickedFiles.has(p)) return Promise.resolve(pickedFiles.get(p));
    if (files.has(p)) return Promise.resolve(files.get(p));
    if (fileHandles.has(p)) {
      return fileHandles.get(p).getFile().then(function (file) {
        pickedFiles.set(p, file);
        return file;
      }).catch(function () { return null; });
    }
    if (!handle || typeof handle.getFileHandle !== 'function') return Promise.resolve(null);
    return handle.getFileHandle(p)
      .then(function (fh) { return fh.getFile(); })
      .then(function (file) {
        if (file.size > 0 && files.get(p) === undefined) files.set(p, file);
        return file;
      })
      .catch(function () { return null; });
  }

  // Écrit la playlist dans le dossier choisi. Ne lève jamais : `'unavailable'`
  // laisse l'appelant retomber sur le téléchargement navigateur.
  function writePlaylist(text, fileName) {
    var name = fileName || PLAYLIST_FILE;
    if (!handle || typeof handle.getFileHandle !== 'function') return Promise.resolve('unavailable');
    return handle.getFileHandle(name, { create: true })
      .then(function (fh) { return fh.createWritable(); })
      .then(function (writable) {
        return Promise.resolve(writable.write(text))
          .then(function () { return writable.close(); })
          .then(function () { return 'written'; });
      })
      .catch(function () { return 'unavailable'; });
  }

  window.FolderLibrary = {
    supported: supported,
    hasFolder: hasFolder,
    folderLabel: folderLabel,
    ensureAccess: ensureAccess,
    pick: pick,
    adopt: adopt,
    adoptFiles: adoptFiles,
    scan: scan,
    resolve: resolve,
    registerPickedFile: registerPickedFile,
    writePlaylist: writePlaylist,
    PLAYLIST_FILE: PLAYLIST_FILE,
    MAX_FILES: MAX_FILES,
  };
})();
