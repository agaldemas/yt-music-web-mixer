/* local-save.js — Sauvegarde du MP3 en cache, sans agir sur le lecteur. */

(function () {
  'use strict';



  var checks = {};
  var saving = new Set();

  function saveButton(deck) {
    return document.getElementById('deck-save-local-' + deck.toLowerCase());
  }

  function currentVideoId(deck) {
    var s = window.state;
    if (!s || (s.sourceKind && s.sourceKind[deck] === 'local')) return '';
    return (s.videoIds && s.videoIds[deck]) || '';
  }

  function currentSource(deck) {
    return window.state?.sourceKind?.[deck] === 'soundcloud' ? 'sc' : 'yt';
  }

  function route(name, id, src) {
    return '/api/' + name + '/' + encodeURIComponent(id) + (src === 'sc' ? '?src=sc' : '');
  }

  function renderSaveButton(deck) {
    var btn = saveButton(deck);
    if (!btn) return;
    var check = checks[deck];
    var busy = saving.has(deck);
    btn.disabled = busy || !check || !check.ready;
    btn.title = busy ? 'Sauvegarde en cours…'
      : !check ? 'Aucune piste distante chargée'
      : check.ready ? 'Sauvegarder le MP3 en cache'
      : 'MP3 pas encore disponible dans le cache local';
  }

  function updateSaveButtonState(deck, info, retry) {
    var api = window.LocalAPI;
    var id = api && api.available() ? currentVideoId(deck) : '';
    var src = currentSource(deck);
    var check = checks[deck];
    if (!id || !check || check.id !== id || check.src !== src) {
      if (check && check.controller) check.controller.abort();
      check = checks[deck] = id ? { id: id, src: src, ready: false, controller: null } : null;
    }
    if (check && info && info.id === id) check.info = info;
    renderSaveButton(deck);
    if (!check || check.ready || check.controller || (check.checked && !retry)) return;
    check.checked = true;

    var controller = check.controller = new AbortController();
    var timeout = setTimeout(function () { controller.abort(); }, 5000);
    // HEAD vérifie le disque sans télécharger ni lancer une extraction.
    return api.fetch(route('download-ready', id, src), {
      method: 'HEAD', cache: 'no-store', signal: controller.signal,
    }).then(function (res) {
      check.ready = res.status === 200;
    }).catch(function () {
      check.ready = false;
    }).finally(function () {
      clearTimeout(timeout);
      check.controller = null;
      if (check === checks[deck] && id === currentVideoId(deck) && src === currentSource(deck)) renderSaveButton(deck);
    });
  }

  function downloadBlob(blob, filename) {
    var objectUrl = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = objectUrl; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(objectUrl); a.remove(); }, 1000);
  }

  function saveCurrent(deck) {
    var check = checks[deck];
    if (!check || !check.ready || currentVideoId(deck) !== check.id || currentSource(deck) !== check.src || saving.has(deck)) return;

    var info = check.info || {};
    var filename = window.buildMp3Filename(info.title, info.uploader, check.id);
    var url = route('download', check.id, check.src);
    saving.add(deck);
    renderSaveButton(deck);

    function fetchMp3() {
      return window.LocalAPI.fetch(url).then(function (resp) {
        if (!resp.ok) {
          if (resp.status === 404) check.ready = false;
          throw new Error('Erreur serveur : ' + resp.status);
        }
        return resp;
      });
    }

    // Laisse le gestionnaire de téléchargements du navigateur écrire le fichier.
    var download = fetchMp3().then(function (resp) { return resp.blob(); }).then(function (blob) {
      return downloadBlob(blob, filename);
    });
    return download.catch(function (err) {
      if (err.name !== 'AbortError' && err.name !== 'SecurityError') {
        console.warn('[local-save] Échec sauvegarde :', err.message || err);
      }
    }).finally(function () {
      saving.delete(deck);
      renderSaveButton(deck);
    });
  }

  // ===== Sauvegarde d'une boucle IN/OUT =====
  // Réutilise la disponibilité du cache calculée pour « Save local » et les
  // marqueurs posés par wireDeckCueLoop. Figé au clic pour qu'un changement de
  // piste pendant l'export ne mélange pas audio, nom et tags.
  var loopSaving = new Set();

  function renderLoopSaveButton(deck) {
    var root = document.querySelector('.deck-cue-loop[data-deck="' + deck + '"]');
    if (!root) return;
    var btn = root.querySelector('.cl-save-loop');
    if (!btn) return;
    var check = checks[deck];
    var st = window.state || {};
    var a = st.loopIn && st.loopIn[deck];
    var b = st.loopOut && st.loopOut[deck];
    var hasLoop = typeof a === 'number' && typeof b === 'number' && b > a;
    var busy = loopSaving.has(deck);
    btn.disabled = busy || !hasLoop || !check || !check.ready;
    btn.title = busy ? 'Export de la boucle en cours…'
      : !hasLoop ? 'Poser IN et OUT sur la voie ' + deck
      : !check || !check.ready ? 'MP3 pas encore disponible dans le cache local'
      : 'Enregistrer la boucle IN/OUT en MP3';
  }

  function saveLoop(deck) {
    var check = checks[deck];
    var st = window.state || {};
    var a = st.loopIn && st.loopIn[deck];
    var b = st.loopOut && st.loopOut[deck];
    if (loopSaving.has(deck) || !check || !check.ready) return;
    if (typeof a !== 'number' || typeof b !== 'number' || b <= a) return;

    // Figer l'identité de la piste au moment du clic.
    var id = check.id;
    var src = check.src;
    var info = check.info || {};

    var base = window.buildMp3Filename(info.title, info.uploader, id).replace(/\.mp3$/i, '');
    var filename = base + '-loop.mp3';
    // BPM du morceau source (pas celui modifié par le pitch), s'il est acquis.
    var bpm = window.BPMDetector && typeof window.BPMDetector.getBPM === 'function'
      ? Number(window.BPMDetector.getBPM(deck)) : NaN;

    var url = route('download', id, src);
    url += (url.indexOf('?') >= 0 ? '&' : '?') + 'in=' + a + '&out=' + b;
    if (Number.isFinite(bpm) && bpm > 0) url += '&bpm=' + bpm;

    loopSaving.add(deck);
    renderLoopSaveButton(deck);

    return window.LocalAPI.fetch(url).then(function (resp) {
      if (!resp.ok) throw new Error('Erreur serveur : ' + resp.status);
      return resp.blob();
    }).then(function (blob) {
      return window.LocalSave.downloadBlob(blob, filename);
    }).catch(function (err) {
      if (err.name !== 'AbortError' && err.name !== 'SecurityError') {
        console.warn('[local-save] Échec export boucle :', err.message || err);
      }
    }).finally(function () {
      loopSaving.delete(deck);
      renderLoopSaveButton(deck);
    });
  }

  // ===== Branchement des boutons =====
  function wireAll() {
    var decks = ['A', 'B'].filter(function (deck) { return saveButton(deck); });
    decks.forEach(function (deck) {
      saveButton(deck).addEventListener('click', function () { saveCurrent(deck); });
      updateSaveButtonState(deck);
    });
    // « Save loop » suit la même vérification de cache que « Save local ».
    ['A', 'B'].forEach(function (deck) {
      var root = document.querySelector('.deck-cue-loop[data-deck="' + deck + '"]');
      var btn = root && root.querySelector('.cl-save-loop');
      if (btn) btn.addEventListener('click', function () { saveLoop(deck); });
      renderLoopSaveButton(deck);
    });
    if (decks.length) setInterval(function () {
      decks.forEach(function (deck) {
        updateSaveButtonState(deck, null, true);
        renderLoopSaveButton(deck);
      });
    }, 5000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireAll);
  } else {
    wireAll();
  }

  // ===== API publique =====
  window.LocalSave = {
    saveCurrent: saveCurrent,
    saveLoop: saveLoop,
    updateSaveButtonState: updateSaveButtonState,
    downloadBlob: downloadBlob
  };
})();
