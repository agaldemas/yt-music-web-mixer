/* English summary: Adapt HTML audio playback to the shared player interface and Web Audio graph. */
/* audio-player.js — Lecteur audio Piped (mode DSP)
 *
 * Wrapper <audio> + Web Audio API qui expose la même interface que
 * YTWrapper.createPlayer (loadVideoById, playVideo, pauseVideo, seekTo,
 * setVolume, mute, unMute, getCurrentTime, getDuration, getPlayerState).
 *
 * Cycle de vie :
 *   1. createAudioPlayer(deckId, opts)
 *      - Crée un <audio crossOrigin="anonymous" preload="auto"> dans le DOM
 *        (rattaché au conteneur .deck-player du deck, ou au body si absent).
 *      - Appelle AudioEngine.createDeckChain(deckId, audio) pour brancher
 *        l'élément dans le graphe Web Audio.
 *      - Retourne un wrapper `p` avec les méthodes de contrôle.
 *   2. p.loadVideoById(id)
 *      - Demande PipedStreams.fetchStreamInfo(id) (cascade d'instances).
 *      - Construit le src CORS-safe via PipedStreams.getCorsSafeUrl(entry, best).
 *      - Affecte audio.src = corsUrl + audio.load().
 *      - Si le kind est 'video-fallback', l'<audio> lira quand même le MP4
 *        (le décodeur ignore la piste vidéo — l'app devient audio-only).
 *   3. p.playVideo() appelle AudioEngine.resume() puis audio.play()
 *   4. Événements <audio> → onStateChange(state) avec mappage vers
 *      YTWrapper.STATE (unified) :
 *         loadstart/emptied → UNSTARTED (-1)
 *         canplay/loadedmetadata → CUED (5)
 *         playing → PLAYING (1)
 *         pause → PAUSED (2)
 *         waiting/stalled → BUFFERING (3)
 *         ended → ENDED (0)
 *   5. Expiration : si audio.error.code === MEDIA_ERR_NETWORK ou
 *      MEDIA_ERR_SRC_NOT_SUPPORTED, on appelle PipedStreams.refreshStream(id)
 *      → nouveau src → on restaure currentTime → on reprend si PLAYING.
 *
 * Conventions : IIFE, vanilla JS, camelCase, window.AudioPlayer exposé.
 */

