/* English summary: Identify a locally loaded MP3 and let the user fill missing ID3 tags. */
(function () {
  'use strict';

  // Un fichier choisi sur le disque est envoyé au back-end : seul son début
  // part (Shazam n'exploite que les premières secondes), pour qu'un gros WAV
  // d'une heure reste identifiable.
  var MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
  var FIELD_IDS = {
    title: 'identify-tag-title', artist: 'identify-tag-artist', album: 'identify-tag-album',
    date: 'identify-tag-date', genre: 'identify-tag-genre', track: 'identify-tag-track'
  };
  // Formats dont la fiche technique est lisible localement (l'identification
  // réseau et l'écriture des tags, elles, restent réservées aux MP3).
  var panel = null;
  var statusNode = null;
  var candidatesNode = null;
  // Écouteurs déjà posés (voir `init`).
  var wired = false;
  var fieldsNode = null;
  var noteNode = null;
  var processNode = null;
  var artworkNode = null;
  var filenameInput = null;
  var folderInput = null;
  var saveButton = null;
  var current = null;
  var requestGeneration = 0;
  var infoGeneration = 0;
  var manualFilename = false;

  function t(key, values) {
    return window.I18n && typeof window.I18n.t === 'function' ? window.I18n.t('identify.' + key, values) : key;
  }

  function setStatus(key, values) {
    if (statusNode) statusNode.textContent = t(key, values);
  }

  function clearProcess() {
    if (processNode) processNode.textContent = '';
  }

  function addProcess(key, values) {
    if (!processNode) return;
    var item = document.createElement('li');
    var message = t(key);
    if (values) Object.keys(values).forEach(function (name) {
      message = message.replace(new RegExp('\\{\\{' + name + '\\}\\}', 'g'), String(values[name]));
    });
    item.textContent = message;
    processNode.appendChild(item);
    processNode.scrollTop = processNode.scrollHeight;
  }

  function isMp3(name) { return /\.mp3$/i.test(String(name || '')); }
  // Format audio local accepté par le popup : liste tenue par `js/audio-info.js`.
  function isAudio(name) {
    if (window.AudioInfo && typeof window.AudioInfo.isAudioFile === 'function') return window.AudioInfo.isAudioFile(name);
    return isMp3(name);
  }

  function sourceForDeck(deck) {
    var state = window.state;
    var player = state && state.players && state.players[deck];
    if (!state || !player || !state.sourceKind) return null;
    var kind = state.sourceKind[deck];
    if (kind === 'local') {
      var local = state.localFiles && state.localFiles[deck];
      if (local && typeof local.arrayBuffer === 'function' && isAudio(local.name)) {
        return { kind: 'file', file: local, path: String(state.localQueuePaths && state.localQueuePaths[deck] || '') };
      }
      var localPath = String(player.lastLocalPath || state.localQueuePaths && state.localQueuePaths[deck] || '');
      if (isAudio(localPath)) return { kind: 'path', path: localPath, name: localPath.split('/').pop() };
      return null;
    }
    if ((kind === 'youtube' || kind === 'soundcloud') && state.videoIds && state.videoIds[deck]) {
      return {
        kind: 'cached', id: String(state.videoIds[deck]), src: kind === 'soundcloud' ? 'sc' : 'yt',
        name: String(state.videoIds[deck]) + '.mp3', deck: deck,
      };
    }
    return null;
  }

  function syncDeck(deck) {
    var button = document.getElementById('deck-identify-song-' + String(deck || '').toLowerCase());
    if (!button) return;
    button.hidden = !sourceForDeck(deck);
  }

  function setBusy(busy) {
    if (saveButton) saveButton.disabled = !!busy || !current || !current.saveAllowed || !current.mp3 || !current.readyToSave || !filenameInput || !String(filenameInput.value || '').trim();
    // Plus de sélecteur : les correspondances sont du texte (ou des lignes
    // cliquables quand AcoustID en propose plusieurs).
  }

  function openDialog() {
    if (!panel) return false;
    panel.hidden = false;
    return true;
  }

  function closeDialog() {
    if (panel) panel.hidden = true;
    current = null;
    requestGeneration += 1;
    if (fieldsNode) fieldsNode.hidden = true;
    renderFolder();
    if (saveButton) saveButton.disabled = true;
  }

  function apiError(response) {
    return response.json().catch(function () { return {}; }).then(function (body) {
      var error = new Error(body && body.error || 'Request failed');
      error.code = body && body.code || 'identify-failed';
      throw error;
    });
  }

  function errorKey(error) {
    var code = error && error.code;
    if (code === 'acoustid-app-key-invalid') return 'acoustidKeyInvalid';
    if (code === 'acoustid-user-key-required') return 'acoustidUserKeyRequired';
    if (code === 'fpcalc-missing') return 'missingFpcalc';
    if (code === 'acoustid-rate-limited') return 'acoustidRateLimited';
    if (code === 'musicbrainz-rate-limited') return 'metadataUnavailable';
    if (code === 'filename-conflict') return 'filenameConflict';
    if (code === 'audio-not-cached') return 'audioNotCached';
    if (code === 'invalid-filename' || code === 'filename-metadata-missing') return 'invalidFilename';
    if (code === 'invalid-artwork') return 'invalidArtwork';
    if (code === 'upload-too-large') return 'fileTooLarge';
    if (code === 'save-failed' || code === 'library-file-missing' || code === 'invalid-tags'
      || code === 'id3-invalid' || code === 'id3-unsupported' || code === 'id3-too-large') return 'saveFailed';
    if (code === 'upload-too-large' || code === 'unsupported-audio' || code === 'shazam-signature') return 'requestFailed';
    return 'requestFailed';
  }

  function identifyRequest(source, body, startSec) {
    if (!window.LocalAPI || typeof window.LocalAPI.fetch !== 'function' || !window.LocalAPI.available()) {
      return Promise.reject(Object.assign(new Error(t('backendUnavailable')), { code: 'backend-unavailable' }));
    }
    var headers = { 'Content-Type': source.kind === 'path' ? 'application/json' : (source.file && source.file.type || 'application/octet-stream') };
    try {
      var appKeyName = window.YT_CONFIG && window.YT_CONFIG.STORAGE_KEYS && window.YT_CONFIG.STORAGE_KEYS.ACOUSTID_APP_KEY;
      var userKeyName = window.YT_CONFIG && window.YT_CONFIG.STORAGE_KEYS && window.YT_CONFIG.STORAGE_KEYS.ACOUSTID_USER_KEY;
      var appKey = appKeyName && window.localStorage.getItem(appKeyName);
      var userKey = userKeyName && window.localStorage.getItem(userKeyName);
      if (appKey) headers['Acoustid-App-Key'] = String(appKey).trim();
      if (userKey) headers['Acoustid-User-Key'] = String(userKey).trim();
    } catch (_) {}
    if (source.kind === 'path') {
      return window.LocalAPI.fetch('/api/identify', {
        method: 'POST', headers: headers,
        body: JSON.stringify({ path: source.path, startSec: Math.max(0, Number(startSec) || 0) })
      });
    }
    if (source.kind === 'cached') {
      return window.LocalAPI.fetch('/api/identify', {
        method: 'POST', headers: headers,
        body: JSON.stringify({ id: source.id, src: source.src, startSec: Math.max(0, Number(startSec) || 0) })
      });
    }
    var payload = body || source.file;
    if (payload && Number(payload.size) > MAX_UPLOAD_BYTES && typeof payload.slice === 'function') {
      payload = payload.slice(0, MAX_UPLOAD_BYTES);
    }
    return window.LocalAPI.fetch('/api/identify', {
      method: 'POST',
      headers: headers,
      body: payload
    });
  }

  // Identification sur l'appareil (application Android) : le serveur embarqué ne
  // connaît pas `/api/identify`, il annonce seulement le relais Shazam
  // (`capabilities.shazamLookup`). La page calcule alors la signature elle-même.
  function useLocalRecognition() {
    var local = window.ShazamLocal;
    if (!local || typeof local.signature !== 'function' || typeof local.available !== 'function' || !local.available()) {
      return Promise.resolve(false);
    }
    if (!window.LocalAPI || typeof window.LocalAPI.getHealth !== 'function') return Promise.resolve(false);
    return Promise.resolve(window.LocalAPI.getHealth()).then(function (health) {
      return !!(health && health.capabilities && health.capabilities.shazamLookup);
    }).catch(function () { return false; });
  }

  function readBytes(url, code) {
    return window.LocalAPI.fetch(url).then(function (response) {
      if (!response.ok) throw Object.assign(new Error('Lecture du fichier audio impossible.'), { code: code });
      return response.arrayBuffer();
    });
  }

  // Octets du fichier à identifier : le fichier choisi est déjà en mémoire, une
  // piste du cache ou du dossier Android est lue par le serveur local (mêmes URL
  // que la lecture audio, `FolderLibrary.resolve` renvoyant une URL sur Android).
  function sourceBytes(source) {
    if (source.kind === 'file' && source.file && typeof source.file.arrayBuffer === 'function') {
      return Promise.resolve(source.file.arrayBuffer());
    }
    if (source.kind === 'cached') {
      return readBytes('/api/audio/' + encodeURIComponent(source.id) + (source.src === 'sc' ? '?src=sc' : ''), 'audio-not-cached');
    }
    var folder = window.FolderLibrary;
    if (!folder || typeof folder.resolve !== 'function') {
      return Promise.reject(Object.assign(new Error('Source locale indisponible.'), { code: 'invalid-request' }));
    }
    return Promise.resolve(folder.resolve(source.path)).then(function (resolved) {
      if (!resolved) throw Object.assign(new Error('Fichier introuvable.'), { code: 'library-file-missing' });
      if (typeof resolved.arrayBuffer === 'function') return resolved.arrayBuffer();
      return readBytes(String(resolved), 'library-file-missing');
    });
  }

  // Fenêtre donnée au moteur : la tête du fichier, ou une tranche prise à
  // `startSec` quand le son ne commence pas au début (même découpe MP3 que celle
  // utilisée par le scratch et par le serveur).
  function localSampleBytes(buffer, source, startSec, duration) {
    var bytes = new Uint8Array(buffer);
    var head = bytes.length > MAX_UPLOAD_BYTES ? bytes.subarray(0, MAX_UPLOAD_BYTES) : bytes;
    var Mp3Slice = window.Mp3Slice;
    if (!(startSec >= 0.5) || !duration || !Mp3Slice || typeof Mp3Slice.sliceMp3Window !== 'function'
      || !isMp3(source.name || source.path)) return head;
    try {
      var slice = Mp3Slice.sliceMp3Window(buffer, duration, startSec, 12, { beforeSec: 0, afterSec: 12 });
      if (slice && slice.buffer && slice.buffer.byteLength) return new Uint8Array(slice.buffer);
    } catch (_) {}
    return head;
  }

  // Tags et pochette déjà présents dans le fichier : lus localement, comme le fait
  // `readId3TextTags` côté serveur, pour que l'aperçu ne remplace rien à l'aveugle.
  function readExistingTags(bytes) {
    var result = { tags: {}, artwork: false };
    if (!window.ID3 || typeof window.ID3.metadata !== 'function') return result;
    try {
      var meta = window.ID3.metadata(bytes);
      Object.keys(FIELD_IDS).forEach(function (key) {
        var value = String(meta && meta[key] || '').trim();
        if (value) result.tags[key] = value;
      });
      result.artwork = typeof window.ID3.picture === 'function' ? !!window.ID3.picture(bytes) : false;
    } catch (_) {}
    return result;
  }

  // Chemin Android : signature dans la page, POST relayé, fiche construite
  // localement (aucune requête `/api/identify`, aucun repli AcoustID).
  function identifyLocally(source, probe, generation) {
    var startSec = Math.max(0, Number(probe && probe.startSec) || 0);
    return sourceBytes(source).then(function (buffer) {
      if (!current || generation !== requestGeneration) return null;
      var bytes = localSampleBytes(buffer, source, startSec, Number(probe && probe.duration) || 0);
      var existing = readExistingTags(bytes);
      return window.ShazamLocal.signature(bytes).then(function (signature) {
        if (!current || generation !== requestGeneration) return null;
        // Le journal de fin de recherche est posé par `applyResult`, commun aux
        // deux chemins : le dupliquer ici affichait deux fois la même étape.
        return window.ShazamLocal.lookup(signature.uri, signature.samplems);
      }).then(function (payload) {
        if (!payload || !current || generation !== requestGeneration) return null;
        return applyResult({
          matches: window.ShazamLocal.normalize(payload),
          existingTags: existing.tags,
          hasArtwork: existing.artwork,
          acoustid: { checked: false, confirmed: false, added: 0 },
          acoustidFallbackAvailable: false,
          startSec: startSec,
        }, generation);
      });
    });
  }

  // « 0:47 » — position lisible dans le journal du processus.
  function clockAt(seconds) {
    var total = Math.max(0, Math.round(Number(seconds) || 0));
    var minutes = Math.floor(total / 60);
    var rest = total % 60;
    return minutes + ':' + (rest < 10 ? '0' : '') + rest;
  }

  // Où prendre la signature. Un morceau ne commence pas forcément par de la
  // musique : on part de la position demandée (le cue / la lecture en cours sur
  // un deck) et on saute le silence de tête déjà mesuré pour le mix
  // (`TrackSilence`, même analyse de niveau que §28.12). Sans mesure, la
  // position demandée est utilisée telle quelle : c'est déjà mieux que 0.
  function deckCuePosition(deck) {
    var state = window.state;
    var player = state && state.players && state.players[deck];
    var at = player && typeof player.getCurrentTime === 'function' ? Number(player.getCurrentTime()) : 0;
    if (!Number.isFinite(at) || at < 0.5) {
      var cue = state && state.cue ? Number(state.cue[deck]) : 0;
      if (Number.isFinite(cue) && cue > 0.5) at = cue;
    }
    return Number.isFinite(at) && at > 0 ? at : 0;
  }

  function probeStartSec(deck, cueAt) {
    var silence = window.TrackSilence;
    var state = window.state;
    var player = state && state.players && state.players[deck];
    var duration = player && typeof player.getDuration === 'function' ? Number(player.getDuration()) || 0 : 0;
    var fallback = { startSec: cueAt, measured: false, duration: duration };
    if (!deck || !current || !silence || typeof silence.measure !== 'function') return Promise.resolve(fallback);
    var key = String((current.source && (current.source.path || current.source.name)) || '');
    return Promise.resolve(silence.measure({
      key: key, deck: deck, cueAt: cueAt, endAt: duration, duration: duration,
    })).then(function (result) {
      var head = result ? Number(result.headSilence) || 0 : 0;
      var start = cueAt + Math.max(0, head);
      if (duration > 12) start = Math.min(start, duration - 12);
      return { startSec: Math.max(0, start), measured: head > 0.05, duration: duration };
    }).catch(function () { return fallback; });
  }

  // Corps envoyé au back-end. Un fichier choisi dans le navigateur n'a pas de
  // chemin côté serveur : la tranche MP3 est découpée ici (même module que le
  // scratch et la mesure de silence). Échec → on envoie la tête du fichier.
  function sampleBody(source, startSec) {
    if (source.kind !== 'file' || !source.file || startSec < 0.5) return Promise.resolve(source.file);
    var Mp3Slice = window.Mp3Slice;
    if (!Mp3Slice || typeof Mp3Slice.sliceMp3Window !== 'function' || !isMp3(source.name || source.path)) {
      return Promise.resolve(source.file);
    }
    if (typeof source.file.arrayBuffer !== 'function') return Promise.resolve(source.file);
    return source.file.arrayBuffer().then(function (buffer) {
      var duration = Number(source.duration) || 0;
      if (!duration) return source.file;
      var slice = Mp3Slice.sliceMp3Window(buffer, duration, startSec, 12, { beforeSec: 0, afterSec: 12 });
      if (!slice || !slice.buffer || !slice.buffer.byteLength) return source.file;
      return new Blob([slice.buffer], { type: source.file.type || 'audio/mpeg' });
    }).catch(function () { return source.file; });
  }

  function optionLabel(match) {
    var parts = [match.title || match.recordingId, match.artist || ''];
    if (Number.isFinite(Number(match.score))) parts.push(Math.round(Number(match.score) * 100) + '%');
    else if (match.provider) parts.push(String(match.provider));
    var label = parts.filter(Boolean).join(' — ');
    if (match.confirmedBy) label += ' · ' + t('confirmedBy').replace('{{provider}}', String(match.confirmedBy));
    return label;
  }

  function cleanFilenamePart(value) {
    return String(value || '').normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ').replace(/[. ]+$/g, '').trim().slice(0, 200);
  }

  function suggestedFilename() {
    var artist = cleanFilenamePart(document.getElementById(FIELD_IDS.artist).value);
    var title = cleanFilenamePart(document.getElementById(FIELD_IDS.title).value);
    return artist && title ? artist + '-' + title + '.mp3' : '';
  }

  function updateFilenameFromTags() {
    if (!filenameInput || manualFilename) return;
    filenameInput.value = suggestedFilename();
  }

  // Dossier d'origine du MP3 : c'est là que le fichier réécrit est déposé sous
  // le nouveau nom et que l'ancien est supprimé. Le chemin est déjà connu, on
  // l'affiche tel quel au lieu de le redemander.
  function sourceFolder() {
    var source = (current && current.source) || {};
    var path = String(source.path || '');
    var slash = path.lastIndexOf('/');
    var dir = slash > 0 ? path.slice(0, slash + 1) : '';
    if (dir && dir.indexOf('__picked__/') !== 0) return dir;
    // Fichier à la racine du dossier, ou choisi à la main : le chemin relatif ne
    // porte pas le dossier, seul le nom du dossier ouvert le donne.
    var FL = window.FolderLibrary;
    var ML = window.MusicLibrary;
    var names = path.indexOf('__picked__/') === 0
      ? [FL && FL.folderLabel, ML && ML.folderName]
      : [ML && ML.folderName, FL && FL.folderLabel];
    for (var i = 0; i < names.length; i += 1) {
      var value = typeof names[i] === 'function' ? String(names[i]() || '') : '';
      if (value) return value + '/';
    }
    return '';
  }

  // Ligne « dossier d'origine » : visible dès l'ouverture de la fenêtre, pour
  // que la destination du fichier renommé soit connue avant de sauvegarder.
  function renderFolder() {
    var row = folderInput && folderInput.parentElement;
    if (!row) return;
    var folder = current && current.saveAllowed && current.mp3 ? sourceFolder() : '';
    folderInput.value = folder;
    folderInput.title = folder;
    row.hidden = !folder;
  }

  function showFields(tags, artwork) {
    var existing = current.existingTags || {};
    Object.keys(FIELD_IDS).forEach(function (key) {
      var input = document.getElementById(FIELD_IDS[key]);
      if (!input) return;
      var currentValue = String(existing[key] || '');
      input.value = currentValue || String(tags[key] || '');
      input.readOnly = !current.saveAllowed || !current.mp3;
    });
    renderFolder();
    // Une pochette déjà présente dans le fichier est conservée : seule une
    // image choisie explicitement par l'utilisateur la remplace.
    current.artwork = artwork && (artwork.data || artwork.url) && !current.existingArtwork ? artwork : null;
    current.readyToSave = true;
    manualFilename = false;
    updateFilenameFromTags();
    // Sans MP3, les tags trouvés restent un aperçu en lecture seule : le
    // fichier ne peut pas recevoir d'ID3, donc pas de renommage non plus.
    var nameRow = filenameInput && filenameInput.parentElement;
    if (nameRow) nameRow.hidden = !current.saveAllowed || !current.mp3;
    if (artworkNode) {
      var player = window.state && window.state.players && window.state.players[current.deck];
      var existingCover = current.existingArtwork && player && player.lastLocalCover;
      if (existingCover) {
        artworkNode.src = existingCover;
        artworkNode.hidden = false;
      } else if (!current.existingArtwork && current.artwork) {
        artworkNode.src = current.artwork.data
          ? 'data:' + current.artwork.mimeType + ';base64,' + current.artwork.data
          : String(current.artwork.url);
        artworkNode.hidden = false;
      } else {
        artworkNode.removeAttribute('src');
        artworkNode.hidden = true;
      }
    }
    fieldsNode.hidden = false;
    saveButton.disabled = !current.mp3 || !filenameInput || !filenameInput.value;
  }

  function loadCandidate(recordingId) {
    if (!current) return Promise.resolve(false);
    var wanted = String(recordingId || current.recordingId || '');
    var match = current.matches.find(function (item) { return item.recordingId === wanted; });
    if (!match) return Promise.resolve(false);
    markCandidate(match.recordingId);
    var generation = ++requestGeneration;
    current.readyToSave = false;
    current.recordingId = match.recordingId;
    // Identification sur l'appareil : Shazam a déjà renvoyé la fiche complète
    // (album, année, genre, pochette). Aucune requête de métadonnées n'est
    // possible ni nécessaire, et les tags restent un aperçu (pas d'écriture).
    if (current.local) {
      showFields(match, match.artworkUrl ? { url: match.artworkUrl } : null);
      addProcess(current.existingArtwork ? 'artworkKept' : (match.artworkUrl ? 'artworkFound' : 'artworkMissing'));
      addProcess(saveHint());
      setStatus(saveHint());
      setBusy(false);
      return Promise.resolve(true);
    }
    setBusy(true);
    setStatus('loadingMetadata');
    addProcess('loadingMetadata');
    showFields(match, null);
    current.readyToSave = false;
    if (saveButton) saveButton.disabled = true;
    return window.LocalAPI.fetch('/api/identify/recording', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordingId: match.recordingId })
    }).then(function (response) {
      if (!response.ok) return apiError(response);
      return response.json();
    }).then(function (body) {
      if (!current || generation !== requestGeneration) return false;
      showFields(body.tags || match, body.artwork || null);
      if (current.existingArtwork) addProcess('artworkKept');
      else if (current.artwork) addProcess('artworkFound');
      else addProcess('artworkMissing');
      addProcess(current.mp3 ? 'review' : 'tagsMp3Only');
      setStatus(current.mp3 ? 'review' : 'tagsMp3Only');
      return true;
    }).catch(function (error) {
      if (!current || generation !== requestGeneration) return false;
      showFields(match, null);
      addProcess('artworkMissing');
      setStatus(errorKey(error));
      return true;
    }).finally(function () { setBusy(false); });
  }

  // Les correspondances s'affichent en texte sélectionnable (copiable), jamais
  // dans un menu déroulant : une seule correspondance Shazam est la règle, il
  // n'y a rien à choisir. Quand le repli AcoustID en propose plusieurs, chaque
  // ligne devient un bouton qui recharge la fiche de ce candidat.
  function fillCandidates(matches) {
    candidatesNode.textContent = '';
    current.matches = matches;
    if (!matches.length) return Promise.resolve(false);
    var multiple = matches.length > 1;
    matches.forEach(function (match) {
      var line = document.createElement(multiple ? 'button' : 'p');
      if (multiple) line.type = 'button';
      line.className = multiple ? 'identify-candidate-choice' : 'identify-candidate-value';
      line.dataset.recordingId = match.recordingId;
      line.textContent = optionLabel(match);
      if (multiple) line.setAttribute('aria-pressed', 'false');
      candidatesNode.appendChild(line);
    });
    candidatesNode.hidden = false;
    current.recordingId = matches[0].recordingId;
    if (multiple) markCandidate(current.recordingId);
    addProcess('matchesFound', { count: matches.length, provider: matches[0].provider || 'Shazam' });
    if (matches[0].provider === 'AcoustID') addProcess('acoustidFallbackUsed');
    return loadCandidate(current.recordingId);
  }

  // Marque la ligne retenue ; sans plusieurs candidats il n'y a rien à marquer.
  function markCandidate(recordingId) {
    if (!candidatesNode) return;
    var lines = candidatesNode.querySelectorAll('.identify-candidate-choice');
    for (var i = 0; i < lines.length; i += 1) {
      lines[i].setAttribute('aria-pressed', lines[i].dataset.recordingId === recordingId ? 'true' : 'false');
    }
  }

  // Message d'état après l'aperçu : sur l'appareil, les tags restent un aperçu
  // parce que l'écriture ID3 passe par le serveur desktop.
  function saveHint() {
    if (!current) return 'requestFailed';
    if (!current.saveAllowed) return 'saveDesktopOnly';
    return current.mp3 ? 'review' : 'tagsMp3Only';
  }

  // Traitement commun aux deux chemins (serveur desktop, moteur embarqué).
  function applyResult(result, generation) {
    if (!result || !current || generation !== requestGeneration) return null;
    current.existingTags = result.existingTags || {};
    current.existingArtwork = !!result.hasArtwork;
    current.acoustidFallbackAvailable = !!result.acoustidFallbackAvailable;
    addProcess('fingerprintDone');
    var acoustid = result.acoustid;
    if (acoustid && acoustid.checked) {
      addProcess(acoustid.confirmed ? 'acoustidConfirmed' : 'acoustidChecked');
      if (acoustid.added) addProcess('acoustidAdded', { count: acoustid.added });
    }
    if (!result.matches || !result.matches.length) {
      var noMatchKey = current.acoustidFallbackAvailable ? 'noMatch' : 'noMatchNeedsAcoustidKey';
      addProcess(noMatchKey);
      showFields({}, null);
      addProcess('manualEntry');
      setStatus(noMatchKey);
      return null;
    }
    setStatus('chooseCandidate');
    return fillCandidates(result.matches);
  }

  function applyFailure(error, generation) {
    if (!current || generation !== requestGeneration) return;
    current.existingTags = {};
    current.existingArtwork = false;
    showFields({}, null);
    addProcess('manualEntry');
    setStatus(error && error.code === 'backend-unavailable' ? 'backendUnavailable' : errorKey(error));
  }

  function identify(deck, sourceOverride, origin, trackItem) {
    var source = sourceOverride || sourceForDeck(deck);
    if (!source) return false;
    var saveAllowed = source.kind === 'file' || source.kind === 'path';
    current = {
      deck: deck || '', source: source, origin: origin || 'deck', item: trackItem || null,
      matches: [], existingTags: {}, existingArtwork: false, artwork: null, recordingId: '',
      readyToSave: false, saveAllowed: saveAllowed, mp3: isMp3(source.name || source.path), local: false,
    };
    if (!openDialog()) return false;
    if (fieldsNode) fieldsNode.hidden = true;
    renderFolder();
    if (saveButton) saveButton.disabled = true;
    candidatesNode.hidden = true;
    candidatesNode.textContent = '';
    if (artworkNode) { artworkNode.removeAttribute('src'); artworkNode.hidden = true; }
    if (filenameInput) filenameInput.value = '';
    manualFilename = false;
    clearProcess();
    var generation = ++requestGeneration;
    // Signature prise là où le son est probant : position de lecture du deck
    // (ou son cue) puis, si la mesure de silence le dit, après l'intro muette.
    var cueAt = (origin || 'deck') === 'deck' && deck ? deckCuePosition(deck) : 0;
    useLocalRecognition().then(function (local) {
      if (!current || generation !== requestGeneration) return null;
      current.local = local;
      addProcess(local ? 'processStartedLocal' : 'processStarted');
      setStatus('checking');
      if (noteNode) noteNode.textContent = t(local ? (current.saveAllowed ? 'noteLocalSave' : 'noteLocalOnly') : 'fillMissingOnly');
      return probeStartSec(origin === 'playlist' ? '' : deck, cueAt).then(function (probe) {
        if (!current || generation !== requestGeneration) return null;
        current.startSec = probe.startSec;
        if (probe.startSec >= 0.5) addProcess('signatureWindow', { time: clockAt(probe.startSec) });
        if (local) return identifyLocally(source, probe, generation);
        return sampleBody(source, probe.startSec).then(function (payload) {
          if (!current || generation !== requestGeneration) return null;
          return identifyRequest(source, payload, probe.startSec);
        }).then(function (response) {
          if (!response) return null;
          if (!response.ok) return apiError(response);
          return response.json();
        }).then(function (result) {
          return applyResult(result, generation);
        });
      });
    }).catch(function (error) {
      applyFailure(error, generation);
    });
  }

  function identifyTrack(item) {
    if (!item || !item.src) return false;
    if (item.deck) {
      var deckSource = sourceForDeck(item.deck);
      if (!deckSource) return false;
      return identify(item.deck, deckSource, 'deck', item);
    }
    if (item.src === 'local') {
      var localPath = String(item.path || '');
      if (!isAudio(localPath)) return false;
      return identify('', { kind: 'path', path: localPath, name: localPath.split('/').pop() }, 'playlist', item);
    }
    if (item.src === 'yt' || item.src === 'sc') {
      var id = String(item.id || '');
      if (!id) return false;
      return identify('', { kind: 'cached', id: id, src: item.src, name: id + '.mp3' }, 'playlist', item);
    }
    return false;
  }

  // Compatibilité d'API utilisée par d'anciennes vues/test fixtures.
  function identifyPlaylistItem(item) { return identifyTrack(item); }

  function currentStillLoaded() {
    if (!current) return false;
    if (current.origin === 'playlist') {
      var queue = window.QueuePanel;
      if (!queue || typeof queue.items !== 'function' || !current.item) return false;
      return queue.items().some(function (item) {
        return item && item.src === current.item.src
          && String(item.src === 'local' ? item.path : item.id) === String(current.item.src === 'local' ? current.item.path : current.item.id);
      });
    }
    var state = window.state;
    if (!state || !current.deck) return false;
    var player = state.players && state.players[current.deck];
    if (current.source.kind === 'cached') return !!state.videoIds && String(state.videoIds[current.deck]) === String(current.source.id);
    if (state.sourceKind[current.deck] !== 'local') return false;
    if (current.source.kind === 'file') return state.localFiles && state.localFiles[current.deck] === current.source.file;
    return !!player && String(player.lastLocalPath || state.localQueuePaths && state.localQueuePaths[current.deck] || '') === current.source.path;
  }

  function collectTags() {
    var tags = {};
    Object.keys(FIELD_IDS).forEach(function (key) {
      var input = document.getElementById(FIELD_IDS[key]);
      var value = input && String(input.value || '').trim();
      if (value) tags[key] = value;
    });
    return tags;
  }

  function encodeHeader(value) {
    var bytes = new TextEncoder().encode(JSON.stringify(value));
    var binary = '';
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function downloadTagged(blob, fileName) {
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function collectEffectiveTags() {
    var tags = {};
    Object.keys(FIELD_IDS).forEach(function (key) {
      var input = document.getElementById(FIELD_IDS[key]);
      tags[key] = input ? String(input.value || '').trim() : '';
    });
    return tags;
  }

  function updateDeckMetadata(tags, deck, fileName, localPath, localFile, artwork) {
    var state = window.state;
    var player = state && state.players && state.players[deck];
    if (!player) return;
    if (state.localQueuePaths && localPath) state.localQueuePaths[deck] = localPath;
    if (state.localFiles && localFile) state.localFiles[deck] = localFile;
    else if (state.localFiles && state.localFiles[deck] && fileName) state.localFiles[deck].name = fileName;
    if (localPath) player.lastLocalPath = localPath;
    if (fileName) player.lastLocalFileName = fileName;
    if (tags.title) player.lastLocalTitle = tags.title;
    else if (fileName) player.lastLocalTitle = fileName;
    if (tags.artist) player.lastLocalArtist = tags.artist;
    if (artwork && artwork.data && artwork.mimeType) {
      if (player.lastLocalCover && player.lastLocalCover.indexOf('blob:') === 0) {
        try { URL.revokeObjectURL(player.lastLocalCover); } catch (_) {}
      }
      player.lastLocalCover = 'data:' + artwork.mimeType + ';base64,' + artwork.data;
    } else if (artwork && artwork.url) {
      // Pochette fournie par URL (https) : l'URL elle-même sert de miniature.
      if (player.lastLocalCover && player.lastLocalCover.indexOf('blob:') === 0) {
        try { URL.revokeObjectURL(player.lastLocalCover); } catch (_) {}
      }
      player.lastLocalCover = String(artwork.url);
    }
    if (typeof window.updateNowPlaying === 'function') window.updateNowPlaying(deck);
  }

  // Voies qui lisent ce fichier, par chemin : le deck peut le tenir de la file
  // (`localQueuePaths`) ou de son dernier chargement (`lastLocalPath`).
  // Une seule sortie après une sauvegarde : toute voie qui lit le fichier
  // réécrit prend le nouveau titre, l'artiste et la pochette ; la vignette en
  // cache est oubliée (js/playlist-covers.js) et la playlist relit ses lignes
  // (`invalidate()` reconstruit la ligne, pochette comprise).
  function afterSave(previousPath, savedPath, tags, fileName, localFile, artwork) {
    var state = window.state;
    ['A', 'B'].forEach(function (deck) {
      var player = state && state.players && state.players[deck];
      if (!player) return;
      var path = String(player.lastLocalPath || (state.localQueuePaths && state.localQueuePaths[deck]) || '');
      if (!path || (path !== previousPath && path !== savedPath)) return;
      updateDeckMetadata(tags, deck, fileName, savedPath, localFile, artwork);
    });
    var covers = window.PlaylistCovers;
    if (covers && typeof covers.forget === 'function') {
      covers.forget(previousPath);
      covers.forget(savedPath);
    }
    var QP = window.QueuePanel;
    if (!QP) return Promise.resolve();
    return typeof QP.invalidate === 'function' ? QP.invalidate() : Promise.resolve();
  }

  function updateQueuePath(oldPath, newPath, tags, size) {
    if (!oldPath || !newPath || oldPath === newPath) return Promise.resolve(true);
    var patch = {
      title: tags && tags.title, uploader: tags && tags.artist, size: size,
    };
    // Une playlist Android vit dans la WebView : le chemin se réécrit sur place
    // (aucune route `/api/queue/local-path` sur le serveur embarqué).
    var panel = window.QueuePanel;
    if (panel && typeof panel.renameLocal === 'function') {
      return Promise.resolve(panel.renameLocal(oldPath, newPath, patch)).catch(function () { return false; });
    }
    if (!window.LocalAPI || typeof window.LocalAPI.fetch !== 'function') return Promise.resolve(false);
    return window.LocalAPI.fetch('/api/queue/local-path', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oldPath: oldPath, newPath: newPath, title: patch.title, uploader: patch.uploader, size: patch.size,
      }),
    }).then(function (response) { return response.ok; }).catch(function () { return false; });
  }

  // Champs modifiés par rapport au fichier d'origine (comparaison valeur à valeur).
  function tagsChanged(tags) {
    var existing = current.existingTags || {};
    return Object.keys(FIELD_IDS).some(function (key) {
      return String(tags[key] || '') !== String(existing[key] || '');
    });
  }

  function readImageFile(file) {
    return file.arrayBuffer().then(function (bytes) {
      var binary = '';
      new Uint8Array(bytes).forEach(function (byte) { binary += String.fromCharCode(byte); });
      return { mimeType: file.type, data: window.btoa(binary) };
    });
  }

  function saveTags() {
    if (!current || !current.saveAllowed || !current.mp3 || !current.readyToSave || !currentStillLoaded()) {
      setStatus('requestFailed');
      return Promise.resolve(false);
    }
    var tags = collectTags();
    var effectiveTags = collectEffectiveTags();
    var fileName = String(filenameInput && filenameInput.value || '').trim();
    if (!fileName) {
      setStatus('invalidFilename');
      return Promise.resolve(false);
    }
    var upload = document.getElementById('identify-artwork-upload');
    var imageFile = upload && upload.files && upload.files[0];
    var urlInput = document.getElementById('identify-artwork-url');
    var artworkUrl = String(urlInput && urlInput.value || '').trim();
    if (imageFile && !/^image\/(jpeg|png|webp)$/.test(imageFile.type)) {
      setStatus('invalidArtwork');
      return Promise.resolve(false);
    }
    if (artworkUrl && !/^https:\/\//i.test(artworkUrl)) {
      setStatus('invalidArtwork');
      return Promise.resolve(false);
    }
    var originalName = current.source.kind === 'file'
      ? String(current.source.file && current.source.file.name || '')
      : String(current.source.name || current.source.path.split('/').pop() || '');
    var reusedArtwork = !imageFile && !artworkUrl && current.artwork && !current.existingArtwork ? current.artwork : null;
    if (!imageFile && !artworkUrl && !reusedArtwork && !tagsChanged(tags)
      && fileName.toLowerCase() === originalName.toLowerCase()) {
      setStatus('noMissingTags');
      return Promise.resolve(false);
    }
    var savedCurrent = current;
    var recordingId = current.recordingId;
    var mobileTarget = mobileSaveTarget(savedCurrent);
    setBusy(true);
    setStatus(mobileTarget ? 'savingOnDevice' : 'saving');
    addProcess(mobileTarget ? 'savingOnDevice' : 'saving');
    var artworkPromise = imageFile ? readImageFile(imageFile)
      : Promise.resolve(artworkUrl ? { url: artworkUrl } : reusedArtwork);
    return artworkPromise.then(function (artwork) {
      if (current !== savedCurrent) return false;
      // Android : ni `/api/identify/save` ni `/api/identify/tagged-file`
      // n'existent sur le serveur embarqué. La page pose les tags elle-même
      // (`Id3Write`) et n'envoie que des octets au serveur local.
      if (mobileTarget) {
        return saveMobileTrack(tags, effectiveTags, fileName, artwork, savedCurrent);
      }
      return current.source.kind === 'path'
        ? saveLibraryTrack(tags, effectiveTags, fileName, artwork, recordingId, savedCurrent)
        : saveBrowserTrack(tags, effectiveTags, fileName, artwork, recordingId, savedCurrent);
    }).catch(function (error) {
      if (current === savedCurrent) setStatus(errorKey(error));
      return false;
    }).finally(function () {
      if (current === savedCurrent) setBusy(false);
    });
  }

  // L'écriture sur l'appareil ne concerne que les sources réécrivables : un
  // fichier choisi, ou un fichier du dossier SAF associé.
  function mobileSaveTarget(entry) {
    if (!entry || !entry.source) return false;
    if (!window.ReactNativeWebView) return false;
    if (!window.Id3Write || typeof window.Id3Write.stamp !== 'function') return false;
    if (!window.MobileSave || typeof window.MobileSave.save !== 'function') return false;
    return entry.source.kind === 'file' || entry.source.kind === 'path';
  }

  // Octets de la source à réécrire : le fichier en mémoire, ou le document SAF
  // servi par `/api/mobile-folder/file`.
  function sourceBlobForSave(source) {
    if (source.kind === 'file' && source.file) return Promise.resolve(source.file);
    var path = String(source.path || '');
    var folder = window.FolderLibrary;
    if (!path || !folder || typeof folder.resolve !== 'function') {
      return Promise.reject(Object.assign(new Error('Source locale indisponible.'), { code: 'invalid-request' }));
    }
    return Promise.resolve(folder.resolve(path)).then(function (resolved) {
      if (!resolved) throw Object.assign(new Error('Fichier introuvable.'), { code: 'library-file-missing' });
      if (typeof resolved.arrayBuffer === 'function') return resolved;
      return window.LocalAPI.fetch(String(resolved)).then(function (response) {
        if (!response.ok) {
          throw Object.assign(new Error('Lecture du fichier audio impossible.'), { code: 'library-file-missing' });
        }
        return response.blob();
      });
    });
  }

  function base64Bytes(value) {
    var binary = window.atob(String(value || ''));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // Pochette à écrire : fichier choisi (base64), lien HTTPS (octets obtenus par
  // le serveur local, `mzstatic.com` n'ayant pas d'en-tête CORS), ou aucune.
  // Une pochette illisible ne bloque pas la sauvegarde des tags.
  function artworkBytes(artwork) {
    if (!artwork) return Promise.resolve(null);
    if (artwork.data && artwork.mimeType) {
      try { return Promise.resolve({ mimeType: artwork.mimeType, data: base64Bytes(artwork.data) }); }
      catch (_) { return Promise.resolve(null); }
    }
    if (artwork.url) return window.MobileSave.artwork(artwork.url).catch(function () { return null; });
    return Promise.resolve(null);
  }

  function saveMobileTrack(tags, effectiveTags, fileName, artwork, savedCurrent) {
    var source = savedCurrent.source;
    var inFolder = source.kind === 'path' && window.FolderLibrary
      && typeof window.FolderLibrary.isMobileFolder === 'function' && window.FolderLibrary.isMobileFolder();
    return sourceBlobForSave(source).then(function (blob) {
      return artworkBytes(artwork).then(function (cover) {
        if (typeof blob.arrayBuffer !== 'function') {
          throw Object.assign(new Error('Audio illisible.'), { code: 'requestFailed' });
        }
        return blob.arrayBuffer().then(function (buffer) {
          return new window.Blob([window.Id3Write.stamp(new Uint8Array(buffer), tags, cover)], { type: 'audio/mpeg' });
        });
      });
    }).then(function (tagged) {
      if (current !== savedCurrent) return null;
      if (inFolder) {
        return window.FolderLibrary.renameFile(source.path, fileName, tagged).then(function (renamed) {
          if (!renamed) throw Object.assign(new Error('Le fichier n’a pas pu être réécrit.'), { code: 'requestFailed' });
          return { blob: tagged, renamed: renamed };
        });
      }
      return window.MobileSave.save(tagged, fileName).then(function (saved) {
        return { blob: tagged, saved: saved };
      });
    }).then(function (result) {
      if (!result || current !== savedCurrent) return false;
      current.readyToSave = false;
      var previousPath = String(source.path || '');
      var location = '';
      if (result.renamed) {
        current.source.path = result.renamed.path;
        if (result.renamed.file) current.source.file = result.renamed.file;
        location = result.renamed.path;
        updateQueuePath(previousPath, result.renamed.path, effectiveTags, result.blob.size);
        afterSave(previousPath, result.renamed.path, effectiveTags, fileName, result.renamed.file, artwork);
      } else {
        // Fichier hors dossier : la copie réécrite part dans le dossier associé
        // ou dans Téléchargements, l'original n'est pas modifiable ici.
        location = window.MobileSave.label(result.saved);
        afterSave(previousPath, previousPath, effectiveTags, fileName, null, artwork);
      }
      addProcess('savedOnDevice', { location: location });
      setStatus(location ? 'savedTo' : 'saved', { location: location });
      return true;
    });
  }

  // MP3 du dossier musique : le serveur écrit le nouveau fichier, met la
  // playlist à jour, puis supprime l'ancien (server/routes/identify.js).
  function saveLibraryTrack(tags, effectiveTags, fileName, artwork, recordingId, savedCurrent) {
    return window.LocalAPI.fetch('/api/identify/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: current.source.path, tags: tags, recordingId: recordingId, fileName: fileName,
        artwork: artwork && artwork.data ? { mimeType: artwork.mimeType, data: artwork.data } : null,
        artworkUrl: artwork && artwork.url || '',
      }),
    }).then(function (response) {
      if (!response.ok) return apiError(response);
      return response.json();
    }).then(function (result) {
      if (current !== savedCurrent) return false;
      var previousPath = current.source.path;
      current.readyToSave = false;
      current.source.path = result.path || current.source.path;
      current.source.name = result.fileName || fileName;
      return afterSave(previousPath, current.source.path, effectiveTags,
        result.fileName || fileName, null, artwork).then(function () {
        if (current !== savedCurrent) return false;
        addProcess('saved');
        setStatus('saved');
        return true;
      });
    });
  }

  // Fichier choisi dans le navigateur : le serveur renvoie le MP3 retagué,
  // puis le navigateur le réécrit sous le nouveau nom et retire l'ancien.
  // Une image fournie voyage dans un corps encadré (pas de limite d'en-tête).
  function saveBrowserTrack(tags, effectiveTags, fileName, artwork, recordingId, savedCurrent) {
    var folder = window.FolderLibrary;
    var handlePath = current.source.path;
    var headers = {
      'Content-Type': 'audio/mpeg',
      'X-ID3-Tags': encodeHeader(tags),
      'X-Recognition-Recording': recordingId || '',
      'X-Output-Filename': fileName,
    };
    var body = savedCurrent.source.file;
    if (artwork && artwork.data) {
      var payload = new TextEncoder().encode(JSON.stringify({
        tags: tags, fileName: fileName, recordingId: recordingId || '', artwork: artwork,
      }));
      var frame = new Uint8Array(8 + payload.length);
      new DataView(frame.buffer).setUint32(0, payload.length);
      frame.set(payload, 8);
      headers = { 'Content-Type': 'application/x-ytwm-tagged' };
      body = new Blob([frame, savedCurrent.source.file]);
    } else if (artwork && artwork.url) {
      headers['X-Manual-Artwork'] = encodeHeader({ url: artwork.url });
    }
    var writable = handlePath && folder && typeof folder.requestWriteAccess === 'function'
      ? folder.requestWriteAccess(handlePath) : Promise.resolve(false);
    return Promise.resolve(writable).then(function (canWrite) {
      return window.LocalAPI.fetch('/api/identify/tagged-file', {
        method: 'POST',
        headers: headers,
        body: body,
      }).then(function (response) {
        if (!response.ok) return apiError(response);
        return response.blob();
      }).then(function (blob) {
        if (current !== savedCurrent) return null;
        if (!canWrite || !folder || typeof folder.renameFile !== 'function') return { blob: blob };
        return folder.renameFile(handlePath, fileName, blob).then(function (renamed) {
          if (!renamed) return { blob: blob };
          return updateQueuePath(handlePath, renamed.path, effectiveTags, blob.size).then(function (queueOk) {
            return { blob: blob, renamed: renamed, queueOk: queueOk };
          });
        });
      });
    }).then(function (result) {
      if (!result || current !== savedCurrent) return false;
      current.readyToSave = false;
      if (!result.renamed) {
        downloadTagged(result.blob, fileName);
        addProcess('downloaded');
        setStatus('downloaded');
        return true;
      }
      current.source.path = result.renamed.path;
      current.source.file = result.renamed.file;
      afterSave(handlePath, result.renamed.path, effectiveTags,
        fileName, result.renamed.file, artwork);
      addProcess('saved');
      setStatus(result.queueOk ? 'saved' : 'playlistNotUpdated');
      return true;
    });
  }

  function init() {
    panel = document.getElementById('identify-song-panel');
    statusNode = document.getElementById('identify-song-status');
    processNode = document.getElementById('identify-song-process');
    candidatesNode = document.getElementById('identify-song-candidate');
    fieldsNode = document.getElementById('identify-song-fields');
    artworkNode = document.getElementById('identify-song-artwork');
    noteNode = panel ? panel.querySelector('.identify-song-note') : null;
    filenameInput = document.getElementById('identify-file-name');
    folderInput = document.getElementById('identify-source-folder');
    saveButton = document.getElementById('identify-song-save');
    if (!panel || !statusNode || !processNode || !candidatesNode || !fieldsNode || !artworkNode || !filenameInput || !saveButton) return;
    ['A', 'B'].forEach(function (deck) { syncDeck(deck); });
    // Le module s'initialise seul au chargement ; un appel explicite d'`init()`
    // ne doit pas câbler deux fois les mêmes écouteurs (double sauvegarde,
    // double chargement d'une correspondance).
    if (wired) return;
    wired = true;
    Object.keys(FIELD_IDS).forEach(function (key) {
      var input = document.getElementById(FIELD_IDS[key]);
      if (input) input.addEventListener('input', function () {
        if (key === 'title' || key === 'artist') updateFilenameFromTags();
        setBusy(false);
      });
    });
    filenameInput.addEventListener('input', function () {
      manualFilename = true;
      setBusy(false);
    });
    candidatesNode.addEventListener('click', function (event) {
      var line = event.target && event.target.closest ? event.target.closest('.identify-candidate-choice') : null;
      if (!line) return;
      loadCandidate(line.dataset.recordingId);
    });
    saveButton.addEventListener('click', saveTags);
    var cancel = document.getElementById('identify-song-cancel');
    if (cancel) cancel.addEventListener('click', closeDialog);
  }

  window.IdentifySong = {
    init: init, syncDeck: syncDeck, identify: identify, identifyTrack: identifyTrack,
    identifyPlaylistItem: identifyPlaylistItem, close: closeDialog,
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
