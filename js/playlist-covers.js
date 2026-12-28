/* English summary: Show embedded cover art of local playlist tracks, read once per path and only for visible rows. */
/* playlist-covers.js — vignette des MP3 locaux dans la playlist
 *
 * Les entrées `src: 'local'` n'ont pas de `thumbnailUrl` : leur vignette est la
 * pochette ID3 (frame APIC) du fichier. Elle est lue **à la demande**, pour les
 * seules lignes visibles (`js/queue-panel.js` observe le défilement) et une
 * seule fois par chemin : une playlist de 1 274 entrées ne doit déclencher ni
 * 1 274 requêtes ni 1 274 lectures disque au rendu.
 *
 * Le décodage et l'object URL sont ceux de `ID3.pictureUrl` (`js/id3.js`), déjà
 * utilisés par le deck local — aucune troisième implémentation de l'APIC.
 *
 * Sources, dans l'ordre :
 *   1. pochette ID3 du fichier — dossier associé dans le navigateur
 *      (`FolderLibrary.resolve`, lecture disque), sinon dossier servi par le
 *      backend local (`/api/library/file`, HTTP Range) ;
 *   2. miniature YouTube (`i.ytimg.com/vi/<id>/mqdefault.jpg`) quand le nom de
 *      fichier porte l'ID entre crochets, cas de yt-dlp `Titre [0ygGlPLpraM].mp3`.
 * Repli : la note ♪ laissée par `queue-panel.js` quand rien n'est disponible.
 */
