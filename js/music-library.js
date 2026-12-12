/* English summary: Connect the UI to the server-backed music library and create authorized stream URLs. */
/* music-library.js — Dossier musique servi par le backend local
 *
 * Le navigateur ne lit pas un chemin disque sans permission ; le serveur local
 * oui. Ce module sait si un dossier est exposé (`GET /api/library`) et fabrique
 * l'URL de flux d'un fichier (`/api/library/file?path=…`), jeton compris —
 * un élément `<audio>` ne peut pas porter d'en-tête personnalisé.
 *
 * Aucun réglage côté client : la racine est `MUSIC_ROOT` ou, à défaut,
 * `/Volumes/MUSIC_DIV2` / tout volume monté contenant un `playlist.json`.
 */
(function () {
  'use strict';

  var state = { configured: false, name: '', loaded: false };

  function refresh() {
    if (!window.LocalAPI || !window.LocalAPI.available()) {
      state.loaded = true;
      return Promise.resolve(false);
    }
    return window.LocalAPI.fetch('/api/library')
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        state.configured = !!(data && data.configured);
        state.name = (data && data.name) || '';
        state.loaded = true;
        return state.configured;
      })
      .catch(function () {
        state.configured = false;
        state.loaded = true;
        return false;
      });
  }

  function available() { return state.configured; }
  function folderName() { return state.name; }

  function urlFor(rel, token) {
    var base = '/api/library/file?path=' + encodeURIComponent(String(rel || ''));
    return token ? base + '&t=' + encodeURIComponent(token) : base;
  }

  // URL directement jouable (jeton en query, sinon refus 403 de la route).
  function playableUrl(rel) {
    return window.LocalAPI.getToken().then(function (token) { return urlFor(rel, token); });
  }

  window.MusicLibrary = {
    refresh: refresh,
    available: available,
    folderName: folderName,
    url: urlFor,
    playableUrl: playableUrl,
    state: state,
  };
})();
