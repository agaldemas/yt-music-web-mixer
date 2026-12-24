/* English summary: Write a page-built file on the Android device (folder or Downloads). */
/* mobile-save.js — Sauvegarde d'un fichier construit par la page, sur l'appareil.
 *
 * Dans une WebView Android, `<a download>` ne télécharge rien : le gestionnaire
 * de téléchargements du navigateur n'existe pas et une URL `blob:` n'est pas
 * lisible par DownloadManager. Les octets sont donc renvoyés au serveur local,
 * qui les écrit là où l'utilisateur les retrouve :
 *   - le dossier SAF choisi pour les morceaux locaux, s'il y en a un ;
 *   - sinon la collection publique Téléchargements (`Download/`).
 *
 * Le même point d'entrée sert aux trois producteurs de fichiers : « Save local »
 * (MP3 en cache), l'export de boucle et la réécriture après identification.
 */
(function () {
  'use strict';

  // Plafond aligné sur le serveur embarqué (`MAX_SAVE_BYTES`, LocalServer.kt).
  var MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

  function mobile() {
    return !!(window.ReactNativeWebView
      && window.LocalAPI && typeof window.LocalAPI.fetch === 'function');
  }

  function failure(payload, status) {
    var error = new Error((payload && (payload.error || payload.code)) || ('Sauvegarde impossible (' + status + ')'));
    error.code = (payload && payload.code) || 'save-failed';
    error.status = status || 0;
    return error;
  }

  function isBlob(value) {
    return !!value && typeof value.size === 'number' && typeof value.slice === 'function';
  }

  function post(url, blob, mime) {
    var body = isBlob(blob) ? blob : new window.Blob([blob || new Uint8Array(0)], { type: mime || 'audio/mpeg' });
    if (body.size > MAX_UPLOAD_BYTES) {
      return Promise.reject(failure({ error: 'Fichier trop volumineux.', code: 'upload-too-large' }, 413));
    }
    return window.LocalAPI.fetch(url, { method: 'POST', body: body, cache: 'no-store' })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (payload) {
          if (!res.ok || !payload || payload.ok !== true) throw failure(payload, res.status);
          return payload;
        });
      });
  }

  /** Écrit [blob] sous [name] : dossier associé, sinon Téléchargements. */
  function save(blob, name) {
    var fileName = String(name || '').trim();
    if (!fileName) return Promise.reject(failure({ code: 'invalid-filename' }, 400));
    if (!mobile()) return Promise.reject(failure({ code: 'save-unavailable' }, 0));
    return post('/api/mobile-save?name=' + encodeURIComponent(fileName), blob);
  }

  /**
   * Réécrit un fichier du dossier sous un nouveau nom (identification).
   * `replacePath` est le chemin relatif de l'ancien fichier : il est supprimé
   * une fois le nouveau écrit, dans le même sous-dossier.
   */
  function rename(blob, name, replacePath) {
    var fileName = String(name || '').trim();
    if (!fileName) return Promise.reject(failure({ code: 'invalid-filename' }, 400));
    if (!mobile()) return Promise.reject(failure({ code: 'save-unavailable' }, 0));
    var url = '/api/mobile-folder/write?name=' + encodeURIComponent(fileName);
    if (replacePath) url += '&replace=' + encodeURIComponent(String(replacePath));
    return post(url, blob);
  }

  /**
   * Octets d'une pochette distante (URL Shazam ou lien saisi). La page ne peut
   * pas la lire directement : `mzstatic.com` n'envoie pas d'en-tête CORS.
   */
  function artwork(url) {
    var value = String(url || '').trim();
    if (!/^https:\/\//i.test(value)) return Promise.reject(failure({ code: 'invalid-artwork' }, 400));
    if (!mobile()) return Promise.reject(failure({ code: 'save-unavailable' }, 0));
    return window.LocalAPI.fetch('/api/mobile-artwork?url=' + encodeURIComponent(value), { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw failure({ code: 'invalid-artwork' }, res.status);
        var type = String(res.headers && res.headers.get ? res.headers.get('content-type') || '' : '')
          .split(';')[0].trim().toLowerCase();
        return res.arrayBuffer().then(function (buffer) {
          return { mimeType: type || 'image/jpeg', data: new Uint8Array(buffer) };
        });
      });
  }

  /** Emplacement lisible d'un résultat du serveur (`path`, `location`, sinon `name`). */
  function label(result) {
    if (!result) return '';
    if (result.path) return String(result.path);
    if (result.location) return String(result.location);
    return String(result.name || '');
  }

  window.MobileSave = {
    available: mobile,
    save: save,
    rename: rename,
    artwork: artwork,
    label: label,
    MAX_UPLOAD_BYTES: MAX_UPLOAD_BYTES,
  };
})();