(function () {
  'use strict';

  var FIRST_CHUNK = 256 * 1024;    // la quasi-totalité des APIC tiennent ici
  var MAX_TAG = 4 * 1024 * 1024;   // borne dure : au-delà on renonce (♪)
  var MAX_PARALLEL = 6;            // lectures simultanées (fenêtre de 120 lignes)
  var MAX_CACHED = 300;            // object URLs conservés (LRU)

  var cache = new Map();    // path → url | null (négatif mis en cache)
  var pending = new Map();  // path → Promise
  var waiting = [];
  var running = 0;

  // ID YouTube collé au nom de fichier par yt-dlp : `Titre [0ygGlPLpraM].mp3`.
  // Second recours quand le fichier n'a pas de pochette : la miniature YouTube,
  // construite sur le même format que le bandeau des decks.
  var YOUTUBE_ID = /\[([A-Za-z0-9_-]{11})\]/;

  function youtubeThumb(path) {
    var match = YOUTUBE_ID.exec(String(path || ''));
    if (!match) return null;
    return 'https://i.ytimg.com/vi/' + encodeURIComponent(match[1]) + '/mqdefault.jpg';
  }

  function pictureUrl(buffer) {
    if (!window.ID3 || typeof window.ID3.pictureUrl !== 'function') return null;
    return window.ID3.pictureUrl(buffer);
  }

  function tagLength(buffer) {
    if (!window.ID3 || typeof window.ID3.tagLength !== 'function') return 0;
    return window.ID3.tagLength(buffer);
  }

  // 1. Dossier associé : lecture disque bornée au tag, sans requête réseau.
  //    Android : `resolve` renvoie l'URL de streaming du serveur embarqué
  //    (`/api/mobile-folder/file`), pas un File — la pochette se lit alors par
  //    HTTP Range sur cette URL, comme pour la bibliothèque du backend.
  function readFolder(path) {
    if (!window.FolderLibrary || typeof window.FolderLibrary.resolve !== 'function') return Promise.resolve(null);
    return Promise.resolve(window.FolderLibrary.resolve(path))
      .then(function (file) {
        if (!file) return null;
        // Un chemin résolu en chaîne est une URL de streaming (Android) : le
        // test du type passe AVANT `slice`, que les chaînes possèdent aussi.
        if (typeof file === 'string') return readTag(file);
        var part = typeof file.slice === 'function' ? file.slice(0, MAX_TAG) : file;
        return part && typeof part.arrayBuffer === 'function' ? part.arrayBuffer() : null;
      })
      .catch(function () { return null; });
  }

  function readRange(url, end) {
    return window.LocalAPI.fetch(url, {
      cache: 'no-store',
      headers: { Range: 'bytes=0-' + end },
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.arrayBuffer();
    });
  }

  // Un bloc suffit presque toujours ; si le tag annoncé dépasse ce bloc, une
  // seconde requête lit le tag entier.
  function readTag(url) {
    return readRange(url, FIRST_CHUNK - 1).then(function (buffer) {
      var length = tagLength(buffer);
      if (!length || length <= buffer.byteLength || length > MAX_TAG) return buffer;
      return readRange(url, length - 1).catch(function () { return buffer; });
    });
  }

  // 2. Dossier servi par le backend desktop.
  function readServer(path) {
    if (!window.LocalAPI || !window.MusicLibrary) return Promise.resolve(null);
    return window.LocalAPI.getToken().then(function (token) {
      return readTag(window.MusicLibrary.url(path, token));
    });
  }

  function coverFor(path) {
    return readFolder(path).then(function (buffer) {
      // Fichier lu : son verdict est définitif, pas de seconde lecture réseau.
      if (buffer) return pictureUrl(buffer);
      return readServer(path).then(pictureUrl);
    }).catch(function () { return null; })
      // Second recours : miniature YouTube déduite du nom de fichier.
      .then(function (url) { return url || youtubeThumb(path); });
  }

  function revoke(url) {
    if (!url || url.indexOf('blob:') !== 0) return; // une URL http (miniature) n'est pas révocable
    try { URL.revokeObjectURL(url); } catch (_) { /* déjà libéré */ }
  }

  function remember(path, url) {
    if (cache.size >= MAX_CACHED) {
      var oldest = cache.keys().next();
      if (!oldest.done) {
        revoke(cache.get(oldest.value));
        cache.delete(oldest.value);
      }
    }
    cache.set(path, url || null);
    return url || null;
  }

  function pump() {
    while (running < MAX_PARALLEL && waiting.length) {
      var job = waiting.shift();
      running += 1;
      coverFor(job.path).then(function (url) {
        pending.delete(job.path);
        job.resolve(remember(job.path, url));
        running -= 1;
        pump();
      }).catch(function () {
        pending.delete(job.path);
        job.resolve(remember(job.path, null));
        running -= 1;
        pump();
      });
    }
  }

  // Object URL de la pochette, ou `null`. Dédupliqué par chemin, borné en
  // parallélisme, résultat mis en cache (y compris l'absence de pochette).
  function get(path) {
    var key = String(path || '');
    if (!key) return Promise.resolve(null);
    if (cache.has(key)) return Promise.resolve(cache.get(key));
    if (pending.has(key)) return pending.get(key);
    var promise = new Promise(function (resolve) {
      waiting.push({ path: key, resolve: resolve });
      pump();
    });
    pending.set(key, promise);
    return promise;
  }

  // Oublie le chemin : le fichier a été réécrit (tags, pochette, nom), la
  // vignette en cache ne correspond plus. Un rendu ultérieur la relira.
  function forget(path) {
    var key = String(path || '');
    if (!key || !cache.has(key)) return false;
    revoke(cache.get(key));
    cache.delete(key);
    pending.delete(key);
    return true;
  }

  // Libère les object URLs (tests, changement de dossier).
  function clear() {
    cache.forEach(function (url) { revoke(url); });
    cache.clear();
    pending.clear();
    waiting = [];
  }

  // Oublie seulement les verdicts négatifs (aucune pochette lisible) : le
  // dossier vient d'être réassocié, la pochette peut maintenant être lue. Les
  // URLs déjà obtenues restent en cache.
  function retryMisses() {
    var dropped = 0;
    cache.forEach(function (url, key) {
      if (!url) { cache.delete(key); dropped += 1; }
    });
    return dropped;
  }

  window.PlaylistCovers = { get: get, forget: forget, retryMisses: retryMisses, clear: clear, youtubeThumb: youtubeThumb };
})();
