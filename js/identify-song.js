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
  var dialog = null;
  var statusNode = null;
  var candidatesNode = null;
  var fieldsNode = null;
  var processNode = null;
  var artworkNode = null;
  var infoNode = null;
  var infoBriefNode = null;
  var infoListNode = null;
  var filenameInput = null;
  var saveButton = null;
  var current = null;
  var requestGeneration = 0;
  var infoGeneration = 0;
  var manualFilename = false;

  function t(key) {
    return window.I18n && typeof window.I18n.t === 'function' ? window.I18n.t('identify.' + key) : key;
  }

  function setStatus(key) {
    if (statusNode) statusNode.textContent = t(key);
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

  // ---- fiche technique du fichier (indépendante de l'identification) ----
  function lang() {
    return window.I18n && typeof window.I18n.getLanguage === 'function' ? window.I18n.getLanguage() : 'fr';
  }

  // Mise en forme partagée avec le bandeau now-playing : `AudioInfo.format`.
  function renderInfo(info) {
    if (!infoNode || !infoBriefNode || !infoListNode) return;
    infoListNode.textContent = '';
    infoBriefNode.textContent = '';
    if (!info || !window.AudioInfo || typeof window.AudioInfo.format !== 'function') {
      infoNode.hidden = true;
      return;
    }
    var rendered = window.AudioInfo.format(info, t);
    rendered.rows.forEach(function (row) {
      var label = document.createElement('dt');
      label.textContent = row[0];
      var value = document.createElement('dd');
      value.textContent = row[1];
      infoListNode.appendChild(label);
      infoListNode.appendChild(value);
    });
    infoBriefNode.textContent = rendered.brief;
    infoNode.hidden = false;
  }

  // Lecture de l'en-tête audio : affichée dès l'ouverture, sans attendre ni
  // dépendre du résultat de la recherche.
  function loadInfo(source) {
    if (!window.AudioInfo || typeof window.AudioInfo.inspect !== 'function') return;
    var generation = ++infoGeneration;
    window.AudioInfo.inspect(source).then(function (info) {
      if (generation !== infoGeneration) return;
      renderInfo(info);
    }).catch(function () {
      if (generation !== infoGeneration) return;
      renderInfo(null);
    });
  }

  function sourceForDeck(deck) {
    var state = window.state;
    var player = state && state.players && state.players[deck];
    if (!state || !player || !state.sourceKind || state.sourceKind[deck] !== 'local') return null;
    var local = state.localFiles && state.localFiles[deck];
    if (local && typeof local.arrayBuffer === 'function' && isAudio(local.name)) {
      return { kind: 'file', file: local, path: String(state.localQueuePaths && state.localQueuePaths[deck] || '') };
    }
    var localPath = String(player.lastLocalPath || state.localQueuePaths && state.localQueuePaths[deck] || '');
    if (isAudio(localPath)) return { kind: 'path', path: localPath, name: localPath.split('/').pop() };
    return null;
  }

  function syncDeck(deck) {
    var button = document.getElementById('deck-identify-song-' + String(deck || '').toLowerCase());
    if (!button) return;
    button.hidden = !sourceForDeck(deck);
  }

  function setBusy(busy) {
    if (saveButton) saveButton.disabled = !!busy || !current || !current.mp3 || !current.readyToSave || !filenameInput || !String(filenameInput.value || '').trim();
    if (candidatesNode) candidatesNode.disabled = !!busy;
  }

  function openDialog() {
    if (!dialog) return false;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    return true;
  }

  function closeDialog() {
    if (!dialog) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    current = null;
    requestGeneration += 1;
    infoGeneration += 1;
    renderInfo(null);
    if (fieldsNode) fieldsNode.hidden = true;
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
    if (code === 'invalid-filename' || code === 'filename-metadata-missing') return 'invalidFilename';
    if (code === 'invalid-artwork') return 'invalidArtwork';
    if (code === 'upload-too-large' || code === 'unsupported-audio' || code === 'shazam-signature') return 'requestFailed';
    return 'requestFailed';
  }

  function identifyRequest(source) {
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
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ path: source.path })
      });
    }
    var body = source.file;
    if (body && Number(body.size) > MAX_UPLOAD_BYTES && typeof body.slice === 'function') {
      body = body.slice(0, MAX_UPLOAD_BYTES);
    }
    return window.LocalAPI.fetch('/api/identify', {
      method: 'POST',
      headers: headers,
      body: body
    });
  }

  function optionLabel(match) {
    var parts = [match.title || match.recordingId, match.artist || ''];
    if (Number.isFinite(Number(match.score))) parts.push(Math.round(Number(match.score) * 100) + '%');
    else if (match.provider) parts.push(String(match.provider));
    return parts.filter(Boolean).join(' — ');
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

  function showFields(tags, artwork) {
    var existing = current.existingTags || {};
    Object.keys(FIELD_IDS).forEach(function (key) {
      var input = document.getElementById(FIELD_IDS[key]);
      if (!input) return;
      var currentValue = String(existing[key] || '');
      input.value = currentValue || String(tags[key] || '');
      input.readOnly = !current.mp3;
    });
    // Une pochette déjà présente dans le fichier est conservée : seule une
    // image choisie explicitement par l'utilisateur la remplace.
    current.artwork = artwork && artwork.data && artwork.mimeType && !current.existingArtwork ? artwork : null;
    current.readyToSave = true;
    manualFilename = false;
    updateFilenameFromTags();
    // Sans MP3, les tags trouvés restent un aperçu en lecture seule : le
    // fichier ne peut pas recevoir d'ID3, donc pas de renommage non plus.
    var nameRow = filenameInput && filenameInput.parentElement;
    if (nameRow) nameRow.hidden = !current.mp3;
    if (artworkNode) {
      var player = window.state && window.state.players && window.state.players[current.deck];
      var existingCover = current.existingArtwork && player && player.lastLocalCover;
      if (existingCover) {
        artworkNode.src = existingCover;
        artworkNode.hidden = false;
      } else if (!current.existingArtwork && current.artwork) {
        artworkNode.src = 'data:' + current.artwork.mimeType + ';base64,' + current.artwork.data;
        artworkNode.hidden = false;
      } else {
        artworkNode.removeAttribute('src');
        artworkNode.hidden = true;
      }
    }
    fieldsNode.hidden = false;
    saveButton.disabled = !current.mp3 || !filenameInput || !filenameInput.value;
  }

  function loadCandidate() {
    if (!current || !candidatesNode || !candidatesNode.value) return Promise.resolve(false);
    var match = current.matches.find(function (item) { return item.recordingId === candidatesNode.value; });
    if (!match) return Promise.resolve(false);
    var generation = ++requestGeneration;
    current.readyToSave = false;
    current.recordingId = match.recordingId;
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

  function fillCandidates(matches) {
    candidatesNode.textContent = '';
    matches.forEach(function (match) {
      var option = document.createElement('option');
      option.value = match.recordingId;
      option.textContent = optionLabel(match);
      candidatesNode.appendChild(option);
    });
    candidatesNode.hidden = false;
    current.matches = matches;
    if (matches.length) {
      candidatesNode.value = matches[0].recordingId;
      addProcess('matchesFound', { count: matches.length, provider: matches[0].provider || 'Shazam' });
      if (matches[0].provider === 'AcoustID') addProcess('acoustidFallbackUsed');
      return loadCandidate();
    }
    return Promise.resolve(false);
  }

  function identify(deck, sourceOverride, origin) {
    var source = sourceOverride || sourceForDeck(deck);
    if (!source) return false;
    current = { deck: deck || '', source: source, origin: origin || 'deck', matches: [], existingTags: {}, existingArtwork: false, artwork: null, recordingId: '', readyToSave: false, mp3: isMp3(source.name || source.path) };
    if (!openDialog()) return;
    fieldsNode.hidden = true;
    saveButton.disabled = true;
    candidatesNode.hidden = true;
    candidatesNode.textContent = '';
    if (artworkNode) { artworkNode.removeAttribute('src'); artworkNode.hidden = true; }
    if (filenameInput) filenameInput.value = '';
    manualFilename = false;
    clearProcess();
    renderInfo(null);
    loadInfo(source);
    addProcess('processStarted');
    setStatus('checking');
    var generation = ++requestGeneration;
    identifyRequest(source).then(function (response) {
      if (!response.ok) return apiError(response);
      return response.json();
    }).then(function (result) {
      if (!current || generation !== requestGeneration) return;
      current.existingTags = result.existingTags || {};
      current.existingArtwork = !!result.hasArtwork;
      current.acoustidFallbackAvailable = !!result.acoustidFallbackAvailable;
      addProcess('fingerprintDone');
      var noMatch = !result.matches || !result.matches.length;
      if (!result.matches || !result.matches.length) {
        var noMatchKey = current.acoustidFallbackAvailable ? 'noMatch' : 'noMatchNeedsAcoustidKey';
        addProcess(noMatchKey);
        showFields({}, null);
        addProcess('manualEntry');
        setStatus(noMatchKey);
        return;
      }
      setStatus('chooseCandidate');
      return fillCandidates(result.matches);
    }).catch(function (error) {
      if (!current || generation !== requestGeneration) return;
      current.existingTags = {};
      current.existingArtwork = false;
      showFields({}, null);
      addProcess('manualEntry');
      setStatus(error.code === 'backend-unavailable' ? 'backendUnavailable' : errorKey(error));
    });
  }

  function identifyPlaylistItem(item) {
    var path = String(item && item.path || '');
    if (!item || item.src !== 'local' || !isAudio(path)) return false;
    return identify('', { kind: 'path', path: path, name: path.split('/').pop() }, 'playlist');
  }

  function currentStillLoaded() {
    if (!current || !window.state) return false;
    if (current.origin === 'playlist') {
      var queue = window.QueuePanel;
      if (!queue || typeof queue.items !== 'function') return false;
      return queue.items().some(function (item) {
        return item && item.src === 'local' && String(item.path || '') === current.source.path;
      });
    }
    if (!current.deck || window.state.sourceKind[current.deck] !== 'local') return false;
    var player = window.state.players && window.state.players[current.deck];
    if (current.source.kind === 'file') return window.state.localFiles && window.state.localFiles[current.deck] === current.source.file;
    return !!player && String(player.lastLocalPath || window.state.localQueuePaths && window.state.localQueuePaths[current.deck] || '') === current.source.path;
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
      if (player.lastLocalCover) { try { URL.revokeObjectURL(player.lastLocalCover); } catch (_) {} }
      player.lastLocalCover = 'data:' + artwork.mimeType + ';base64,' + artwork.data;
    }
    if (typeof window.updateNowPlaying === 'function') window.updateNowPlaying(deck);
  }

  function updateQueuePath(oldPath, newPath, tags, size) {
    if (!oldPath || !newPath || oldPath === newPath) return Promise.resolve(true);
    if (!window.LocalAPI || typeof window.LocalAPI.fetch !== 'function') return Promise.resolve(false);
    return window.LocalAPI.fetch('/api/queue/local-path', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oldPath: oldPath, newPath: newPath, title: tags.title, uploader: tags.artist, size: size,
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
    if (!current || !current.mp3 || !current.readyToSave || !currentStillLoaded()) {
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
    var savedDeck = current.deck || '';
    var recordingId = current.recordingId;
    setBusy(true);
    setStatus('saving');
    addProcess('saving');
    var artworkPromise = imageFile ? readImageFile(imageFile)
      : Promise.resolve(artworkUrl ? { url: artworkUrl } : reusedArtwork);
    return artworkPromise.then(function (artwork) {
      if (current !== savedCurrent) return false;
      return current.source.kind === 'path'
        ? saveLibraryTrack(tags, effectiveTags, fileName, artwork, recordingId, savedDeck, savedCurrent)
        : saveBrowserTrack(tags, effectiveTags, fileName, artwork, recordingId, savedDeck, savedCurrent);
    }).catch(function (error) {
      if (current === savedCurrent) setStatus(errorKey(error));
      return false;
    }).finally(function () {
      if (current === savedCurrent) setBusy(false);
    });
  }

  // MP3 du dossier musique : le serveur écrit le nouveau fichier, met la
  // playlist à jour, puis supprime l'ancien (server/routes/identify.js).
  function saveLibraryTrack(tags, effectiveTags, fileName, artwork, recordingId, savedDeck, savedCurrent) {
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
      current.readyToSave = false;
      current.source.path = result.path || current.source.path;
      current.source.name = result.fileName || fileName;
      if (savedDeck) updateDeckMetadata(effectiveTags, savedDeck, result.fileName || fileName, result.path || '', null, artwork);
      var refresh = !savedDeck && window.QueuePanel && typeof window.QueuePanel.refresh === 'function'
        ? window.QueuePanel.refresh() : Promise.resolve();
      return Promise.resolve(refresh).then(function () {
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
  function saveBrowserTrack(tags, effectiveTags, fileName, artwork, recordingId, savedDeck, savedCurrent) {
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
      updateDeckMetadata(effectiveTags, savedDeck, fileName, result.renamed.path, result.renamed.file, artwork);
      addProcess('saved');
      setStatus(result.queueOk ? 'saved' : 'playlistNotUpdated');
      return true;
    });
  }

  function init() {
    dialog = document.getElementById('identify-song-dialog');
    statusNode = document.getElementById('identify-song-status');
    processNode = document.getElementById('identify-song-process');
    candidatesNode = document.getElementById('identify-song-candidate');
    fieldsNode = document.getElementById('identify-song-fields');
    artworkNode = document.getElementById('identify-song-artwork');
    infoNode = document.getElementById('identify-audio-info');
    infoBriefNode = document.getElementById('identify-audio-info-brief');
    infoListNode = document.getElementById('identify-audio-info-list');
    filenameInput = document.getElementById('identify-file-name');
    saveButton = document.getElementById('identify-song-save');
    if (!dialog || !statusNode || !processNode || !candidatesNode || !fieldsNode || !artworkNode || !filenameInput || !saveButton) return;
    ['A', 'B'].forEach(function (deck) { syncDeck(deck); });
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
    candidatesNode.addEventListener('change', loadCandidate);
    saveButton.addEventListener('click', saveTags);
    var cancel = document.getElementById('identify-song-cancel');
    if (cancel) cancel.addEventListener('click', closeDialog);
    var closeButton = document.getElementById('identify-song-close');
    if (closeButton) closeButton.addEventListener('click', closeDialog);
    dialog.addEventListener('cancel', function () { closeDialog(); });
  }

  window.IdentifySong = { init: init, syncDeck: syncDeck, identify: identify, identifyPlaylistItem: identifyPlaylistItem };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