(function () {
  // ===== Accès à app.js pour mettre à jour l'UI now-playing =====
  var appJsExposed = (typeof app !== 'undefined') ? app : null;

  // ===== Accès à app.js pour mettre à jour l'UI now-playing =====
  // ===== États unifiés (mêmes valeurs que YTWrapper.STATE) =====
  // On réutilise YTWrapper.STATE s'il est déjà chargé pour éviter une
  // divergence entre les deux backends. Sinon, on définit un fallback local.
  const STATE = (window.YTWrapper && window.YTWrapper.STATE) || {
    UNSTARTED: -1,
    ENDED: 0,
    PLAYING: 1,
    PAUSED: 2,
    BUFFERING: 3,
    CUED: 5,
  };

  // Codes d'erreur <audio> qui déclenchent un refresh de l'URL Piped.
  // MEDIA_ERR_ABORTED (1) = on a annulé nous-mêmes (loadVideoById suivant).
  // MEDIA_ERR_NETWORK (2) = URL morte ou expirée.
  // MEDIA_ERR_DECODE (3) = format non supporté par <audio> (rare : mp4 muxé).
  // MEDIA_ERR_SRC_NOT_SUPPORTED (4) = MIME/extension refusée.
  const RETRYABLE_AUDIO_ERRORS = new Set([2, 3, 4]);

  // ===== Helpers =====

  // Trouve le conteneur DOM où attacher l'élément <audio>. On le cache dans
  // le .deck-player (à côté de l'iframe YouTube IFrame) pour qu'il soit
  // mutuellement exclusif : quand on bascule en mode Piped, l'iframe peut
  // être masquée. Si le conteneur .deck-player n'existe pas, on retombe sur
  // body (le <audio> n'a pas besoin d'être visible pour jouer).
  function resolveDeckContainer(deckId) {
    const byId = document.getElementById('player-' + deckId);
    if (byId) return byId;
    const byDeck = document.querySelector('.deck-player[data-deck="' + deckId + '"]');
    if (byDeck) return byDeck;
    const byData = document.querySelector('[data-deck="' + deckId + '"]');
    if (byData) return byData;
    return document.body;
  }

  // Crée l'élément <audio> dédié au deck. crossOrigin="anonymous" est
  // OBLIGATOIRE sinon le MediaElementAudioSourceNode reçoit du silence
  // (audio tainted). preload="auto" force la mise en buffer pour fluidité.
  function createAudioElement() {
    const audio = document.createElement('audio');
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';
    audio.playsInline = true;
    // Pas d'attribut controls : on contrôle tout depuis l'UI.
    // Style invisible : le <audio> n'a pas besoin d'être affiché.
    audio.style.display = 'none';
    // Fixe preservesPitch sur tous les moteurs (Chrome/Firefox/Safari).
    try { audio.preservesPitch = true; } catch (e) { /* non supporté */ }
    try { audio.mozPreservesPitch = true; } catch (e) { /* non supporté */ }
    try { audio.webkitPreservesPitch = true; } catch (e) { /* non supporté */ }
    return audio;
  }

  // Mappage d'événement <audio> → STATE (cf. spec section 3)
  function audioEventToState(evtType) {
    switch (evtType) {
      case 'loadstart':
      case 'emptied':
        return STATE.UNSTARTED;
      case 'loadedmetadata':
      case 'loadeddata':
      case 'canplay':
      case 'canplaythrough':
        return STATE.CUED;
      case 'playing':
        return STATE.PLAYING;
      case 'pause':
        return STATE.PAUSED;
      case 'waiting':
      case 'stalled':
        return STATE.BUFFERING;
      case 'ended':
        return STATE.ENDED;
      default:
        return null; // événement neutre, pas d'état
    }
  }

  // ===== Création du lecteur =====

  // createAudioPlayer(deckId, { videoId, onReady, onStateChange, onError })
  // Retourne un wrapper `p` qui imite l'API de YTWrapper.
  function createAudioPlayer(deckId, opts) {
    opts = opts || {};
    const onReady = opts.onReady || function () {};
    const onStateChange = opts.onStateChange || function () {};
    const onError = opts.onError || function () {};

    // Accès paresseux aux modules (chargés dans l'ordre dans index.html).
    const PipedStreams = window.PipedStreams;
    const AudioEngine = window.AudioEngine;

    if (!PipedStreams) {
      throw new Error('audio-player.js: window.PipedStreams manquant (charger piped-streams.js avant)');
    }
    if (!AudioEngine) {
      throw new Error('audio-player.js: window.AudioEngine manquant (charger audio-engine.js avant)');
    }

    const audio = createAudioElement();
    const container = resolveDeckContainer(deckId);
    if (container) container.appendChild(audio);

    // État interne du wrapper
    const state = {
      deckId: deckId,
      currentVideoId: '',
      // playerType sera mis à jour par app.js et loadLocalFile
      lastKnownTime: 0,
      // Vrai si playVideo() a été demandé pendant loading (à appliquer au ready)
      pendingPlay: false,
      // Position demandée avant que la source soit prête (seekTo pendant le
      // chargement, ex. début d'une piste de compilation) : appliquée au
      // canplay, avant la lecture. Sinon le seek est perdu et la lecture part
      // du début.
      pendingSeek: null,
      // Vrai si on a déclenché une lecture avant que l'AudioEngine soit prêt
      wasPlayingBeforeError: false,
      // Compteur de refresh (anti-boucle en cas d'URL toujours invalide)
      refreshCount: 0,
      // blobUrl: URL same-origin (blob:) actuellement branchée sur audio.src.
      // Tee du flux : un seul fetch → Blob pour la lecture + décodage scratch.
      blobUrl: null,
      // Dédup : si l'utilisateur relance loadVideoById pendant qu'un download
      // est en cours, on attend la même promesse au lieu de relancer un fetch.
      loadPromise: null,
      loadAbort: null,
      cancelMetadataDecode: null,
      disposed: false,
      sourceKind: 'youtube',
      // Numéro de chargement : ignore les réponses réseau d'une ancienne
      // sélection qui arriveraient après un nouveau morceau.
      loadGeneration: 0,
      // Fichier choisi (File/Blob) de la piste en cours et ses octets complets
      // quand la machine a la mémoire pour les garder : le scratch relit le
      // fichier à la demande si les octets ne sont pas en mémoire.
      localFile: null,
      localArrayBuffer: null,
    };

    // Crée la chaîne Web Audio pour cette voie. ⚠️ À faire ICI (au moment
    // de createAudioPlayer) plutôt qu'au premier loadVideoById, car un
    // élément <audio> ne peut être connecté à un MediaElementAudioSourceNode
    // qu'UNE SEULE FOIS. Si on crée le src avant la chaîne, l'audio sort
    // directement vers les haut-parleurs (sans DSP), et on ne peut plus
    // l'attacher ensuite. Donc on branche la chaîne dès maintenant.
    //
    // Exception défensive : si createDeckChain échoue (autre cas déjà
    // connecté), on log et on continue sans DSP. La voie reste utilisable
    // en mode <audio> direct (volume only via setVolume natif).
    try {
      AudioEngine.createDeckChain(deckId, audio);
    } catch (e) {
      // On ne peut pas créer deux chaînes pour le même deck. Si le caller
      // a déjà créé une chaîne (ex: re-création du player), on continue
      // quand même : l'élément <audio> sera déjà dans le graphe existant.
      // Sinon, on propage l'erreur (vraie condition d'erreur).
      if (!AudioEngine.hasDeck(deckId)) throw e;
    }

    // ===== Mapping STATE =====
    // On notifie onStateChange à chaque transition d'état. On garde une
    // mémoire du dernier état publié, mais on autorise quand même à
    // republier le MÊME état si le caller l'exige (ex: le bouton play/pause
    // pose un état optimiste au clic, puis l'événement réel confirme le
    // même état → il faut quand même rafraîchir l'icône). C'est reportState
    // qui est appelé par les listeners <audio>.
    let lastReportedState = STATE.UNSTARTED;
    function reportState(newState) {
      if (newState == null) return;
      lastReportedState = newState;
      try { onStateChange({ data: newState }); } catch (e) { /* ignore */ }
    }

    // ===== Cycle de vie unifié des chargements =====

    function isCurrent(generation) {
      return !state.disposed && generation === state.loadGeneration;
    }

    function clearLocalMetadata() {
      var playerObj = window.state && window.state.players ? window.state.players[deckId] : null;
      if (!playerObj) return;
      if (playerObj.lastLocalCover) {
        try { URL.revokeObjectURL(playerObj.lastLocalCover); } catch (_) {}
      }
      playerObj.lastLocalTitle = '';
      playerObj.lastLocalArtist = '';
      playerObj.lastLocalFileName = '';
      playerObj.lastLocalPath = '';
      playerObj.lastLocalCover = null;
    }

    // Nom et chemin affichés pour une piste locale servie par le backend :
    // le chemin relatif voyage dans le paramètre `path` de /api/library/file.
    function localDisplayFromUrl(url) {
      var raw = String(url || '');
      var match = /[?&]path=([^&]*)/.exec(raw);
      var rel = '';
      if (match) {
        try { rel = decodeURIComponent(match[1]); } catch (_) { rel = match[1]; }
      }
      if (!rel) {
        // URL directe (hors route bibliothèque) : au moins le nom du fichier.
        var tail = raw.split('?')[0].split('/').pop() || '';
        if (tail && tail !== 'file') {
          try { rel = decodeURIComponent(tail); } catch (_) { rel = tail; }
        }
      }
      rel = String(rel);
      return { path: rel, name: rel.split('/').pop() || '' };
    }

    function resetSource(options) {
      options = options || {};
      if (options.abort !== false && state.loadAbort) {
        try { state.loadAbort.abort(); } catch (_) {}
        state.loadAbort = null;
      }
      if (state.blobUrl) {
        try { URL.revokeObjectURL(state.blobUrl); } catch (_) {}
        state.blobUrl = null;
      }
      // Les octets du morceau précédent ne survivent pas au changement de
      // source : sans ça, un fichier entier restait en mémoire par voie.
      state.localArrayBuffer = null;
      state.localFile = null;
      state.loadPromise = null;
      if (state.cancelMetadataDecode) state.cancelMetadataDecode();
      setWaveform(null);
      if (options.clearBuffer !== false && AudioEngine && typeof AudioEngine.clearDeckBuffer === 'function') {
        try { AudioEngine.clearDeckBuffer(deckId); } catch (_) {}
      }
      // La mesure de silence (§28.12) suit la piste : plus de buffer ni de pics
      // pour cette voie tant que le nouveau morceau n'a pas été décodé.
      if (window.TrackSilence) {
        try { window.TrackSilence.clear(deckId); } catch (_) {}
      }
      if (options.detachMedia !== false) {
        try { audio.pause(); } catch (_) {}
        try { audio.removeAttribute('src'); audio.load(); } catch (_) {}
      }
    }

    function beginLoad(id, sourceKind, pendingPlay) {
      resetSource({ abort: true, clearBuffer: true, detachMedia: true });
      const generation = ++state.loadGeneration;
      const ctrl = new AbortController();
      state.loadAbort = ctrl;
      state.currentVideoId = id;
      state.sourceKind = sourceKind;
      state.lastKnownTime = 0;
      state.refreshCount = 0;
      state.pendingPlay = !!pendingPlay;
      // Nouvelle source : un seek demandé pour la précédente n'a plus de sens.
      state.pendingSeek = null;
      state.wasPlayingBeforeError = !!pendingPlay;
      if (window.state) {
        if (window.state.sourceKind) window.state.sourceKind[deckId] = sourceKind;
        if (window.state.backendMode) window.state.backendMode[deckId] = 'piped';
      }
      if (sourceKind !== 'local') clearLocalMetadata();
      return { generation: generation, signal: ctrl.signal };
    }

    function reportLoadError(err) {
      if (err && err.name === 'AbortError') return;
      const message = state.sourceKind === 'local'
        ? (err && err.message) || 'Fichier audio local introuvable ou illisible.'
        : state.sourceKind === 'soundcloud'
          ? (err && err.message) || 'Erreur de lecture SoundCloud.'
          : PipedStreams.classifyError(err).message || (err && err.message) || 'Erreur du mode DJ.';
      if (window.DeckTransport && typeof window.DeckTransport.setDownloadError === 'function') {
        window.DeckTransport.setDownloadError(deckId, message);
      }
      try {
        onError({
          code: state.sourceKind === 'local' ? (err && err.code) || 'local-file' : state.sourceKind === 'soundcloud' ? (err && err.code) || 'sc-audio' : 0,
          message: message,
          originalEvent: err,
        });
      } catch (_) {}
    }

    function setWaveform(buffer) {
      window.DeckTransport?.setWaveform?.(deckId, buffer);
    }

    // Sources de mesure du silence de tête / fin (§28.12) : les pics viennent
    // d'être calculés pour le tracé d'onde, le buffer complet est déjà en
    // mémoire. Aucune requête, aucun décodage supplémentaire ; le plafond de
    // taille du buffer est appliqué par `track-silence.js`.
    function registerSilenceSource(AE, peakList, buffer) {
      var TS = window.TrackSilence;
      var duration = (audio && audio.duration) || 0;
      if (AE && typeof AE.setDeckPeaks === 'function') AE.setDeckPeaks(deckId, peakList || null, duration);
      if (!TS) return;
      if (peakList) TS.setPeaks(deckId, peakList, duration);
      if (buffer) TS.keepBuffer(deckId, buffer, duration);
    }

    // Tracé d'onde : décodage progressif par tranches de 2 min en 8 kHz, seuls
    // les pics sont conservés (mémoire indépendante de la durée du morceau).
    // Le scratch a son propre chemin borné (±60 s).
    function prepareWaveformDecode(AE, buffer, generation) {
      var decoder = AE && (AE.decodePeaksProgressive || AE.decodePeaksBuffer);
      if (!decoder) return Promise.resolve(null);
      return new Promise(function (resolve) {
        function detachMetadata() {
          audio.removeEventListener('loadedmetadata', decodeWhenReady);
          state.cancelMetadataDecode = null;
        }
        function decodeWhenReady() {
          detachMetadata();
          if (!isCurrent(generation)) return resolve(null);
          Promise.resolve().then(function () {
            if (!isCurrent(generation)) return null;
            var duration = (audio && audio.duration) || 0;
            var bars = (window.TrackWaveform && window.TrackWaveform.BARS) || 600;
            if (AE.decodePeaksProgressive) return AE.decodePeaksProgressive(buffer, duration, bars);
            return AE.decodePeaksBuffer(buffer);
          }).then(function (decoded) {
            if (decoded && isCurrent(generation)) {
              setWaveform(decoded);
              registerSilenceSource(AE, decoded, buffer);
            }
            resolve(decoded);
          }, function () { resolve(null); });
        }
        if (audio.readyState >= 1 && audio.duration) {
          decodeWhenReady();
        } else {
          state.cancelMetadataDecode = function () { detachMetadata(); resolve(null); };
          audio.addEventListener('loadedmetadata', decodeWhenReady);
        }
      });
    }

    // Tracé d'onde d'une piste locale SERVIE PAR LE SERVEUR
    // (`/api/library/file?path=…`) : la lecture reste en streaming HTTP Range
    // (aucune copie mémoire pour `audio.src`), mais les pics du transport
    // demandent les octets du fichier — on les récupère une fois, sans bloquer
    // la lecture, exactement comme pour un fichier choisi dans le navigateur.
    // Au-delà du budget mémoire, on saute le tracé et la lecture continue en
    // streaming.
    //
    // Budget : le fichier entier vit en mémoire pendant le décodage. On
    // s'aligne sur ce que la machine annonce (`navigator.deviceMemory`, en Gio,
    // plafonné à 8 par Chromium/Android) à raison de 16 Mio par Gio, borné à
    // 256 Mio : un téléphone à 2 Go plafonne donc à 32 Mio, une machine de
    // bureau garde la borne haute.
    function traceMaxBytes() {
      var ceiling = 256 * 1024 * 1024;
      var nav = typeof navigator !== 'undefined' ? navigator : null;
      var mem = nav ? Number(nav.deviceMemory) || 0 : 0;
      if (!mem) return ceiling;
      return Math.min(ceiling, Math.max(16, mem * 16) * 1024 * 1024);
    }

    // Un fichier choisi est déjà un Blob : aucune copie n'est nécessaire pour
    // le lire. Les tags et la pochette vivent en tête (ID3 v2) ; 4 Mio couvrent
    // largement un tag, y compris une pochette.
    var META_READ_BYTES = 4 * 1024 * 1024;

    // Tags et pochette d'une piste servie par le backend (`/api/library/file`,
    // `/api/mobile-folder/file`) : le nom du fichier ne dit pas le titre. Une
    // lecture bornée de l'en-tête ID3 suffit, comme pour un fichier choisi dans
    // le navigateur ; sans elle le deck reste sur « nom de fichier + ♪ ».
    function readUrlTags(url, operation) {
      var generation = operation && operation.generation;
      var fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
      if (typeof window.extractAudioMetadata !== 'function' || typeof fetcher !== 'function') {
        return Promise.resolve(null);
      }
      return Promise.resolve().then(function () {
        return fetcher(url, {
          cache: 'no-store',
          headers: { Range: 'bytes=0-' + (META_READ_BYTES - 1) },
          signal: operation && operation.signal,
        });
      }).then(function (res) {
        if (!res || !res.ok || !isCurrent(generation)) return null;
        return res.arrayBuffer();
      }).then(function (buffer) {
        if (!buffer || !isCurrent(generation)) return null;
        var playerObj = window.state && window.state.players ? window.state.players[deckId] : null;
        if (!playerObj) return null;
        var meta = window.extractAudioMetadata(buffer, 'audio/mpeg', playerObj.lastLocalFileName) || {};
        // Un tag absent ne doit pas effacer le nom de fichier déjà affiché.
        playerObj.lastLocalTitle = meta.title || playerObj.lastLocalFileName || playerObj.lastLocalTitle;
        playerObj.lastLocalArtist = meta.artist || '';
        playerObj.lastLocalCover = window.extractCoverImage
          ? window.extractCoverImage(buffer, 'audio/mpeg') : null;
        if (typeof window.updateNowPlaying === 'function') window.updateNowPlaying(deckId);
        return meta;
      }).catch(function () { return null; });
    }

    function decodeTraceFromUrl(url, operation) {
      var AE = window.AudioEngine;
      if (!AE || !(AE.decodePeaksProgressive || AE.decodePeaksBuffer)) return Promise.resolve(null);
      var fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
      var generation = operation && operation.generation;
      return Promise.resolve().then(function () {
        return fetcher(url, { headers: { Range: 'bytes=0-' }, signal: operation && operation.signal });
      }).then(function (res) {
        if (!res || (!res.ok && res.status !== 206) || !isCurrent(generation)) return null;
        var total = 0;
        var get = res.headers && res.headers.get ? function (n) { return res.headers.get(n); } : function () { return null; };
        var contentRange = get('content-range') || '';
        var rangeMatch = /\/(\d+)$/.exec(contentRange);
        if (rangeMatch) total = parseInt(rangeMatch[1], 10);
        if (!total) {
          var contentLength = get('content-length');
          if (contentLength) total = parseInt(contentLength, 10);
        }
        if (total > traceMaxBytes()) {
          try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel(); } catch (_) {}
          return null;
        }
        return res.arrayBuffer();
      }).then(function (buffer) {
        if (!buffer || !isCurrent(generation)) return null;
        return prepareWaveformDecode(AE, buffer, generation);
      }).catch(function () { return null; });
    }

    function loadDeckArrayBuffer(url, operation, scratchEnabled) {
      const generation = operation.generation;
      const signal = operation.signal;
      if (!isCurrent(generation)) return Promise.resolve(null);
      var _t0 = performance.now();
      var AE = window.AudioEngine;
      var fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;

      // Polling de la progression de l'extraction backend tant que la réponse HTTP n'est pas arrivée
      var progressPollTimer = null;
      var isLocalAudio = /^\/api\/audio\//.test(url) || (typeof location !== 'undefined' && url.indexOf(location.origin + '/api/audio/') === 0);
      if (isLocalAudio && state.sourceKind !== 'soundcloud') {
        var videoIdMatch = url.match(/\/api\/audio\/([a-zA-Z0-9_-]+)/);
        var targetVideoId = videoIdMatch ? videoIdMatch[1] : null;
        if (targetVideoId) {
          progressPollTimer = setInterval(function () {
            if (!isCurrent(generation)) {
              clearInterval(progressPollTimer);
              return;
            }
            fetcher('/api/progress/' + encodeURIComponent(targetVideoId), { signal: signal }).then(function (r) {
              return r.ok ? r.json() : null;
            }).then(function (data) {
              if (!isCurrent(generation) || !data || !data.progress) return;
              var p = data.progress;
              if (window.DeckTransport && typeof window.DeckTransport.setDownloadProgress === 'function') {
                window.DeckTransport.setDownloadProgress(deckId, p.percent > 0 ? p.percent : null, 0, 0, p.label);
              }
            }).catch(function () {});
          }, 300);
        }
      }

      var full = fetcher(url, { headers: { Range: 'bytes=0-' }, signal: signal }).then(async function (res) {
        if (progressPollTimer) { clearInterval(progressPollTimer); progressPollTimer = null; }
        if (!res.ok && res.status !== 206) {
          var errorMessage = 'download HTTP ' + res.status;
          var errorCode;
          try {
            if (typeof res.json === 'function') {
              var errData = await res.json();
              if (errData && errData.code) errorCode = errData.code;
              if (errData && (errData.error || errData.message)) {
                errorMessage = errData.error || errData.message;
              }
            } else if (typeof res.text === 'function') {
              var errText = await res.text();
              if (errText) errorMessage = errText;
            }
          } catch (e) { /* ignore parse error */ }
          throw Object.assign(new Error(errorMessage), { code: errorCode });
        }
        var mime = res.headers.get('content-type') || 'audio/mpeg';
        var contentLength = res.headers.get('content-length');
        var contentRange = res.headers.get('content-range');
        var total = 0;
        if (contentRange) {
          var m = contentRange.match(/\/(\d+)$/);
          if (m) total = parseInt(m[1], 10);
        }
        if (!total && contentLength) {
          total = parseInt(contentLength, 10);
        }
        if (isNaN(total)) total = 0;

        if (res.body && typeof res.body.getReader === 'function') {
          var reader = res.body.getReader();
          var chunks = [];
          var loaded = 0;
          var lastProgressUpdate = performance.now();
          // Émission immédiate du 1er tick dès la réception de la réponse HTTP
          if (window.DeckTransport && typeof window.DeckTransport.setDownloadProgress === 'function') {
            window.DeckTransport.setDownloadProgress(deckId, total > 0 ? 0 : null, 0, total);
          }
          while (true) {
            var result = await reader.read();
            if (!isCurrent(generation)) return null;
            if (result.done) break;
            if (result.value) {
              chunks.push(result.value);
              loaded += result.value.length || result.value.byteLength || 0;
              var now = performance.now();
              // Mise à jour de l'affichage 1 fois par seconde (1000ms) pour éviter les re-renders excessifs du DOM
              if (now - lastProgressUpdate >= 1000) {
                lastProgressUpdate = now;
                var percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : null;
                if (window.DeckTransport && typeof window.DeckTransport.setDownloadProgress === 'function') {
                  window.DeckTransport.setDownloadProgress(deckId, percent, loaded, total);
                }
              }
            }
          }
          // Notification à la fin de la réception HTTP : passage au décodage / initialisation
          if (window.DeckTransport && typeof window.DeckTransport.setDownloadProgress === 'function') {
            window.DeckTransport.setDownloadProgress(deckId, null, 0, 0, '⏳ Décodage audio…');
          }
          var combined = new Uint8Array(loaded);
          var offset = 0;
          for (var i = 0; i < chunks.length; i++) {
            combined.set(chunks[i], offset);
            offset += chunks[i].length || chunks[i].byteLength || 0;
          }
          return { buf: combined.buffer, mime: mime };
        } else {
          return res.arrayBuffer().then(function (buf) {
            if (!isCurrent(generation)) return null;
            if (window.DeckTransport && typeof window.DeckTransport.setDownloadProgress === 'function') {
              window.DeckTransport.setDownloadProgress(deckId, null, 0, 0, '⏳ Décodage audio…');
            }
            return { buf: buf, mime: mime };
          });
        }
      }).then(function (r) {
        if (!isCurrent(generation) || !r) return null;
        var blob = new Blob([r.buf], { type: r.mime });
        state.blobUrl = URL.createObjectURL(blob);
        prepareWaveformDecode(AE, r.buf, generation);
        audio.src = state.blobUrl;
        audio.load();
        console.debug('[audio:' + deckId + '] chargé en ' + (performance.now() - _t0).toFixed(0) + 'ms');
        return null;
      }).catch(function (err) {
        if (!isCurrent(generation) || (err && err.name === 'AbortError')) return null;
        var isLocal = /^\/api\//.test(url) || (typeof location !== 'undefined' && url.indexOf(location.origin + '/api/') === 0);
        if (!isLocal) {
          audio.src = url;
          audio.load();
          return null;
        }
        reportLoadError(err);
        return null;
      }).finally(function () {
        if (isCurrent(generation)) {
          state.loadPromise = null;
          state.loadAbort = null;
        }
        if (progressPollTimer) {
          clearInterval(progressPollTimer);
          progressPollTimer = null;
        }
      });
      state.loadPromise = full;
      return full;
    }

    // ===== Gestion de l'expiration =====
    //
    // Quand audio.error est set (URL expirée, 403, réseau coupé, format non
    // supporté), on tente PipedStreams.refreshStream() → nouveau src.
    // On restaure lastKnownTime, on reprend la lecture si elle était active.
    // refreshCount évite les boucles infinies (max 2 tentatives).
    async function handleMediaError() {
      if (!audio.error) return;
      if (state.sourceKind === 'soundcloud') {
        reportLoadError(new Error('Le fichier audio SoundCloud est illisible.'));
        return;
      }
      if (state.sourceKind === 'local') {
        state.pendingPlay = false;
        const src = audio.currentSrc || audio.src || '';
        // Sur mobile, une piste de playlist ou de dossier passe par
        // /api/mobile-folder/file : le fichier reste intact alors que le
        // dossier (clé USB démontée à l'inactivité) a disparu. `audio.error`
        // ne distingue pas les deux, la sonde si — sans elle l'utilisateur
        // lisait « fichier introuvable » pour une clé débranchée.
        if (/\/api\/mobile-folder\/file/.test(src)) {
          const probe = (window.LocalAPI && typeof window.LocalAPI.fetch === 'function')
            ? function (url, opts) { return window.LocalAPI.fetch(url, opts); }
            : function (url, opts) { return fetch(url, opts); };
          probe(src, { method: 'HEAD' }).then(function (res) {
            if (res && res.status === 410) {
              const gone = new Error('Dossier ou clé USB injoignable (démontée ou dossier renommé). Rebranchez la clé ou réassociez le dossier, puis rejouez la piste.');
              gone.code = 'folder-unreachable';
              return reportLoadError(gone);
            }
            if (res && res.status === 404) {
              return reportLoadError(new Error('Fichier absent du dossier associé : il a peut-être été renommé ou déplacé.'));
            }
            return reportLoadError(new Error('Fichier local introuvable ou illisible.'));
          }).catch(function () {
            reportLoadError(new Error('Fichier local introuvable ou illisible. Vérifiez le dossier associé ou MUSIC_ROOT.'));
          });
          return;
        }
        reportLoadError(new Error('Fichier local introuvable ou illisible. Vérifiez le dossier associé ou MUSIC_ROOT.'));
        return;
      }
      if (state.sourceKind !== 'youtube') return;
      const code = audio.error.code || 0;
      if (!RETRYABLE_AUDIO_ERRORS.has(code)) return; // pas une erreur réseau
      if (state.refreshCount >= 2) {
        // refreshCount atteint avant l'incrément = on a déjà tenté 2 fois
        // sans succès. On signale l'échec définitif.
        const err = {
          code: code,
          message: 'Flux audio indisponible après 2 tentatives de rafraîchissement. '
            + 'Vidéo peut-être expirée ou supprimée.',
          originalEvent: audio.error,
        };
        try { onError(err); } catch (e) { /* ignore */ }
        return;
      }
      state.refreshCount += 1;
      const id = state.currentVideoId;
      if (!id) return;
      const generation = state.loadGeneration;
      try {
        const entry = await PipedStreams.refreshStream(id);
        if (!isCurrent(generation)) return;
        const newUrl = PipedStreams.getCorsSafeUrl(entry, entry.bestAudio && entry.bestAudio.stream);
        if (!newUrl) {
          throw new Error('Le mode DJ n\'a pas renvoyé d\'URL audio pour ' + id);
        }
        const operation = beginLoad(id, 'youtube', state.wasPlayingBeforeError);
        loadDeckArrayBuffer(newUrl, operation, entry.scratchEligible !== false);
        // Restaurer la position une fois le nouveau buffer prêt.
        audio.addEventListener('loadedmetadata', function once() {
          audio.removeEventListener('loadedmetadata', once);
          try { audio.currentTime = state.lastKnownTime; } catch (e) { /* ignore */ }
          if (state.wasPlayingBeforeError) {
            audio.play().catch(function () { /* autoplay */ });
          }
        }, { once: true });
      } catch (err) {
        if (!isCurrent(generation)) return;
        const classified = PipedStreams.classifyError(err);
        try {
          onError({
            code: code,
            message: classified.message || 'Erreur de rafraîchissement du flux DJ.',
            originalEvent: audio.error,
          });
        } catch (e) { /* ignore */ }
      }
    }

    // ===== Câblage des événements <audio> =====
    //
    // On écoute le strict nécessaire pour le mapping STATE + la gestion
    // d'erreur. 'timeupdate' sert juste à mémoriser lastKnownTime pour
    // la reprise après refresh (sans déclencher onStateChange — c'est un
    // événement haute fréquence).
    //
    // ⚠️ Bug historique play/pause : les événements 'canplay' /
    // 'canplaythrough' / 'loadeddata' / 'loadedmetadata' sont émis par
    // l'élément <audio> CHAQUE FOIS que suffisamment de données sont
    // bufferisées — y compris en plein playback (re-buffering après un
    // seek, ou quand le buffer se remplit pendant la lecture). Si on
    // signale CUED à ce moment, l'icône revient à '▶' (play) alors que
    // l'audio joue → l'utilisateur clique "play" en pensant que c'est en
    // pause, et le bouton se désynchronise. On ne signale donc CUED que
    // si l'audio est effectivement en pause (pas en lecture). En lecture,
    // on garde l'état PLAYING et on ne rétrograde pas.
    audio.addEventListener('loadstart', function () { reportState(STATE.UNSTARTED); });
    audio.addEventListener('emptied', function () { reportState(STATE.UNSTARTED); });
    audio.addEventListener('loadedmetadata', function () {
      if (!state.disposed && window.DeckTransport && typeof window.DeckTransport.clearDownloadStatus === 'function') {
        window.DeckTransport.clearDownloadStatus(deckId);
      }
      if (audio.paused) reportState(STATE.CUED);
    });
    audio.addEventListener('loadeddata', function () {
      if (audio.paused) reportState(STATE.CUED);
    });
    audio.addEventListener('canplay', function () {
      if (audio.paused) reportState(STATE.CUED);
    });
    audio.addEventListener('canplaythrough', function () {
      if (audio.paused) reportState(STATE.CUED);
    });
    audio.addEventListener('playing', function () { reportState(STATE.PLAYING); });
    audio.addEventListener('pause', function () { reportState(STATE.PAUSED); });
    audio.addEventListener('waiting', function () { reportState(STATE.BUFFERING); });
    audio.addEventListener('stalled', function () { reportState(STATE.BUFFERING); });
    audio.addEventListener('ended', function () { reportState(STATE.ENDED); });

    audio.addEventListener('timeupdate', function () {
      if (isFinite(audio.currentTime)) state.lastKnownTime = audio.currentTime;
    });

    audio.addEventListener('error', function () { handleMediaError(); });

    // canplay → onReady (équivalent de l'événement "lecteur prêt à jouer"
    // de YTWrapper). À ce stade l'audio est bufferisé, on peut appeler
    // play() sans attente supplémentaire. Si pendingPlay est true (l'user
    // a cliqué play avant que le buffer soit prêt, ou a sélectionné un
    // morceau en mode Piped → autoplay demandé), on lance la lecture.
    audio.addEventListener('canplay', function () {
      if (state.refreshCount === 0) {
        // 1er ready de la session — on notifie le caller pour débloquer l'init
        try { onReady({ target: audio }); } catch (e) { /* ignore */ }
      }
      if (state.pendingSeek !== null) {
        var pendingTarget = state.pendingSeek;
        state.pendingSeek = null;
        try { audio.currentTime = pendingTarget; } catch (e) { /* ignore */ }
      }
      if (state.pendingPlay) {
        state.pendingPlay = false;
        AudioEngine.resume().then(function () {
          audio.play().catch(function () { /* autoplay bloqué */ });
        });
      }
    });

    function loadSoundCloud(id, pendingPlay) {
      const operation = beginLoad(id, 'soundcloud', pendingPlay);
      window.DeckTransport?.setDownloadProgress?.(deckId, null, 0, 0, '⏳ Préparation SoundCloud…');
      // URL locale et authentifiée ; le serveur résout et valide la piste sur demande.
      return loadDeckArrayBuffer('/api/audio/' + encodeURIComponent(id) + '?src=sc', operation, true);
    }

    // ===== Wrapper public =====
    //
    // Mêmes méthodes que YTWrapper.createPlayer. C'est cette interface
    // commune qui permet le dual mode transparent.
    const p = {
      _audio: audio,
      _state: state,
      _ready: false,
      // Drapeau d'autoplay : positionné par le caller (app.js) AVANT
      // loadVideoById pour demander la lecture auto au prochain canplay.
      // Initialisé ici (et non juste posé à la volée) pour que le check
      // `'_pendingPlayRequested' in player` côté app.js fonctionne.
      _pendingPlayRequested: false,

      // loadVideoById(id) → fetch Piped → audio.src = CORS-safe → load()
      // Si autoplay/lecture en cours avant ce load, on la reprend après ready.
      loadVideoById: function (id, source) {
        if (!id || state.disposed) return;
        const shouldPlay = (p._pendingPlayRequested === true) || (!audio.paused);
        p._pendingPlayRequested = false;
        if (source === 'soundcloud') return loadSoundCloud(id, shouldPlay);
        const operation = beginLoad(id, 'youtube', shouldPlay);
        if (window.DeckTransport && typeof window.DeckTransport.setDownloadProgress === 'function') {
          window.DeckTransport.setDownloadProgress(deckId, 0, 0, 0);
        }
        PipedStreams.fetchStreamInfo(id, operation.signal).then(function (entry) {
          if (!isCurrent(operation.generation)) return;
          const best = entry.bestAudio && entry.bestAudio.stream;
          const newUrl = PipedStreams.getCorsSafeUrl(entry, best);
          if (!newUrl) throw new Error('Aucun flux audio disponible pour cette vidéo.');
          return loadDeckArrayBuffer(newUrl, operation, entry.scratchEligible !== false);
        }).catch(function (err) {
          if (isCurrent(operation.generation)) reportLoadError(err);
        });
      },

      // cueVideoById(id) → comme loadVideoById, mais sans lecture auto.
      // En mode Piped, la différence est uniquement sur le pendingPlay : on
      // ne lance pas la lecture même si playVideo() a été demandé avant.
      cueVideoById: function (id, source) {
        if (!id || state.disposed) return;
        p._pendingPlayRequested = false;
        if (source === 'soundcloud') return loadSoundCloud(id, false);
        const operation = beginLoad(id, 'youtube', false);
        PipedStreams.fetchStreamInfo(id, operation.signal).then(function (entry) {
          if (!isCurrent(operation.generation)) return;
          const best = entry.bestAudio && entry.bestAudio.stream;
          const newUrl = PipedStreams.getCorsSafeUrl(entry, best);
          if (!newUrl) throw new Error('Aucun flux audio disponible.');
          return loadDeckArrayBuffer(newUrl, operation, entry.scratchEligible !== false);
        }).catch(function (err) {
          if (isCurrent(operation.generation)) reportLoadError(err);
        });
      },

      // playVideo() → AudioEngine.resume() puis audio.play()
      // resume() débloque l'AudioContext après le 1er geste utilisateur.
      // On retourne la promesse de play() pour que le caller puisse
      // réagir à un échec (ex: bouton play/pause qui ne se met pas à jour).
      playVideo: function () {
        // A play request can arrive immediately after cueVideoById/loadLocalFile,
        // before the new source has emitted canplay. Preserve it for the
        // existing canplay handler instead of calling play() on an empty source.
        //
        // Mais une piste DÉJÀ chargée puis mise en pause peut perdre son
        // tampon (page cachée, WebView throttlée) : exiger readyState >= 3
        // faisait alors échouer la reprise en silence — la touche du casque ne
        // relançait rien en mode DJ. Une durée connue prouve que la source est
        // là : on lance, l'élément rejouera dès qu'il aura de quoi lire.
        var loaded = Number(audio.readyState) >= 3
          || (Number(audio.duration) > 0 && !!(audio.currentSrc || audio.src));
        if (!loaded) {
          state.pendingPlay = true;
          return AudioEngine.resume();
        }
        // Le contexte Web Audio peut être suspendu (page cachée, focus audio
        // perdu au passage en arrière-plan) : ctx.resume() reste alors en
        // attente sans jamais se résoudre. L'attendre bloquerait la reprise
        // demandée par la touche du casque — on lance donc l'élément tout de
        // suite, c'est lui qui débloque le contexte, et on retente resume()
        // dès qu'il joue.
        var resumed = AudioEngine.resume();
        if (resumed && typeof resumed.catch === 'function') resumed.catch(function () {});
        var pr = audio.play();
        if (pr && typeof pr.then === 'function') {
          return pr.then(
            function () {
              AudioEngine.resume();
              return undefined;
            },
            function (err) {
              // Autoplay bloqué : on signale l'état PAUSED pour que l'UI
              // reste cohérente (le bouton montre 'play' au lieu de 'pause').
              reportState(STATE.PAUSED);
              throw err;
            },
          );
        }
        return undefined;
      },

      pauseVideo: function () { audio.pause(); },

      seekTo: function (sec) {
        var target = Math.max(0, Number(sec) || 0);
        // Source pas encore là (pas de durée connue) : le navigateur ignore
        // currentTime, on garde la demande pour le canplay.
        if (!(Number(audio.readyState) >= 1 && isFinite(audio.duration) && audio.duration > 0)) {
          state.pendingSeek = target;
          return;
        }
        try { audio.currentTime = target; } catch (e) { /* ignore */ }
      },

      // setVolume : en mode Piped, le volume est géré par le GainNode du
      // crossfader (AudioEngine.deckGain). On garde cette méthode pour
      // l'interface commune avec YTWrapper, mais elle ne fait rien (la voie
      // est pilotée par Mixer.applyVolumes() → AudioEngine.applyCrossfade).
      setVolume: function () { /* no-op : géré par AudioEngine */ },

      // mute/unMute : sur Piped, on ne mute pas l'élément <audio> (ça
      // stopperait le graphe Web Audio), on met le gain de la voie à 0
      // via AudioEngine.deckGain. On garde la même API que YTWrapper.
      mute: function () {
        state.muted = true;
        audio.volume = 1.0;
        if (AudioEngine && typeof AudioEngine.setMuted === 'function') AudioEngine.setMuted(deckId, true);
      },

      unMute: function () {
        state.muted = false;
        audio.volume = 1.0;
        if (AudioEngine && typeof AudioEngine.setMuted === 'function') AudioEngine.setMuted(deckId, false);
      },

      getCurrentTime: function () {
        return isFinite(audio.currentTime) ? audio.currentTime : 0;
      },

      getDuration: function () {
        const d = audio.duration;
        return isFinite(d) ? d : 0;
      },

      // getPlayerState retourne le dernier état connu (mapping <audio>).
      // Initialisé à UNSTARTED (-1). Le mapping est cohérent avec
      // YTWrapper.STATE — un seul mapping pour toute l'app.
      getPlayerState: function () { return lastReportedState; },

      // loadLocalFile(file) : charge un fichier audio local (MP3, WAV, M4A, …).
      // Pas de réseau : le File est déjà un Blob, la lecture passe par une URL
      // objet (streaming disque, aucune copie). Les octets ne sont chargés en
      // mémoire que si la machine peut les tenir — pour le tracé du transport et
      // les découpes de scratch, qui les relit sinon à la demande.
      // Accepte un objet File (input[type=file] ou showOpenFilePicker) ou un
      // Blob déjà en mémoire. La piste est marquée currentVideoId='local' pour
      // que le scratch sache qu'il n'y a pas de re-fetch Piped à faire.
      loadLocalFile: function (file) {
        if (!file) return Promise.reject(new Error('loadLocalFile: fichier manquant'));
        if (typeof file === 'string') {
          const operation = beginLoad('local', 'local', false);
          if (!isCurrent(operation.generation)) return Promise.resolve();
          // Piste locale servie par le serveur : on affiche le nom du fichier
          // et son chemin relatif au lieu d'un libellé « Fichier local ».
          var shown = localDisplayFromUrl(file);
          var urlPlayer = window.state && window.state.players ? window.state.players[deckId] : null;
          if (urlPlayer) {
            urlPlayer.lastLocalTitle = shown.name;
            urlPlayer.lastLocalArtist = '';
            urlPlayer.lastLocalFileName = shown.name;
            urlPlayer.lastLocalPath = shown.path;
            urlPlayer.lastLocalCover = null;
          }
          audio.src = file;
          audio.load();
          // Tracé du morceau : le fichier est servi par le serveur, on décode
          // ses pics pour le transport (lecture non bloquée).
          decodeTraceFromUrl(file, operation);
          // Puis l'en-tête ID3 : titre, artiste et pochette remplacent le nom
          // du fichier dès que la lecture bornée répond.
          readUrlTags(file, operation);
          return Promise.resolve();
        }
        const operation = beginLoad('local', 'local', false);
        var AE = window.AudioEngine;
        var fileName = file.name || 'audio-local';
        var mime = file.type || 'audio/mpeg';
        // Un vrai File est déjà un Blob : lecture par URL objet, sans copie. La
        // lecture démarre tout de suite et la mémoire suit le disque au lieu de
        // charger le fichier entier (décisif sur un téléphone). Un objet nu
        // (mock de test, `{ arrayBuffer }`) garde le chemin en mémoire.
        var isBlob = typeof Blob !== 'undefined' && file instanceof Blob;
        // Les octets complets ne sont lus que si la machine peut les tenir : ils
        // servent au tracé du transport et aux découpes de scratch. Au-delà, la
        // piste se lit quand même (le scratch relira le File à la demande).
        var withBytes = !isBlob || file.size <= traceMaxBytes();
        state.localFile = isBlob ? file : null;
        state.localArrayBuffer = null;
        // Aucune limite de durée sur un fichier local : un album complet ou un
        // live de plusieurs heures se charge comme une piste de 3 minutes. La
        // mémoire est bornée par `withBytes` ci-dessus (tracé d'onde sauté au-delà
        // du budget) et le scratch reste gaté par `SCRATCH_MAX_DURATION_SEC`.
        if (isBlob) {
          state.blobUrl = URL.createObjectURL(file);
          audio.src = state.blobUrl;
          audio.load();
        }
        // Tags et pochette vivent en tête de fichier (ID3 v2) : une lecture
        // bornée suffit, jamais le fichier entier.
        var headTask = (isBlob ? file.slice(0, META_READ_BYTES).arrayBuffer() : file.arrayBuffer())
          .catch(function () { return null; });
        var fullTask = !withBytes ? Promise.resolve(null) : (isBlob ? file.arrayBuffer() : headTask);
        var full = Promise.all([headTask, fullTask]).then(function (parts) {
          if (!isCurrent(operation.generation)) return null;
          var head = parts[0];
          var rawBuf = parts[1];
          if (!isBlob) {
            if (!rawBuf) throw new Error('Fichier audio local illisible.');
            state.blobUrl = URL.createObjectURL(new Blob([rawBuf], { type: mime }));
            audio.src = state.blobUrl;
            audio.load();
          }
          if (rawBuf) {
            // Stocke le buffer brut complet sur le player pour les découpes de
            // scratch ultérieures et le tracé du transport.
            state.localArrayBuffer = rawBuf;
            prepareWaveformDecode(AE, rawBuf, operation.generation);
          }
          var meta = head && window.extractAudioMetadata ? window.extractAudioMetadata(head, mime, fileName) : { title: fileName, artist: '' };
          var playerObj = window.state && window.state.players ? window.state.players[deckId] : null;
          if (playerObj) {
            playerObj.lastLocalTitle = meta.title || fileName;
            playerObj.lastLocalArtist = meta.artist || '';
            playerObj.lastLocalFileName = fileName;
            // Fichier choisi dans le navigateur : aucun chemin relatif à afficher.
            playerObj.lastLocalPath = '';
            playerObj.lastLocalCover = head && window.extractCoverImage ? window.extractCoverImage(head, mime) : null;
          }
          if (typeof window.updateNowPlaying === 'function') window.updateNowPlaying(deckId);
          return null;
        }).finally(function () {
          if (isCurrent(operation.generation)) state.loadPromise = null;
        });
        state.loadPromise = full;
        return full;
      },

      dispose: function () {
        if (state.disposed) return;
        state.disposed = true;
        state.loadGeneration += 1;
        resetSource({ abort: true, clearBuffer: true, detachMedia: true });
        clearLocalMetadata();
        try { if (audio.parentNode) audio.parentNode.removeChild(audio); } catch (_) {}
      },

      // Accès techniques (debug / tests)
      _getAudioElement: function () { return audio; },
      _getState: function () { return state; },
    };

    // Si videoId fourni à la création → on lance loadVideoById après
    // que la chaîne soit prête. Mais le caller préfère souvent appeler
    // loadVideoById() lui-même au moment de onReady → on laisse ce
    // comportement à l'app.js (cohérent avec youtube.js).
    // (Pas d'auto-load ici, voir comment YTWrapper.createPlayer gère : il
    // passe videoId au constructeur de YT.Player qui cue auto.)

    return p;
  }

  // ===== API publique =====
  window.AudioPlayer = {
    createAudioPlayer: createAudioPlayer,
    STATE: STATE,
    // Pour tests / introspection
    _audioEventToState: audioEventToState,
  };
})();
