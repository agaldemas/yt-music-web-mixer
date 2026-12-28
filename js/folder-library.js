/* English summary: Manage selected music folders and resolve playlist-relative audio files. */
/* folder-library.js — Dossier local de MP3 d'une playlist
 *
 * Un navigateur ne lit jamais un chemin arbitraire : un MP3 n'est jouable que
 * via un FileSystemDirectoryHandle obtenu par un geste utilisateur
 * (`showDirectoryPicker`). Ce module isole ce point unique et sert de
 * résolveur `chemin relatif → File` au reste de l'app (playlist, mix).
 *
 * Repli sans File System Access (Safari/Firefox) : `<input webkitdirectory>`
 * donne une liste de File avec `webkitRelativePath`. Ce repli reste en lecture seule.
 * Dans l'application Android, le shell natif ouvre le sélecteur SAF de dossiers et
 * le serveur local scanne/sert les chemins relatifs et met à jour playlist.json.
 *
 * Le handle navigateur vit en mémoire pour la session : après un rechargement,
 * le dossier doit être réassocié. Android conserve le droit SAF dans
 * SharedPreferences et peut le réutiliser.
 */
(function () {
  'use strict';

  var AUDIO_RE = /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i;
  var PLAYLIST_FILE = 'playlist.json';
  var DB_NAME = 'ytwm-folder';
  var DB_STORE = 'handles';
  var DB_KEY = 'current';

  var handle = null;      // FileSystemDirectoryHandle (Chromium)
  var label = '';         // nom du dossier, affiché une fois dans la popup
  var files = new Map();  // path → File issu d'un dossier (cache + repli sans handle)
  var pickedFiles = new Map(); // path → File choisi seul, disponible dans cette page
  var fileHandles = new Map(); // path → FileSystemFileHandle (fichiers choisis un à un)
  var playlistFile = null; // playlist.json issu du sélecteur webkitdirectory
  var mobileFolder = false; // dossier SAF sélectionné par le shell Android
  var mobileRows = [];

  var pendingMobilePick = null;

  function supported() { return typeof window.showDirectoryPicker === 'function'; }
  function hasFolder() { return mobileFolder || !!handle || files.size > 0 || pickedFiles.size > 0 || !!playlistFile; }

  // Android démonte un volume USB OTG laissé inactif : le dossier reste
  // « associé » mais son arbre ne répond plus. Le natif le signale
  // (`folder-ejected` / `folder-mounted`, voir FolderWatch.kt) et la popup
  // annonce alors le dossier hors d'atteinte au lieu d'un fichier illisible.
  let reachable = true;
  function isReachable() { return reachable; }
  function setReachable(value) { reachable = value !== false; }
  // Un seul rescan de rattrapage à la fois dans `resolve()` (voir plus bas).
  let rescanTries = 0;
  function hasDirectory() { return mobileFolder || !!handle || (!!label && (files.size > 0 || !!playlistFile)); }
  function folderLabel() { return label; }

  // Restauration du dossier SAF au lancement.
  //
  // Android conserve l'autorisation SAF dans ses préférences et le serveur
  // embarqué relit la sélection à la première requête. La page, elle, repartait
  // à zéro : une playlist restaurée gardait ses lignes `local` sans qu'aucun
  // chemin ne se résolve, jusqu'à re-choisir le dossier à la main. On demande
  // donc l'état au serveur dès le chargement du module.
  var mobileRestore = null;

  function restoreMobileFolder() {
    if (!window.ReactNativeWebView) return Promise.resolve(false);
    if (mobileFolder) return Promise.resolve(true);
    if (mobileRestore) return mobileRestore;
    mobileRestore = fetch('/api/mobile-folder', { cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data || !data.configured) return false;
        mobileFolder = true;
        mobileRows = Array.isArray(data.files) ? data.files : [];
        handle = null;
        files.clear();
        pickedFiles.clear();
        playlistFile = null;
        label = String(data.name || 'Dossier');
        // Le natif dit si le volume répond : une page relancée pendant que la
        // clé est démontée doit l'afficher tout de suite, sans attendre un
        // événement `folder-mounted` qui n'arrivera qu'au remontage.
        if (data.reachable === false) setReachable(false);
        return true;
      })
      .catch(function () { return false; })
      .then(function (value) {
        mobileRestore = null;
        return value;
      });
    return mobileRestore;
  }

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
    return h.queryPermission({ mode: 'read' }).catch(function () { return 'denied'; });
  }

  // `requestPermission` exige un geste utilisateur : appelé depuis le clic de
  // démarrage du mix, il ne déclenche pas de sélecteur de dossier.
  function requestAccess(h) {
    if (!h || typeof h.requestPermission !== 'function') return Promise.resolve(false);
    return h.requestPermission({ mode: 'read' })
      .then(function (state) { return state === 'granted'; })
      .catch(function () { return false; });
  }

  // Dossier utilisable sans intervention : handle déjà en mémoire, ou
  // retrouvé dans IndexedDB avec la permission encore accordée.
  // `allowPrompt: false` évite l'invite navigateur « Voir et modifier vos
  // fichiers » quand le backend sait déjà servir le fichier.
  function ensureAccess(options) {
    var allowPrompt = !options || options.allowPrompt !== false;
    if (hasFolder()) return Promise.resolve(true);
    return restoreMobileFolder().then(function (restored) {
      if (restored) return true;
      return restorePickedFiles();
    }).then(function () {
      if (hasFolder()) return true;
      if (!supported()) return false;
      return loadStoredHandle().then(function (h) {
        if (!h) return false;
        return permission(h).then(function (state) {
          if (state === 'granted') { adopt(h); return true; }
          if (state !== 'prompt' || !allowPrompt) return false;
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
    mobileFolder = false;
    mobileRows = [];
    label = h && h.name ? h.name : '';
    files.clear();
    playlistFile = null;
    if (h) void saveHandle(h);
  }

  function pickFiles() {
    if (typeof document === 'undefined' || !document.body) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var input = document.createElement('input');
      var settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        if (input.parentNode) input.parentNode.removeChild(input);
        resolve(result);
      }
      input.type = 'file';
      input.multiple = true;
      input.hidden = true;
      input.accept = '.mp3,.m4a,.wav,.ogg,.flac,.aac,.opus,.json,application/json';
      input.setAttribute('webkitdirectory', '');
      input.addEventListener('change', function () {
        if (!adoptFiles(input.files)) return finish(null);
        finish({ name: label, fallback: true });
      }, { once: true });
      input.addEventListener('cancel', function () { finish(null); }, { once: true });
      document.body.appendChild(input);
      try { input.click(); } catch (_) { finish(null); }
    });
  }

  function requestMobileFolder() {
    if (!window.ReactNativeWebView || pendingMobilePick) return Promise.resolve(null);
    return new Promise(function (resolve) {
      pendingMobilePick = resolve;
      try {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'pick-folder' }));
      } catch (_) {
        pendingMobilePick = null;
        resolve(null);
      }
    });
  }

  // Called by the React Native shell after ACTION_OPEN_DOCUMENT_TREE completes.
  function acceptMobileFolder(selected) {
    var finish = pendingMobilePick;
    if (!finish) return Promise.resolve(null);
    if (!selected) {
      pendingMobilePick = null;
      finish(null);
      return Promise.resolve(null);
    }
    return fetch('/api/mobile-folder', { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('Dossier Android indisponible');
      return res.json();
    }).then(function (data) {
      if (!data || !data.configured) throw new Error('Dossier Android non associé');
      mobileFolder = true;
      mobileRows = Array.isArray(data.files) ? data.files : [];
      handle = null;
      files.clear();
      playlistFile = null;
      label = String(data.name || 'Dossier');
      var result = { name: label, native: true };
      pendingMobilePick = null;
      finish(result);
      return result;
    }).catch(function () {
      pendingMobilePick = null;
      finish(null);
      return null;
    });
  }

  function pick() {
    // In the React Native WebView, always use Android's SAF picker. Some WebView
    // versions expose showDirectoryPicker but implement it as a file chooser.
    if (window.ReactNativeWebView) return requestMobileFolder();
    if (supported()) {
      return window.showDirectoryPicker({ mode: 'read' })
        .then(function (h) { adopt(h); return h; })
        .catch(function () { return null; }); // annulation : rien ne change
    }
    return pickFiles();
  }

  // Repli lecture seule : FileList d'un input webkitdirectory, ou drop.
  function adoptFiles(fileList) {
    var list = Array.prototype.slice.call(fileList || []);
    if (!list.length) return false;
    var nextFiles = new Map();
    var nextLabel = '';
    var nextPlaylistFile = null;
    list.forEach(function (file) {
      var rel = (file.webkitRelativePath || file.name || '').replace(/\\/g, '/');
      if (!rel) return;
      var parts = rel.split('/');
      if (parts.length > 1) {
        if (!nextLabel) nextLabel = parts[0];
        parts = parts.slice(1);
      }
      var p = parts.join('/');
      if (p === PLAYLIST_FILE) { nextPlaylistFile = file; return; }
      if (!p || !isAudio(p)) return;
      nextFiles.set(p, file);
    });
    if (!nextFiles.size && !nextPlaylistFile) return false;
    files.clear();
    nextFiles.forEach(function (file, p) { files.set(p, file); });
    handle = null;
    mobileFolder = false;
    mobileRows = [];
    label = nextLabel;
    playlistFile = nextPlaylistFile;
    return true;
  }

  // Fichiers « AppleDouble » (._morceau.mp3) : métadonnées macOS déposées par
  // une copie depuis un disque exFAT/FAT, jamais de l'audio. Les lister donnait
  // une ligne de playlist illisible (« fichier local introuvable ou illisible »).
  function isAppleDouble(name) {
    return String(name || '').split('/').some(function (seg) { return seg.indexOf('._') === 0; });
  }

  function isAudio(name) {
    var value = String(name || '');
    return !!value && !isAppleDouble(value) && AUDIO_RE.test(value);
  }

  function sortRows(rows) {
    return rows.sort(function (a, b) {
      return a.path.localeCompare(b.path, 'fr', { numeric: true, sensitivity: 'base' });
    });
  }

  // Parcours récursif complet du dossier sélectionné : AUCUNE limite de
  // profondeur, tous les sous-dossiers sont explorés. Ne lit pas le contenu
  // des fichiers audio (nom + chemin seulement).
  // Deux garanties : un sous-dossier illisible est ignoré sans faire échouer
  // les autres (une entrée cassée ne doit pas vider la playlist), et la lecture
  // reste bornée en parallèle (une bibliothèque de mille albums n'ouvre pas
  // mille itérateurs de dossier à la fois).
  var SCAN_PARALLEL = 8;

  function scan(dirHandle) {
    if (mobileFolder) {
      return fetch('/api/mobile-folder?refresh=1', { cache: 'no-store' }).then(function (res) {
        if (!res.ok) throw new Error('Dossier Android indisponible');
        return res.json();
      }).then(function (data) {
        if (!data || !data.configured) throw new Error('Dossier Android non associé');
        // Le natif dit si le volume répond encore : une page rechargée pendant
        // que la clé est démontée doit le savoir sans attendre un événement.
        if (data.reachable === false) setReachable(false);
        mobileRows = (Array.isArray(data.files) ? data.files : []).filter(function (row) {
          return row && isAudio(row.path);
        });
        return sortRows(mobileRows.map(function (row) {
          return { path: row.path, name: row.name, size: Number(row.size) || 0, file: null };
        }));
      });
    }
    var root = dirHandle || handle;
    var out = [];

    if (!root || (typeof root.entries !== 'function' && typeof root.values !== 'function')) {
      // Repli : ce qui a déjà été adopté côté input fichier.
      files.forEach(function (file, p) {
        out.push({ path: p, name: file.name, size: file.size, file: file });
      });
      return Promise.resolve(sortRows(out));
    }

    // Une tâche = un dossier à lister. Le dossier est lu ici, ses enfants sont
    // renvoyés à la boucle appelante, qui garde au plus SCAN_PARALLEL lectures
    // en vol. Un dossier illisible (droits, support retiré) n'interrompt jamais
    // le parcours : il est simplement ignoré.
    async function readDirectory(job) {
      var entries = [];
      try {
        function push(entry) {
          if (!entry) return;
          entries.push(Array.isArray(entry) ? entry : [entry.name, entry]);
        }
        if (typeof job.handle.entries === 'function') {
          for await (const entry of job.handle.entries()) push(entry);
        } else if (typeof job.handle.values === 'function') {
          for await (const entry of job.handle.values()) push(entry);
        }
      } catch (_) {
        return [];
      }
      var subdirectories = [];
      for (var i = 0; i < entries.length; i += 1) {
        var name = entries[i][0];
        var ent = entries[i][1];
        if (name === undefined || name === null || ent === undefined || ent === null) continue;
        name = String(name);
        if (!name || name === PLAYLIST_FILE) continue;
        var p = job.prefix ? job.prefix + '/' + name : name;
        if (ent.kind === 'directory') {
          subdirectories.push({ handle: ent, prefix: p });
        } else if (isAudio(name)) {
          out.push({ path: p, name: name, size: 0, file: null });
        }
      }
      return subdirectories;
    }

    async function collect() {
      var queue = [{ handle: root, prefix: '' }];
      while (queue.length) {
        var batch = queue.splice(0, SCAN_PARALLEL);
        var found = await Promise.all(batch.map(function (job) { return readDirectory(job); }));
        found.forEach(function (list) {
          for (var i = 0; i < list.length; i += 1) queue.push(list[i]);
        });
      }
    }

    return collect().then(function () { return sortRows(out); });
  }

  function fileText(file) {
    if (file && typeof file.text === 'function') return file.text();
    if (typeof window.FileReader !== 'function') return Promise.reject(new Error('Lecture de playlist.json indisponible'));
    return new Promise(function (resolve, reject) {
      var reader = new window.FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(reader.error || new Error('Lecture de playlist.json impossible')); };
      reader.readAsText(file);
    });
  }

  // Texte de playlist.json à la racine, ou null si le fichier n'existe pas.
  function readPlaylist(dirHandle) {
    if (mobileFolder) return Promise.resolve(null);
    var root = dirHandle || handle;
    if (root && typeof root.getFileHandle === 'function') {
      return root.getFileHandle(PLAYLIST_FILE)
        .then(function (fileHandle) { return fileHandle.getFile(); })
        .then(fileText)
        .catch(function (err) {
          if (err && err.name === 'NotFoundError') return null;
          throw err;
        });
    }
    return playlistFile ? fileText(playlistFile) : Promise.resolve(null);
  }

  // Handle du sous-répertoire qui contient `parts` (dernier segment = nom du
  // fichier). L'API de fichiers n'accepte qu'UN nom par appel : un chemin
  // `Album/CD/01.mp3` se parcourt donc segment par segment. `null` si un
  // segment n'existe pas.
  function directoryFor(parts) {
    if (!handle || typeof handle.getDirectoryHandle !== 'function') return Promise.resolve(null);
    var current = Promise.resolve(handle);
    parts.slice(0, -1).forEach(function (part) {
      current = current.then(function (directory) { return directory.getDirectoryHandle(part); });
    });
    return current.catch(function () { return null; });
  }

  // chemin relatif → File/URL de flux. null si le dossier n'est pas associé,
  // si le fichier a disparu ou si le chemin est mal formé.
  function resolve(path) {
    var p = String(path || '');
    if (!p) return Promise.resolve(null);
    if (mobileFolder) {
      if (mobileRows.some(function (row) { return row.path === p; })) {
        return Promise.resolve('/api/mobile-folder/file?path=' + encodeURIComponent(p));
      }
      // Chemin absent du dernier scan : la clé a pu être remontée (ou le
      // dossier rescanné par le natif) entre-temps. Un seul rescan de
      // rattrapage, puis on tranche — sans lui la piste restait « introuvable »
      // alors que le fichier était revenu.
      if (rescanTries > 0) return Promise.resolve(null);
      rescanTries += 1;
      return scan().catch(function () { return null; }).then(function () {
        rescanTries -= 1;
        if (!mobileRows.some(function (row) { return row.path === p; })) return null;
        return '/api/mobile-folder/file?path=' + encodeURIComponent(p);
      });
    }
    if (pickedFiles.has(p)) return Promise.resolve(pickedFiles.get(p));
    if (files.has(p)) return Promise.resolve(files.get(p));
    if (fileHandles.has(p)) {
      return fileHandles.get(p).getFile().then(function (file) {
        pickedFiles.set(p, file);
        return file;
      }).catch(function () { return null; });
    }
    if (!handle || typeof handle.getFileHandle !== 'function') return Promise.resolve(null);
    var parts = p.split('/');
    if (parts.some(function (part) { return !part || part === '.' || part === '..'; })) {
      return Promise.resolve(null);
    }
    return directoryFor(parts).then(function (directory) {
      if (!directory || typeof directory.getFileHandle !== 'function') return null;
      return directory.getFileHandle(parts[parts.length - 1]).then(function (fh) { return fh.getFile(); });
    })
      .then(function (file) {
        if (file.size > 0 && files.get(p) === undefined) files.set(p, file);
        return file;
      })
      .catch(function () { return null; });
  }

  function hasControlCharacters(value) {
    for (var i = 0; i < value.length; i += 1) if (value.charCodeAt(i) < 32) return true;
    return false;
  }

  function safeWritePath(value) {
    var p = typeof value === 'string' ? value : '';
    return !!p && p.length <= 500 && p.toLowerCase().slice(-4) === '.mp3'
      && p.charAt(0) !== '/' && p.indexOf(String.fromCharCode(92)) === -1
      && p.split('/').every(function (part) { return !!part && part !== '.' && part !== '..' && !hasControlCharacters(part); });
  }

  function getWritableHandle(path) {
    var p = String(path || '');
    if (!safeWritePath(p)) return Promise.resolve(null);
    if (fileHandles.has(p)) return Promise.resolve(fileHandles.get(p));
    var parts = p.split('/');
    return directoryFor(parts).then(function (directory) {
      if (!directory || typeof directory.getFileHandle !== 'function') return null;
      return directory.getFileHandle(parts[parts.length - 1], { create: false });
    }).catch(function () { return null; });
  }

  function writePermission(fileHandle, request) {
    if (!fileHandle || typeof fileHandle.createWritable !== 'function') return Promise.resolve(false);
    if (typeof fileHandle.queryPermission !== 'function') return Promise.resolve(true);
    return fileHandle.queryPermission({ mode: 'readwrite' }).then(function (state) {
      if (state === 'granted') return true;
      if (!request || typeof fileHandle.requestPermission !== 'function') return false;
      return fileHandle.requestPermission({ mode: 'readwrite' }).then(function (next) { return next === 'granted'; });
    }).catch(function () { return false; });
  }

  function requestWriteAccess(path) {
    // Android : l'écriture passe par le serveur embarqué, qui tient
    // l'autorisation SAF (accordée et persistée par le sélecteur de dossier).
    if (mobileFolder) return Promise.resolve(!!String(path || ''));
    return getWritableHandle(path).then(function (fileHandle) {
      return writePermission(fileHandle, true);
    });
  }

  // Écriture native : le serveur réécrit le document SAF sous `name` et
  // supprime `replacePath` s'il désigne un autre document. Les cartes locales
  // sont mises à jour ici, sinon `resolve()` continuerait d'annoncer l'ancien
  // chemin (et la playlist avec lui).
  function writeMobileFile(name, blob, replacePath) {
    var save = window.MobileSave;
    if (!save || typeof save.rename !== 'function') return Promise.resolve(null);
    return save.rename(blob, name, replacePath).then(function (result) {
      var newPath = String(result && result.path || name);
      var size = Number(result && result.size) || Number(blob && blob.size) || 0;
      [replacePath, newPath].forEach(function (path) {
        if (!path) return;
        files.delete(path);
        pickedFiles.delete(path);
        mobileRows = mobileRows.filter(function (row) { return row.path !== path; });
      });
      if (blob) { files.set(newPath, blob); pickedFiles.set(newPath, blob); }
      mobileRows.push({ path: newPath, name: String(result && result.name || name), size: size });
      return { path: newPath, file: blob || null, name: String(result && result.name || name) };
    }).catch(function () { return null; });
  }

  function deletePickedHandle(path) {
    return openDb().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readwrite');
          tx.objectStore(DB_STORE).delete('picked:' + path);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (_) { resolve(false); }
      });
    }).catch(function () { return false; });
  }

  function requestDirectoryWriteAccess(directory) {
    if (!directory || typeof directory.queryPermission !== 'function') return Promise.resolve(!!directory);
    return directory.queryPermission({ mode: 'readwrite' }).then(function (state) {
      if (state === 'granted') return true;
      if (typeof directory.requestPermission !== 'function') return false;
      return directory.requestPermission({ mode: 'readwrite' }).then(function (next) { return next === 'granted'; });
    }).catch(function () { return false; });
  }

  function writeHandle(fileHandle, blob) {
    if (!fileHandle || typeof fileHandle.createWritable !== 'function') return Promise.resolve(null);
    return fileHandle.createWritable().then(function (writer) {
      return Promise.resolve(writer.write(blob)).then(function () { return writer.close(); });
    }).then(function () { return fileHandle.getFile(); });
  }

  function resolveParentDirectory(path) {
    if (!handle || typeof handle.getDirectoryHandle !== 'function') return Promise.resolve(null);
    var parts = String(path).split('/');
    if (parts[0] === '__picked__') return Promise.resolve(null);
    return directoryFor(parts);
  }

  function updateRenamedMaps(oldPath, newPath, fileHandle, file) {
    fileHandles.delete(oldPath);
    fileHandles.set(newPath, fileHandle);
    files.delete(oldPath);
    pickedFiles.delete(oldPath);
    files.set(newPath, file);
    pickedFiles.set(newPath, file);
    return deletePickedHandle(oldPath).then(function () { return savePickedHandle(newPath, fileHandle); })
      .then(function () { return { path: newPath, file: file }; });
  }

  function renameFile(path, newName, blob) {
    var oldPath = String(path || '');
    var name = String(newName || '').trim();
    if (mobileFolder) {
      if (!name || name.length > 180 || name.indexOf('/') !== -1 || name.indexOf(String.fromCharCode(92)) !== -1
        || hasControlCharacters(name) || !isAudio(name)) return Promise.resolve(null);
      return writeMobileFile(name, blob, oldPath);
    }
    if (!safeWritePath(oldPath) || !safeWritePath(name) || name.indexOf('/') !== -1 || name.indexOf(String.fromCharCode(92)) !== -1) {
      return Promise.resolve(null);
    }
    var parts = oldPath.split('/');
    var newPath = parts.slice(0, -1).concat([name]).join('/');
    if (!safeWritePath(newPath)) return Promise.resolve(null);
    if (newPath === oldPath) {
      return writeFile(oldPath, blob).then(function (written) {
        return written ? resolve(oldPath).then(function (file) { return file ? { path: oldPath, file: file } : null; }) : null;
      });
    }
    return getWritableHandle(oldPath).then(function (fileHandle) {
      if (!fileHandle) return null;
      return writePermission(fileHandle, true).then(function (allowed) {
        if (!allowed) return null;
        if (typeof fileHandle.move === 'function') {
          var moved = false;
          return Promise.resolve(fileHandle.move(name)).then(function () {
            moved = true;
            return writeHandle(fileHandle, blob);
          }).then(function (file) {
            if (!file) throw new Error('Le handle ne peut pas être écrit.');
            return updateRenamedMaps(oldPath, newPath, fileHandle, file);
          }).catch(function () {
            if (moved) return Promise.resolve(fileHandle.move(parts[parts.length - 1])).then(function () { return null; }).catch(function () { return null; });
            return null;
          });
        }
        return resolveParentDirectory(oldPath).then(function (directory) {
          if (!directory || typeof directory.getFileHandle !== 'function' || typeof directory.removeEntry !== 'function') return null;
          return requestDirectoryWriteAccess(directory).then(function (allowedDirectory) {
            if (!allowedDirectory) return null;
            return directory.getFileHandle(name, { create: false }).then(function () {
              return null;
            }).catch(function (error) {
              if (!error || error.name !== 'NotFoundError') return null;
              return directory.getFileHandle(name, { create: true }).then(function (targetHandle) {
                return writeHandle(targetHandle, blob).then(function (newFile) {
                  if (!newFile) throw new Error('Le nouveau handle ne peut pas être écrit.');
                  return directory.removeEntry(parts[parts.length - 1]).then(function () {
                    return updateRenamedMaps(oldPath, newPath, targetHandle, newFile);
                  });
                }).catch(function () {
                  return directory.removeEntry(name).catch(function () {}).then(function () { return null; });
                });
              }).catch(function () { return null; });
            });
          });
        });
      });
    }).catch(function () { return null; });
  }

  function writePlaylist(text) {
    var content = String(text || '');
    if (mobileFolder) {
      return fetch('/api/mobile-folder/playlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: content }),
      }).then(function (res) { return res.ok; }).catch(function () { return false; });
    }
    if (!handle || typeof handle.getFileHandle !== 'function') return Promise.resolve(false);
    return requestDirectoryWriteAccess(handle).then(function (allowed) {
      if (!allowed) return false;
      return handle.getFileHandle(PLAYLIST_FILE, { create: true }).then(function (fileHandle) {
        return writeHandle(fileHandle, new window.Blob([content], { type: 'application/json' }))
          .then(function (file) {
            if (file) playlistFile = file;
            return !!file;
          });
      });
    }).catch(function () { return false; });
  }

  function writeFile(path, blob) {
    if (mobileFolder) {
      var name = String(path || '').split('/').pop();
      return writeMobileFile(name, blob, String(path || '')).then(function (written) { return !!written; });
    }
    return getWritableHandle(path).then(function (fileHandle) {
      return writePermission(fileHandle, false).then(function (allowed) {
        if (!allowed) return false;
        return writeHandle(fileHandle, blob).then(function (file) {
          pickedFiles.set(String(path), file);
          files.set(String(path), file);
          return true;
        });
      });
    });
  }

  window.FolderLibrary = {
    supported: supported,
    hasFolder: hasFolder,
    isReachable: isReachable,
    setReachable: setReachable,
    hasDirectory: hasDirectory,
    folderLabel: folderLabel,
    ensureAccess: ensureAccess,
    pick: pick,
    acceptMobileFolder: acceptMobileFolder,
    adopt: adopt,
    adoptFiles: adoptFiles,
    scan: scan,
    readPlaylist: readPlaylist,
    resolve: resolve,
    writeFile: writeFile,
    writePlaylist: writePlaylist,
    renameFile: renameFile,
    requestWriteAccess: requestWriteAccess,
    registerPickedFile: registerPickedFile,
    // Android : dossier SAF retrouvé au lancement (l'autorisation est déjà
    // détenue par l'app depuis le choix initial).
    restore: restoreMobileFolder,
    isMobileFolder: function () { return mobileFolder; },
    PLAYLIST_FILE: PLAYLIST_FILE,
  };

  // Le dossier SAF est relu dès le chargement, sans geste utilisateur : une
  // playlist restaurée doit être jouable immédiatement.
  if (window.ReactNativeWebView) void restoreMobileFolder();
})();
