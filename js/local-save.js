/* English summary: Prepare, cache, and download remote tracks as local MP3 files. */
/* local-save.js — Sauvegarde du MP3 en cache, sans agir sur le lecteur. */

(function () {
  'use strict';



  var checks = {};
  var saving = new Set();
  // Confirmation affichée dans le bouton après une sauvegarde réussie (ou un
  // échec) : sur Android l'écriture passe par le serveur local, il n'y a plus
  // de gestionnaire de téléchargements pour la signaler.
  var flashes = {};
  var SAVE_FLASH_MS = 6000;

  // Mise en cache automatique : déclenchée dès qu'un morceau distant est
  // chargé (tous modes), pour que « Save local » devienne actif sans avoir à
  // passer par le mode DJ. La progression s'affiche dans le bouton.
  var PREPARE_POLL_MS = 400;
  var PREPARE_EMPTY_POLLS = 10;     // 10 réponses vides d'affilée (~4 s) = abandon
  var PREPARE_RETRY_MS = 60000;     // cooldown avant de retenter un échec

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
    var downloading = !!(check && check.prepared && !check.ready);
    if (downloading) {
      // Deux phases distinctes dans le même bouton : le pourcentage pendant le
      // téléchargement, puis « MP3… » pendant l'encodage ffmpeg (pas de
      // pourcentage fiable disponible à ce stade).
      var converting = check.stage === 'convert';
      var pct = converting ? 'MP3…'
        : (typeof check.percent === 'number' && check.percent > 0 ? Math.round(check.percent) + ' %' : '…');
      btn.innerHTML = '<span class="save-dl-arrow" aria-hidden="true">⬇</span> ' + pct;
      btn.classList.add('is-downloading');
      btn.classList.toggle('is-converting', converting);
      btn.setAttribute('aria-busy', 'true');
      btn.disabled = true;
      if (window.I18n) window.I18n.bindAttribute(btn, 'title', converting ? 'tooltips.localSave.encoding' : 'tooltips.localSave.caching',
        converting ? undefined : { percent: pct });
      return;
    }
    btn.classList.remove('is-downloading');
    btn.classList.remove('is-converting');
    btn.removeAttribute('aria-busy');
    var flash = flashes[deck];
    var flashing = !!(flash && Date.now() < flash.until);
    if (flashing) {
      btn.textContent = flash.text;
      btn.title = flash.title || '';
    } else if (btn.innerHTML !== '💾 Save local') {
      btn.textContent = '💾 Save local';
    }
    btn.disabled = busy || !check || !check.ready;
    // La confirmation remplace l'infobulle d'état, jamais l'inverse : le bouton
    // reste dans l'état de disponibilité calculé ci-dessus.
    if (flashing) return;
    var titleKey = busy ? 'tooltips.localSave.saving'
      : !check ? 'tooltips.localSave.noRemoteTrack'
      : check.ready ? 'tooltips.localSave.saveCached'
      : 'tooltips.localSave.notReady';
    if (window.I18n) window.I18n.bindAttribute(btn, 'title', titleKey);
  }

  // Interroge /api/progress jusqu'à ce que le MP3 soit prêt (ou abandonne).
  function pollPrepare(deck, check) {
    if (check.pollTimer) return;
    check.polls = 0;
    function stop() {
      if (check.pollTimer) { clearTimeout(check.pollTimer); check.pollTimer = null; }
    }
    function giveUp() {
      stop();
      check.prepared = false;
      check.percent = null;
      check.label = '';
      check.nextTry = Date.now() + PREPARE_RETRY_MS;
      renderSaveButton(deck);
      renderLoopSaveButton(deck);
    }
    function tick() {
      check.pollTimer = null;
      if (check !== checks[deck] || check.ready
        || currentVideoId(deck) !== check.id || currentSource(deck) !== check.src) return;
      window.LocalAPI.fetch(route('progress', check.id, check.src), { cache: 'no-store' })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (data) {
          if (check !== checks[deck]) return;
          if (data && data.ready) {
            stop();
            check.ready = true;
            check.prepared = false;
            check.percent = 100;
            renderSaveButton(deck);
            renderLoopSaveButton(deck);
            return;
          }
          if (data && data.progress) {
            check.polls = 0;
            if (typeof data.progress.percent === 'number') check.percent = data.progress.percent;
            check.stage = data.progress.stage || check.stage;
            check.label = data.progress.label || '';
            renderSaveButton(deck);
          } else {
            check.polls += 1;
          }
          if (check.polls >= PREPARE_EMPTY_POLLS) { giveUp(); return; }
          check.pollTimer = setTimeout(tick, PREPARE_POLL_MS);
        })
        .catch(function () {
          if (check !== checks[deck]) return;
          check.polls += 1;
          if (check.polls >= PREPARE_EMPTY_POLLS) { giveUp(); return; }
          check.pollTimer = setTimeout(tick, PREPARE_POLL_MS * 2);
        });
    }
    check.pollTimer = setTimeout(tick, PREPARE_POLL_MS);
  }

  // Demande au serveur de mettre le MP3 en cache (idempotent, dédupliqué
  // côté serveur par la Map `extracting`).
  function startPrepare(deck, check) {
    if (!check || check.prepared || check.ready) return;
    if (check.nextTry && Date.now() < check.nextTry) return;
    check.prepared = true;
    check.percent = null;
    check.label = 'Préparation…';
    renderSaveButton(deck);
    window.LocalAPI.fetch(route('prepare', check.id, check.src), { method: 'POST', cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (check !== checks[deck]) return;
        if (data && data.ready) {
          check.ready = true;
          check.prepared = false;
          renderSaveButton(deck);
          renderLoopSaveButton(deck);
          return;
        }
        pollPrepare(deck, check);
      })
      .catch(function () {
        if (check !== checks[deck]) return;
        check.prepared = false;
        check.nextTry = Date.now() + PREPARE_RETRY_MS;
        renderSaveButton(deck);
      });
  }

  function updateSaveButtonState(deck, info, retry) {
    var api = window.LocalAPI;
    var id = api && api.available() ? currentVideoId(deck) : '';
    var src = currentSource(deck);
    var check = checks[deck];
    if (!id || !check || check.id !== id || check.src !== src) {
      if (check && check.controller) check.controller.abort();
      if (check && check.pollTimer) { clearTimeout(check.pollTimer); check.pollTimer = null; }
      check = checks[deck] = id ? { id: id, src: src, ready: false, controller: null } : null;
      // Nouveau morceau : la confirmation de la sauvegarde précédente n'a plus
      // lieu d'être affichée sur ce bouton.
      delete flashes[deck];
    }
    if (check && info && info.id === id) {
      check.info = info;
      // Un morceau distant réellement chargé doit finir en cache, quel que
      // soit le mode de lecture (DJ, IFrame YouTube, widget SoundCloud).
      check.wantCache = true;
    }
    renderSaveButton(deck);
    if (check && !check.ready && check.wantCache) startPrepare(deck, check);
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

  function mobileShell() {
    var save = window.MobileSave;
    return !!(save && typeof save.available === 'function' && save.available());
  }

  // Écrit le fichier et rend l'emplacement atteint.
  //
  // Navigateur : le gestionnaire de téléchargements écrit le fichier (lien
  // `download` sur une URL `blob:`). Android : aucune WebView ne sait faire
  // cela (pas de DownloadListener, `blob:` illisible par DownloadManager) —
  // les octets repartent vers le serveur local, qui les écrit dans le dossier
  // SAF associé ou, à défaut, dans Téléchargements.
  function downloadBlob(blob, filename) {
    var save = window.MobileSave;
    if (mobileShell()) {
      return save.save(blob, filename).then(function (result) {
        return { target: result.target || 'device', location: save.label(result), name: filename };
      });
    }
    var objectUrl = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = objectUrl; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(objectUrl); a.remove(); }, 1000);
    return Promise.resolve({ target: 'browser', location: filename, name: filename });
  }

  function t(key, values) {
    return window.I18n && typeof window.I18n.t === 'function' ? window.I18n.t(key, values) : key;
  }

  function flashSave(deck, text, title) {
    flashes[deck] = { text: text, title: title || '', until: Date.now() + SAVE_FLASH_MS };
    renderSaveButton(deck);
    window.setTimeout(function () {
      if (flashes[deck] && Date.now() >= flashes[deck].until) {
        delete flashes[deck];
        renderSaveButton(deck);
      }
    }, SAVE_FLASH_MS + 50);
  }

  function flashSaved(deck, result) {
    var location = result && result.location || '';
    flashSave(deck, '💾 Enregistré', location ? t('tooltips.localSave.savedTo', { location: location }) : '');
  }

  function flashFailed(deck, err) {
    var reason = (err && (err.message || err.code)) || 'erreur inconnue';
    flashSave(deck, '⚠️ Échec', t('tooltips.localSave.saveFailed', { reason: reason }));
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

    var download = fetchMp3().then(function (resp) { return resp.blob(); }).then(function (blob) {
      return downloadBlob(blob, filename);
    });
    return download.then(function (result) {
      flashSaved(deck, result);
    }).catch(function (err) {
      if (err.name !== 'AbortError' && err.name !== 'SecurityError') {
        console.warn('[local-save] Échec sauvegarde :', err.message || err);
        flashFailed(deck, err);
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
    var titleKey = busy ? 'tooltips.localSave.exportingLoop'
      : !hasLoop ? 'tooltips.localSave.needLoopCues'
      : !check || !check.ready ? 'tooltips.localSave.notReady'
      : 'tooltips.localSave.saveLoop';
    if (window.I18n) window.I18n.bindAttribute(btn, 'title', titleKey,
      titleKey === 'tooltips.localSave.needLoopCues' ? { deck: deck } : undefined);
  }

  // Stamp de provenance d'un extrait : miroir de `buildLoopStamp`
  // (server/media.js), pour qu'un fichier exporté sur le téléphone soit
  // reconnu comme une boucle par le desktop et inversement.
  var LOOP_STAMP_LIMIT = 512;

  function utf8Length(text) {
    if (typeof window.TextEncoder === 'function') return new window.TextEncoder().encode(text).length;
    return window.unescape(encodeURIComponent(text)).length;
  }

  function buildLoopStamp(info) {
    var prefix = 'YTWM:';
    var bpm = Number(info.bpm);
    var base = {
      id: info.id,
      in: Number(info.in) || 0,
      out: Number(info.out) || 0,
      duration: Number(info.duration) || 0,
      bpm: Number.isFinite(bpm) ? bpm : null,
    };
    function length(value) { return utf8Length(prefix + JSON.stringify(value)); }
    if (length(base) > LOOP_STAMP_LIMIT) return null;
    var out = Object.assign({}, base);
    if (info.title) {
      out.title = String(info.title);
      if (length(out) > LOOP_STAMP_LIMIT) out.title = String(info.title).slice(0, 120);
      if (length(out) > LOOP_STAMP_LIMIT) delete out.title;
    }
    if (info.uploader) {
      out.uploader = String(info.uploader);
      if (length(out) > LOOP_STAMP_LIMIT) out.uploader = String(info.uploader).slice(0, 80);
      if (length(out) > LOOP_STAMP_LIMIT) delete out.uploader;
    }
    return length(out) <= LOOP_STAMP_LIMIT ? prefix + JSON.stringify(out) : null;
  }

  // Le serveur embarqué découpe l'extrait mais n'écrit pas d'ID3 (pas de
  // `media.js` côté Android) : le stamp est posé ici, avant l'écriture.
  // Un stamp raté ne fait jamais perdre l'export.
  function stampLoopBlob(blob, info) {
    var writer = window.Id3Write;
    if (!mobileShell() || !writer || typeof writer.comment !== 'function') return Promise.resolve(blob);
    var stamp = buildLoopStamp(info);
    if (!stamp || typeof blob.arrayBuffer !== 'function') return Promise.resolve(blob);
    return blob.arrayBuffer().then(function (buffer) {
      var tagged = writer.comment(new Uint8Array(buffer), stamp);
      return new window.Blob([tagged], { type: blob.type || 'audio/mpeg' });
    }).catch(function () { return blob; });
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
      return stampLoopBlob(blob, {
        id: id, in: a, out: b, duration: b - a, bpm: bpm,
        title: info.title, uploader: info.uploader,
      });
    }).then(function (blob) {
      return window.LocalSave.downloadBlob(blob, filename);
    }).then(function (result) {
      flashSaved(deck, result);
    }).catch(function (err) {
      if (err.name !== 'AbortError' && err.name !== 'SecurityError') {
        console.warn('[local-save] Échec export boucle :', err.message || err);
        flashFailed(deck, err);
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
