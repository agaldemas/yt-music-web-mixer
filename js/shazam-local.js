/* English summary: Build the Shazam signature in the page and resolve it through the loopback proxy. */
/*
 * shazam-local.js — identification sans serveur d'extraction (application Android).
 *
 * Le serveur integrate desktop produit la signature dans Node (`server/music-
 * recognition.js`, paquet `shazamio-core`). L'application Android n'a pas ce
 * serveur : la même bibliothèque est embarquée en WebAssembly (`web/vendor/
 * shazamio-core`) et la signature est calculée ici, dans la WebView. Seul le
 * POST de recherche sort de l'appareil (`POST /api/shazam-lookup`), parce que
 * Shazam ne renvoie pas d'en-têtes CORS.
 *
 * Fenêtre de signature : 12 s, jamais moins — en dessous, Shazam répond 200 avec
 * zéro correspondance, sans erreur (mesuré sur 8 s et 10 s).
 */
(function () {
  'use strict';

  // Chemin absolu depuis l'origine : dans un script classique, un `import()`
  // relatif se résout contre l'URL du script (`/js/…`), et un spécificateur nu
  // (« vendor/… ») est refusé par le résolveur de modules.
  var MODULE_URL = '/vendor/shazamio-core/shazamio-core.js';
  var SIGNATURE_SECONDS = 12;
  var SIGNATURE_PREFIX = 'data:audio/vnd.shazam.sig;base64,';
  var KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
  var loader = null;

  // Le wasm ne se charge qu'à la première identification : la page desktop, elle,
  // passe par le serveur (et sa CSP n'autorise pas WebAssembly).
  function load() {
    if (loader) return loader;
    loader = import(MODULE_URL)
      .then(function (module) {
        return Promise.resolve(module.default()).then(function () { return module; });
      })
      .catch(function (error) {
        loader = null;
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: 'shazam-unavailable' });
      });
    return loader;
  }

  function signatureError() {
    return Object.assign(new Error('Aucune signature exploitable n’a été trouvée.'), { code: 'shazam-signature' });
  }

  // Signature prête à envoyer : { uri, samplems }. Les objets sont libérés par
  // le moteur, comme côté serveur (`signature.free()`).
  function signature(bytes) {
    if (!bytes || !bytes.length) return Promise.reject(signatureError());
    return load().then(function (module) {
      var signatures = null;
      try {
        signatures = module.recognizeBytes(bytes, 0, SIGNATURE_SECONDS);
        var first = signatures && signatures.length ? signatures[0] : null;
        var uri = String(first && first.uri || '');
        var samplems = Math.round(Number(first && first.samplems) || 0);
        if (uri.indexOf(SIGNATURE_PREFIX) !== 0 || samplems <= 0) throw signatureError();
        return { uri: uri, samplems: samplems };
      } finally {
        for (var i = 0; i < (signatures || []).length; i += 1) {
          var entry = signatures[i];
          if (entry && typeof entry.free === 'function') entry.free();
        }
      }
    });
  }

  function requestFailed(payload, fallback) {
    return Object.assign(new Error(String(payload && payload.error || fallback)), {
      code: String(payload && payload.code || fallback),
    });
  }

  // Recherche : le relais local seul peut joindre le fournisseur (pas de CORS).
  function lookup(uri, samplems) {
    if (!window.LocalAPI || typeof window.LocalAPI.fetch !== 'function') {
      return Promise.reject(Object.assign(new Error('Backend local indisponible.'), { code: 'backend-unavailable' }));
    }
    return window.LocalAPI.fetch('/api/shazam-lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signature: { uri: String(uri || ''), samplems: Math.round(Number(samplems) || 0) } }),
    }).then(function (response) {
      if (response.ok) return response.json();
      return response.json().catch(function () { return {}; }).then(function (payload) {
        throw requestFailed(payload, 'shazam-http');
      });
    });
  }

  // Même forme que `normalizeTrack` côté serveur : une seule correspondance
  // Shazam, la même fiche que celle remplie par `/api/identify`.
  function normalize(payload) {
    var matches = payload && Array.isArray(payload.matches) ? payload.matches : [];
    var track = payload && payload.track;
    if (!matches.length || !track) return [];
    var metadata = [];
    (Array.isArray(track.sections) ? track.sections : []).forEach(function (section) {
      (Array.isArray(section && section.metadata) ? section.metadata : []).forEach(function (entry) {
        if (entry && entry.title) metadata.push(entry);
      });
    });
    function field(name) {
      for (var i = 0; i < metadata.length; i += 1) {
        if (String(metadata[i].title).toLowerCase() === name.toLowerCase()) return String(metadata[i].text || '');
      }
      return '';
    }
    var key = String(track.key || matches[0] && matches[0].id || '');
    var title = String(track.title || '');
    var artist = String(track.subtitle || '');
    if (!KEY_RE.test(key) || !title || !artist) return [];
    return [{
      recordingId: 'shazam-' + key,
      title: title,
      artist: artist,
      album: field('Album'),
      date: field('Released'),
      genre: String(track.genres && track.genres.primary || ''),
      track: field('Track'),
      artworkUrl: String(track.images && (track.images.coverarthq || track.images.coverart) || ''),
      provider: 'Shazam',
    }];
  }

  function recognize(bytes) {
    return signature(bytes).then(function (result) {
      return lookup(result.uri, result.samplems);
    }).then(normalize);
  }

  // `true` seulement si le moteur embarqué peut tourner ici (WebAssembly dispo)
  // ET si le serveur local expose le relais (`capabilities.shazamLookup`) : la
  // décision complète est prise par `js/identify-song.js`.
  function available() {
    return typeof WebAssembly === 'object' && typeof window.fetch === 'function';
  }

  window.ShazamLocal = {
    available: available,
    signature: signature,
    lookup: lookup,
    normalize: normalize,
    recognize: recognize,
  };
})();
