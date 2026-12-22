/* English summary: Bootstrap the dual-deck mixer, resolve one global playback mode for both decks, and wire search, playlist, transport, and DJ controls. */
/* app.js — bootstrap, câblage événements, état global
 *
 * Modes globaux : YouTube et SoundCloud (volume), DJ (Web Audio DSP).
 * Au démarrage, « Auto » préfère le backend DJ local, sinon YouTube.
 * Le menu de l’en-tête bascule les deux voies ensemble.
 *   - Fallback runtime : si Piped échoue en lecture, alerte globale proposant
 *     de rebasculer les deux decks en IFrame (jamais de mode hybride).
 *
 * Les deux decks sont TOUJOURS dans le même mode (pas de mode hybride :
 * crossfade/EQ/BPM/visualiseur seraient incohérents entre un deck GainNode
 * et un deck setVolume). PLAYER_MODE global = seule source de vérité.
 */

(function () {
  const CFG = window.YT_CONFIG;
  const STATE = window.YTWrapper.STATE;
  const SEARCH = window.YTSearch;
  const Mixer = window.YTMixer;
  const AudioPlayer = window.AudioPlayer;
  const AudioEngine = window.AudioEngine;
  const PipedStreams = window.PipedStreams;
  const DeckTransport = window.DeckTransport;
  const Visualizer = window.Visualizer;
  const BPMDetector = window.BPMDetector;
  const Scratch = window.Scratch;

  // ===== Helpers persistance / DOM (KISS, sans framework) =====
  // localStorage : les 57 accès du fichier suivent le même motif try/catch.
  function lsGet(key, fallback) {
    try { var v = localStorage.getItem(key); return v === null ? fallback : v; } catch (e) { return fallback; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (e) { /* ignore */ }
  }
  function lsRemove(key) {
    try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }
  // getElementById mémorisé : les boutons d'en-tête ne sont jamais recréés,
  // inutile de refaire le querySelector à chaque refresh UI.
  const elCache = new Map();
  function byId(id) {
    if (elCache.has(id)) return elCache.get(id);
    const el = document.getElementById(id);
    if (el) elCache.set(id, el); // ne pas mémoriser un null (DOM pas encore prêt)
    return el;
  }

  // État global
  const state = {
    players: { A: null, B: null },       // wrappers lecteur (Piped ou IFrame)
    playerType: { A: 'piped', B: 'piped' }, // compat legacy: backend courant
    backendMode: { A: 'iframe', B: 'iframe' }, // 'piped' | 'iframe'
    sourceKind: { A: 'youtube', B: 'youtube' }, // 'youtube' | 'local'
    pendingVideoId: { A: '', B: '' },
    // Cue imposé par un message DJ : appliqué UNE fois au premier canplay,
    // puis remis à null (jamais rejoué sur un autre morceau).
    pendingCue: { A: null, B: null },
    ready: { A: false, B: false },
    muted: { A: false, B: false },
    videoIds: { A: '', B: '' },
    videoInfo: { A: null, B: null },
    videoInfoLookup: { A: null, B: null },
    searches: { A: null, B: null },      // instances YTSearch par voie
    // Mode de lecture (dual mode)
    playerMode: CFG.PLAYER_MODE_DEFAULT, // 'auto' | 'piped' | 'iframe' (préférence persistée)
    resolvedMode: 'iframe',              // 'piped' | 'iframe' (mode réellement actif)
    pipedAvailable: false,               // Piped reachable au dernier test
    audioAvailable: false,                // backend local audio réellement prêt
    soundCloudAvailable: false,
    soundCloudPreviewBatch: 0,
    localFiles: { A: null, B: null },
    localQueuePaths: { A: '', B: '' },
    visualizers: { A: null, B: null, master: null }, // instances Visualizer par voie + master
    bpmRafId: null,                      // boucle de rafraîchissement des badges BPM
    // Cue points & boucles (phase 10) — mode Piped uniquement
    cue: { A: null, B: null },             // position de cue par voie (s, ou null)
    loopIn: { A: null, B: null },          // marqueur loop-in (s, ou null)
    loopOut: { A: null, B: null },         // marqueur loop-out (s, ou null)
    loopActive: { A: false, B: false },    // boucle A↔B active par voie
    loopRafId: null,                       // boucle de surveillance des loops
    // Cue de fin programmé par une entrée de playlist : la voie se met en
    // pause dès que currentTime l'atteint (null = aucune borne).
    stopAt: { A: null, B: null },
    playbackErrors: { A: null, B: null },
  };

  const decks = ['A', 'B'];
  var manualQueuePlayGeneration = 0;

  // ===== Helpers UI =====

  function showDeckError(deck, message) {
    const el = document.querySelector('.deck-error[data-deck="' + deck + '"]');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
  }

  function clearDeckError(deck) {
    const el = document.querySelector('.deck-error[data-deck="' + deck + '"]');
    if (!el) return;
    el.textContent = '';
    el.hidden = true;
  }

  // Bandeau « prêt au cue » : la piste est chargée en pause à une position
  // imposée par un message DJ. Il disparaît au premier play.
  var cueBannerTimers = { A: null, B: null };

  function showCueReadyBanner(deck, cueAt) {
    var el = document.querySelector('.deck-error[data-deck="' + deck + '"]');
    if (!el) return;
    el.textContent = 'Prêt à ' + formatTime(cueAt) + ' — appuyer sur play';
    el.hidden = false;
    el.classList.add('deck-error-cue');
    if (cueBannerTimers[deck]) clearTimeout(cueBannerTimers[deck]);
    // Filet de sécurité : ne pas laisser le bandeau indéfiniment si l'utilisateur
    // ne lance jamais la lecture.
    cueBannerTimers[deck] = setTimeout(function () {
      clearCueReadyBanner(deck);
    }, 120000);
  }

  function clearCueReadyBanner(deck) {
    if (cueBannerTimers[deck]) { clearTimeout(cueBannerTimers[deck]); cueBannerTimers[deck] = null; }
    var el = document.querySelector('.deck-error[data-deck="' + deck + '"]');
    if (!el || !el.classList.contains('deck-error-cue')) return;
    el.classList.remove('deck-error-cue');
    el.textContent = '';
    el.hidden = true;
  }

  function showGlobalError(message) {
    const banner = document.getElementById('api-error-banner');
    if (!banner) return;
    banner.textContent = message;
    banner.hidden = false;
  }

  function hidePlaceholder(deck) {
    const ph = document.querySelector('.player-placeholder[data-deck="' + deck + '"]');
    if (ph) ph.style.display = 'none';
  }

  // ===== Visualiseurs (spectre/waveform) — phase 8 =====
  //
  // Crée les canvas par voie + master. Les deck-visualizers ne sont actifs
  // qu'en mode Piped (sinon pas d'AnalyserNode, et on montre la vidéo YT).
  // On attache l'AnalyserNode de chaque voie après onReady (la chaîne Web
  // Audio existe alors → AudioEngine.getAnalyser(deck)). Le master utilise
  // AudioEngine.getMasterAnalyser().
  function attachDeckVisualizer(deck) {
    if (!Visualizer) return;
    if (!state.visualizers[deck]) {
      var canvas = document.querySelector('.deck-visualizer[data-deck="' + deck + '"]');
      if (!canvas) return;
      var palette = (deck === 'A') ? Visualizer.PALETTES.a : Visualizer.PALETTES.b;
      state.visualizers[deck] = Visualizer.create(canvas, null, {
        mode: 'spectrum', palette: palette, barCount: 40,
      });
    }
    // Branche l'AnalyserNode de la voie (existe après createDeckChain → onReady).
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      state.visualizers[deck].setAnalyser(AudioEngine.getAnalyser(deck));
    }
  }

  function attachMasterVisualizer() {
    if (!Visualizer || state.visualizers.master) return;
    var canvas = document.getElementById('master-visualizer');
    if (!canvas) return;
    state.visualizers.master = Visualizer.create(canvas,
      AudioEngine ? AudioEngine.getMasterAnalyser() : null,
      { mode: 'spectrum', palette: Visualizer.PALETTES.master, barCount: 64 });
  }

  function startVisualizers() {
    if (!Visualizer) return;
    ['A', 'B'].forEach(attachDeckVisualizer);
    attachMasterVisualizer();
    Visualizer.startAll();
  }

  function stopVisualizers() {
    if (Visualizer) Visualizer.stopAll();
  }


  // ===== Scratch / platine vinyle (phase 11) — mode Piped uniquement =====
  //
  // La platine est câblée par Scratch.enable(deck) qui construit le DOM de
  // la platine + attache les Pointer Events. On l'active en mode Piped
  // (besoin de l'AudioBufferSourceNode, absent en IFrame). Au changement
  // de morceau, le buffer scratch est invalidé (re-décodé paresseusement au
  // prochain engage).
  function initScratch() {
    if (!Scratch) return;
    ['A', 'B'].forEach(function (deck) { Scratch.enable(deck); });
  }

  function teardownScratch() {
    if (!Scratch) return;
    ['A', 'B'].forEach(function (deck) { Scratch.disable(deck); });
  }

  // Invalide le buffer scratch d'une voie (changement de morceau). Le buffer
  // est re-décodé paresseusement au prochain engage (1er scratch sur le
  // nouveau morceau).
  function invalidateScratchBuffer(deck) {
    if (!Scratch) return;
    Scratch.invalidateBuffer(deck);
  }

  //
  // Calcule les infos à afficher (titre, uploader, miniature, badge de mode)
  // selon le backend actif du deck, puis pousse vers DeckTransport.
  //   - Piped  : PipedStreams.getCachedStream(videoId) → entry {title, uploader,
  //              thumbnailUrl}. Disponible dès que loadVideoById a résolu.
  //   - IFrame : player.getVideoData() → {title, author, video_id}. Miniature
  //              construite depuis i.ytimg.com (format stable YouTube).
  function thumbnailForVideoId(id) {
    if (!id) return '';
    return 'https://i.ytimg.com/vi/' + encodeURIComponent(id) + '/mqdefault.jpg';
  }

  function thumbnailForVideoId(id) {
    if (!id) return '';
    return 'https://i.ytimg.com/vi/' + encodeURIComponent(id) + '/mqdefault.jpg';
  }

  // Fallback : image placeholder (fichier dans le projet - à côté d'index.html)
  var FALLBACK_THUMB = 'audio-file.png';

  function fetchIFrameVideoInfo(deck, id) {
    var api = window.LocalAPI;
    if (!api || !api.available() || state.videoInfoLookup[deck] === id) return;
    state.videoInfoLookup[deck] = id;
    api.fetch('/api/video-info/' + encodeURIComponent(id)).then(function (res) {
      return res.ok ? res.json() : null;
    }).then(function (info) {
      if (!info || !info.title || state.videoIds[deck] !== id || state.backendMode[deck] !== 'iframe') return;
      var known = state.videoInfo[deck];
      if (known && known.id === id && known.title) return;
      state.videoInfo[deck] = Object.assign({ id: id }, info);
      updateNowPlaying(deck);
    }).catch(function () { /* Les métadonnées de l'IFrame peuvent encore arriver. */ });
  }

  function updateNowPlaying(deck) {
    window.MessageSend.syncSendButton(deck);
    if (!DeckTransport) return;
    var videoId = state.videoIds[deck];
    var player = state.players[deck];
    var isDj = state.backendMode[deck] === 'piped';
    var info = { title: '', uploader: '', thumbnailUrl: '', modeLabel: isDj ? 'DJ · DSP' : state.resolvedMode === 'soundcloud' ? 'SoundCloud' : 'YT IFrame', id: videoId };
    if (player && typeof player.getDuration === 'function') info.duration = Number(player.getDuration()) || 0;

    if (state.sourceKind[deck] === 'local') {
      info.sourceKind = 'local';
      if (player) {
        var localPath = player.lastLocalPath || state.localQueuePaths[deck] || '';
        var localFile = state.localFiles && state.localFiles[deck];
        var localName = player.lastLocalTitle || player.lastLocalFileName || localPath.split('/').pop() || (localFile && localFile.name) || '';
        info.path = localPath;
        info.fileName = player.lastLocalFileName || localPath.split('/').pop() || (localFile && localFile.name) || '';
        info.title = localName || 'Fichier local';
        info.uploader = player.lastLocalArtist || '';
        info.thumbnailUrl = player.lastLocalCover || FALLBACK_THUMB;
        info.infoSource = localFile && typeof localFile.arrayBuffer === 'function'
          ? { kind: 'file', file: localFile, name: localFile.name, path: localPath }
          : (localPath ? { kind: 'path', path: localPath, name: info.fileName } : null);
        if (localPath.indexOf('/') > 0) info.modeLabel = 'Fichier local · ' + localPath;
        else if (localPath || !player.lastLocalFileName) info.modeLabel = 'Fichier local';
        else info.modeLabel = 'Fichier local (' + player.lastLocalFileName + ')';
      }
    } else if (videoId && state.sourceKind[deck] === 'soundcloud') {
      const knownSc = state.videoInfo[deck];
      info.sourceKind = 'soundcloud';
      info.provider = 'soundcloud';
      if (knownSc?.id === videoId) Object.assign(info, knownSc);
      info.provider = 'soundcloud';
    } else if (videoId) {
      info.sourceKind = 'youtube';
      info.provider = 'youtube';
      var known = state.videoInfo[deck];
      if (!known || known.id !== videoId) known = {};
      var cached = PipedStreams && PipedStreams.getCachedStream(videoId);
      if (!isDj && player && typeof player.getVideoData === 'function') {
        var data = player.getVideoData();
        // Juste après loadVideoById, YouTube peut encore renvoyer l'ancienne vidéo.
        if (data && data.video_id === videoId && data.title) {
          known = state.videoInfo[deck] = Object.assign({}, known, {
            id: videoId, title: data.title, uploader: data.author || known.uploader,
          });
        }
      }
      info.title = known.title || (cached && cached.title) || '';
      info.uploader = known.uploader || (cached && cached.uploader) || '';
      ['description', 'views', 'uploadDate', 'uploadDateLabel', 'url'].forEach(function (key) {
        if (known[key] !== undefined && known[key] !== null) info[key] = known[key];
        else if (cached && cached[key] !== undefined) info[key] = cached[key];
      });
      info.thumbnailUrl = (cached && cached.thumbnailUrl) || known.thumbnailUrl || thumbnailForVideoId(videoId);
      if (!isDj && !known.title && !(cached && cached.title)) fetchIFrameVideoInfo(deck, videoId);
    }

    DeckTransport.setNowPlaying(deck, info.id && !info.title
      ? Object.assign({}, info, { title: 'Titre indisponible' }) : info);
    // Surligne dans la playlist la ligne qui est chargée sur cette voie.
    if (window.QueuePanel && typeof window.QueuePanel.setNowPlaying === 'function') {
      var kind = state.sourceKind[deck];
      var track = null;
      if (kind === 'local') {
        var localPath = (player && player.lastLocalPath) || state.localQueuePaths[deck] || '';
        if (localPath) track = { src: 'local', path: localPath };
      } else if (videoId) {
        track = { src: kind === 'soundcloud' ? 'sc' : 'yt', id: videoId };
      }
      window.QueuePanel.setNowPlaying(deck, track);
    }
    // Synchronise le bouton "Save local" (local-save.js) avec l'état du deck
    if (window.LocalSave && typeof window.LocalSave.updateSaveButtonState === 'function') {
      window.LocalSave.updateSaveButtonState(deck, info);
    }
    if (window.IdentifySong && typeof window.IdentifySong.syncDeck === 'function') {
      window.IdentifySong.syncDeck(deck);
    }
  }

  window.updateNowPlaying = updateNowPlaying;

  // Met à jour le bouton mute/unmute selon state.muted[deck]
  function updateMuteButtonUI(deck) {
    var btn = document.querySelector('.deck-mute-btn[data-deck="' + deck + '"]');
    if (!btn) return;
    var label = btn.querySelector('.deck-mute-label');
    var icon = btn.querySelector('.deck-mute-icon');
    if (state.muted[deck]) {
      btn.setAttribute('aria-pressed', 'false');
      if (icon) icon.textContent = '🔇';
      if (label && window.I18n) window.I18n.bindText(label, 'deck.muteEnable');
    } else {
      btn.setAttribute('aria-pressed', 'true');
      if (icon) icon.textContent = '🔊';
      if (label && window.I18n) window.I18n.bindText(label, 'deck.muteEnabled');
    }
  }

  // Applique l'état mute/unmute sur le lecteur + bouton
  function setDeckMuted(deck, muted) {
    var player = state.players[deck];
    state.muted[deck] = muted;
    if (player && state.ready[deck]) {
      if (muted) {
        player.mute();
      } else {
        player.unMute();
        Mixer.applyVolumes();
      }
    }
    updateMuteButtonUI(deck);
  }

  // ===== Persistance =====

  // Sauvegarde le dernier videoId chargé pour une voie
  function persistVideoId(deck, videoId) {
    const key = (deck === 'A') ? CFG.STORAGE_KEYS.LAST_VIDEO_A : CFG.STORAGE_KEYS.LAST_VIDEO_B;
    if (videoId) lsSet(key, videoId);
    else lsRemove(key);
  }

  // Lit le dernier videoId persisté pour une voie (ou '' si absent)
  function getPersistedVideoId(deck) {
    const key = (deck === 'A') ? CFG.STORAGE_KEYS.LAST_VIDEO_A : CFG.STORAGE_KEYS.LAST_VIDEO_B;
    var stored = lsGet(key, '');
    // Nettoie les anciennes valeurs issues du parsing permissif des requêtes
    // (ex. « africando » enregistré comme videoId).
    var validId = SEARCH && typeof SEARCH.extractVideoId === 'function'
      ? SEARCH.extractVideoId(stored)
      : null;
    // Défense supplémentaire contre les anciennes valeurs corrompues
    // (ex. la requête "groundation" enregistrée comme videoId).
    if (validId && /^[a-z]+$/.test(validId)) validId = null;
    if (validId) return validId;
    if (stored) lsRemove(key);
    return '';
  }

  // Mode de lecture persisté ('auto' | 'piped' | 'iframe'), défaut CFG.PLAYER_MODE_DEFAULT
  // - IFrame : retire l'iframe et recrée le div placeholder.
  function hideGlobalError() {
    var banner = document.getElementById('api-error-banner');
    if (banner) banner.hidden = true;
  }

  // ===== Sélection depuis recherche =====

  // Appelé par search.js quand l'utilisateur choisit un résultat
  function onSearchSelect(deck, videoId, info, cueOpts) {
    const source = info?.provider === 'soundcloud' ? 'soundcloud' : 'youtube';
    // Mode « message DJ » : la piste se charge en PAUSE, positionnée au cue.
    // L'utilisateur lance la lecture lui-même.
    const cueAt = cueOpts && Number.isFinite(Number(cueOpts.cueAt)) ? Math.max(0, Number(cueOpts.cueAt)) : null;
    if (cueAt !== null) {
      state.pendingCue[deck] = { videoId: videoId || '', source: source, cueAt: cueAt };
    } else {
      state.pendingCue[deck] = null;
    }
    window.DeckMode.rememberCurrent(deck);
    window.DeckMode.clearReplacement(deck);
    state.videoIds[deck] = videoId || '';
    state.sourceKind[deck] = source;
    state.localFiles[deck] = null;
    state.localQueuePaths[deck] = '';
    state.videoInfo[deck] = info ? Object.assign({ id: videoId }, info) : null;
    if (DeckTransport) DeckTransport.clearDownloadStatus(deck);
    updateNowPlaying(deck);
    window.MessageSend.syncSendButton(deck);
    if (source === 'youtube') persistVideoId(deck, videoId);

    // Marque le résultat comme "en cours" dans la grille (si elle est affichée)
    const search = state.searches[deck];
    if (search && typeof search.markActive === 'function') {
      search.markActive(source === 'soundcloud' ? '' : videoId);
    }

    const player = state.players[deck];
    if (!player) return;

    if (!state.ready[deck] && state.backendMode[deck] === 'iframe') {
      state.pendingVideoId[deck] = videoId;
      return;
    }

    // En mode Piped, loadVideoById ne joue pas auto (pendingPlay). On
    // demande explicitement la lecture à la prochaine frame "canplay" via
    // le mécanisme prévu par audio-player (_pendingPlayRequested). En mode
    // IFrame, loadVideoById joue nativement.
    state.backendMode[deck] = state.playerType[deck] = (state.backendMode[deck] || state.playerType[deck]);
    if (cueAt !== null) {
      // Chargement SANS lecture : cueVideoById ne joue pas, et on désarme le
      // drapeau d'autoplay que loadVideoById consommerait.
      if (player && '_pendingPlayRequested' in player) player._pendingPlayRequested = false;
      if (player && typeof player.cueVideoById === 'function') {
        player.cueVideoById(state.resolvedMode === 'soundcloud' ? info?.url || videoId : videoId, source);
      } else {
        player.loadVideoById(state.resolvedMode === 'soundcloud' ? info?.url || videoId : videoId, source);
      }
    } else if (player && state.backendMode[deck] === 'piped' && '_pendingPlayRequested' in player) {
      player._pendingPlayRequested = true;
    }
    if (cueAt === null) {
      player.loadVideoById(state.resolvedMode === 'soundcloud' ? info?.url || videoId : videoId, source);
    }

    // Réinitialise la détection BPM de la voie : le morceau change, les
    // beats accumulés ne sont plus pertinents. On repart en 'detecting'.
    if (BPMDetector && state.resolvedMode === 'piped') {
      BPMDetector.reset(deck);
      BPMDetector.start(deck);
    }

    // Scratch (phase 11) : le buffer décodé correspond à l'ancien morceau →
    // on l'invalide. Il sera re-décodé paresseusement au prochain engage.
    if (state.resolvedMode === 'piped') invalidateScratchBuffer(deck);

    // Cue/loop (phase 10) : les marqueurs de boucle et le cue point sont
    // liés à l'ancien morceau (positions en secondes dans ce morceau) → on
    // les efface pour éviter un seek vers une position sans sens dans le
    // nouveau morceau. La surveillance des loops est stoppée si plus aucune
    // voie n'a de boucle active.
    state.cue[deck] = null;
    window.DeckDj.persistCuePoint(deck, null);
    state.loopIn[deck] = null;
    state.loopOut[deck] = null;
    state.loopActive[deck] = false;
    state.stopAt[deck] = null;
    window.DeckDj.persistLoopMarker(deck, 'in', null);
    window.DeckDj.persistLoopMarker(deck, 'out', null);
    window.DeckDj.updateCueLoopUI(deck);
    if (!state.loopActive.A && !state.loopActive.B) window.DeckDj.stopLoopWatch();

    // Le widget SoundCloud conserve le mute jusqu'au geste dédié.
    if (state.resolvedMode !== 'soundcloud') setDeckMuted(deck, false);

    hidePlaceholder(deck);
    clearDeckError(deck);

  }

  // ===== Bouton mute/unmute par voie =====

  function wireMuteButton(deck) {
    const btn = document.querySelector('.deck-mute-btn[data-deck="' + deck + '"]');
    if (!btn) return;

    btn.addEventListener('click', function () {
      const player = state.players[deck];
      if (!player || !state.ready[deck]) return;
      setDeckMuted(deck, !state.muted[deck]);
    });
  }


  // ===== UI de transport par voie (deck-controls.js) =====
  //
  // Rattache la barre de transport (play/pause + seek + temps) et le bloc
  // now-playing du deck. Les accesseurs getPlayer/getReady lisent l'état
  // courant (le wrapper change à chaque bascule de mode), donc la même
  // instance de contrôleur reste valide en Piped comme en IFrame.
  function wireDeckTransport(deck) {
    if (!DeckTransport) return;
    DeckTransport.bind(deck, {
      getPlayer: function () { return state.players[deck]; },
      getReady: function () { return !!state.ready[deck]; },
    });
  }


  // Formate des secondes en "M:SS" (réutilise DeckTransport si dispo).
  function formatTime(sec) {
    if (DeckTransport && typeof DeckTransport.fmtTime === 'function') {
      return DeckTransport.fmtTime(sec);
    }
    var s = Number(sec) || 0;
    var m = Math.floor(s / 60);
    var ss = Math.floor(s % 60);
    return m + ':' + String(ss).padStart(2, '0');
  }

  // ===== Recherche par voie =====

  function wireSearch(deck) {
    const search = SEARCH.create(deck, {
      onSelect: function (videoId, info) {
        onSearchSelect(deck, videoId, info);
      },
      onError: function () { /* déjà affichée dans le panneau */ },
    });
    state.searches[deck] = search;

    // Restaurer la dernière requête dans le champ (sans relancer la recherche)
    const key = (deck === 'A') ? CFG.STORAGE_KEYS.LAST_QUERY_A : CFG.STORAGE_KEYS.LAST_QUERY_B;
    try {
      const last = localStorage.getItem(key);
      const input = document.querySelector('.search-input[data-deck="' + deck + '"]');
      if (last && input) input.value = last;
    } catch (e) { /* ignore */ }
  }

  // ===== Messages DJ inter-fenêtres (réception) =====
  //
  // Le serveur tient une file FIFO : seul le plus ancien message est prenable
  // (cf. server/messages.js). Le clic charge la piste EN PAUSE au cue imposé,
  // consomme le message, et la tête suivante devient active partout.

  function initQueuePanel() {
    var QP = window.QueuePanel;
    if (!QP) return;
    QP.init({
      onCountChange: function () {
        if (window.MessageSend) window.MessageSend.renderBars();
      },
      onPlayItem: function (item) { return playQueueItem(item); },
    });
  }

  function loadQueueItemOnDeck(deck, item) {
    if (!item || item.src !== 'local') {
      window.MessageSend.applyToDeck(deck, window.MessageSend.queueTopToMessage(item));
      return Promise.resolve(true);
    }
    var FL = window.FolderLibrary;
    var ML = window.MusicLibrary;
    // Le backend sert déjà les MP3 du dossier : ne pas redemander au navigateur
    // l'accès au dossier (invite « Voir et modifier vos fichiers »).
    var serverReady = !!(ML && typeof ML.available === 'function' && ML.available());
    var resolveFile = FL && typeof FL.resolve === 'function'
      ? Promise.resolve(FL.ensureAccess ? FL.ensureAccess({ allowPrompt: !serverReady }) : true).then(function () { return FL.resolve(item.path); })
      : Promise.resolve(null);
    return resolveFile.then(function (file) {
      if (file && window.YTMixerApp && typeof window.YTMixerApp.loadQueuedLocalFile === 'function') {
        return window.YTMixerApp.loadQueuedLocalFile(deck, file, item.path, item.cueAt);
      }
      if (ML && ML.available() && window.YTMixerApp && typeof window.YTMixerApp.loadLocalUrl === 'function') {
        return ML.playableUrl(item.path).then(function (url) {
          return window.LocalAPI.fetch(url, { method: 'HEAD' }).then(function (res) {
            if (!res.ok) {
              var name = ML.folderName && ML.folderName();
              var err = new Error(res.status === 404
                ? 'Fichier absent de ' + (name || 'la bibliothèque locale') + '. Associez le dossier de la playlist.'
                : 'Vérification du fichier local impossible (HTTP ' + res.status + ').');
              if (res.status === 404) err.code = 'library-no-file';
              throw err;
            }
            return window.YTMixerApp.loadLocalUrl(deck, url, String(item.path || '').split('/').pop());
          });
        }).then(function () {
          var player = state.players[deck];
          if (player && player.pauseVideo) player.pauseVideo();
          if (Number(item.cueAt) > 0 && player && player.seekTo) player.seekTo(Number(item.cueAt));
          return true;
        });
      }
      throw new Error('Fichier local introuvable ou accès au fichier refusé.');
    });
  }

  function otherDeck(deck) { return deck === 'A' ? 'B' : 'A'; }

  function chooseQueuePlayHandoff() {
    var M = window.PlaylistMix;
    var status = M && typeof M.status === 'function' ? M.status() : null;
    // Mix en cours : on ne le désarme pas (§28.14). La voie libre est prêtée
    // pour le morceau demandé, puis `adopt()` fait suivre la tête de liste.
    if (status && status.running && M && typeof M.handoff === 'function') {
      var handoff = M.handoff();
      if (handoff) return handoff;
    }
    var playing = ['A', 'B'].filter(function (deck) {
      var player = state.players[deck];
      if (!player || typeof player.getPlayerState !== 'function') return false;
      var playerState = player.getPlayerState();
      return playerState === STATE.PLAYING || playerState === STATE.BUFFERING;
    });
    var from = null;
    if (playing.length === 1) from = playing[0];
    else if (playing.length > 1) {
      var slider = document.getElementById('crossfade');
      from = Number(slider && slider.value) >= 50 ? 'B' : 'A';
    }
    return {
      from: from,
      to: from ? otherDeck(from) : 'A',
      fadeSec: M && typeof M.getFadeSec === 'function' ? M.getFadeSec() : 4,
      fading: false,
    };
  }

  function fadeCrossfaderToDeck(deck, seconds, generation) {
    var target = deck === 'B' ? 1 : 0;
    var targetPercent = target * 100;
    var duration = Math.max(0, Number(seconds) || 0);
    if (state.resolvedMode === 'piped' && AudioEngine && typeof AudioEngine.rampCrossfade === 'function') {
      AudioEngine.rampCrossfade(target, duration);
      if (Mixer && typeof Mixer.setCrossfade === 'function') Mixer.setCrossfade(targetPercent, { apply: false });
      return new Promise(function (resolve) {
        window.setTimeout(function () { resolve(generation === manualQueuePlayGeneration); }, duration * 1000);
      });
    }
    var slider = document.getElementById('crossfade');
    var from = Math.max(0, Math.min(100, Number(slider && slider.value) || 0));
    var steps = Math.max(1, Math.ceil(duration * 25));
    var step = 0;
    return new Promise(function (resolve) {
      (function tick() {
        if (generation !== manualQueuePlayGeneration) return resolve(false);
        step += 1;
        var value = from + (targetPercent - from) * Math.min(1, step / steps);
        if (Mixer && typeof Mixer.setCrossfade === 'function') Mixer.setCrossfade(value);
        if (step >= steps) return resolve(true);
        window.setTimeout(tick, duration * 1000 / steps);
      })();
    });
  }

  function playQueueItem(item) {
    if (!item) return Promise.resolve(false);
    var generation = ++manualQueuePlayGeneration;
    var handoff = chooseQueuePlayHandoff();
    var from = handoff.from;
    var deck = handoff.to;
    var fadeSec = Math.max(0, Number(handoff.fadeSec) || 4);
    if (from) state.stopAt[from] = null;

    // Unlock DSP in the click stack before directory access or source loading awaits.
    var unlock = state.resolvedMode === 'piped' || item.src === 'local'
      ? (AudioEngine && typeof AudioEngine.resume === 'function' ? AudioEngine.resume() : Promise.resolve())
      : Promise.resolve();
    if (handoff.fading && from && AudioEngine && typeof AudioEngine.rampCrossfade === 'function') {
      var sourceP = from === 'B' ? 1 : 0;
      AudioEngine.rampCrossfade(sourceP, 0.12);
      if (Mixer && typeof Mixer.setCrossfade === 'function') Mixer.setCrossfade(sourceP * 100, { apply: false });
    } else if (!from && Mixer && typeof Mixer.setCrossfade === 'function') {
      Mixer.setCrossfade(deck === 'B' ? 100 : 0);
    }

    state.stopAt[deck] = null;
    state.playbackErrors[deck] = null;
    return Promise.resolve(unlock)
      .then(function () { return loadQueueItemOnDeck(deck, item); })
      .then(function (loaded) {
        if (!loaded) throw new Error('La piste n’a pas pu être chargée.');
        var player = state.players[deck];
        if (!player || typeof player.playVideo !== 'function') throw new Error('Lecteur indisponible.');
        var cueStart = Number(item.cueAt) || 0;
        var cueEnd = Number(item.cueEndAt) || 0;
        state.stopAt[deck] = cueEnd > cueStart ? cueEnd : null;
        if (state.stopAt[deck]) startStopAtWatch();
        // On demande la lecture sans attendre qu'elle démarre : un échec est
        // signalé par onError (bandeau de la voie), jamais par un blocage.
        return Promise.resolve(player.playVideo()).catch(function (err) {
          if (generation === manualQueuePlayGeneration) {
            showDeckError(deck, (err && err.message) || 'La piste ne démarre pas.');
          }
          return false;
        });
      })
      .then(function () {
        if (generation !== manualQueuePlayGeneration) return false;
        if (!from) return true;
        return fadeCrossfaderToDeck(deck, fadeSec, generation).then(function (faded) {
          if (faded && generation === manualQueuePlayGeneration) {
            var outgoing = state.players[from];
            if (outgoing && typeof outgoing.pauseVideo === 'function') outgoing.pauseVideo();
            var playlistMix = window.PlaylistMix;
            if (handoff.keepMix && playlistMix && typeof playlistMix.adopt === 'function') {
              // Le mix n'a jamais été arrêté : la tête de liste suit le morceau
              // demandé et l'enchaînement reprend au suivant.
              if (playlistMix.adopt(item, deck)) return true;
            }
            if (playlistMix && typeof playlistMix.resumeFrom === 'function') {
              return Promise.resolve(playlistMix.resumeFrom(item, deck)).then(function (status) {
                if (!status) throw new Error('Le mix automatique n’a pas pu reprendre après cette piste.');
                return true;
              });
            }
          }
          return faded;
        });
      })
      .catch(function (err) {
        // Le chargement manuel a échoué : le mix reprend son cours au lieu de
        // rester figé sur une prise de main qui n'aboutira jamais.
        var mixModule = window.PlaylistMix;
        if (mixModule && typeof mixModule.release === 'function') mixModule.release();
        if (generation === manualQueuePlayGeneration) {
          showDeckError(deck, (err && err.message) || 'Impossible de lire cette piste de la playlist.');
          var FL = window.FolderLibrary;
          if (item.src === 'local' && !(FL && typeof FL.hasFolder === 'function' && FL.hasFolder())
            && window.QueuePanel && typeof window.QueuePanel.showFolderAssociation === 'function') {
            window.QueuePanel.showFolderAssociation();
          }
        }
        throw err;
      });
  }

  // ===== Cue de fin (playlist) — pause automatique =====
  // Une seule boucle pour les deux voies, démarrée à la demande et arrêtée dès
  // qu'aucune borne ne reste. `getPlayerState() === 1` = PLAYING.
  var stopAtRafId = null;

  function stopAtTick() {
    stopAtRafId = null;
    ['A', 'B'].forEach(function (deck) {
      var at = state.stopAt[deck];
      if (!at) return;
      var player = state.players[deck];
      if (!player || typeof player.getCurrentTime !== 'function') return;
      if (typeof player.getPlayerState === 'function' && player.getPlayerState() !== 1) return;
      if (Number(player.getCurrentTime()) >= at) {
        state.stopAt[deck] = null;
        if (typeof player.pauseVideo === 'function') player.pauseVideo();
      }
    });
    if (state.stopAt.A || state.stopAt.B) stopAtRafId = window.requestAnimationFrame(stopAtTick);
  }

  function startStopAtWatch() {
    if (stopAtRafId) return;
    stopAtRafId = window.requestAnimationFrame(stopAtTick);
  }

  // ===== Messages DJ — envoi depuis un deck =====
  function loadVoiceOverEnabled() {
    try {
      var v = localStorage.getItem(CFG.STORAGE_KEYS.VOICEOVER_ENABLED);
      if (v !== null) return v === '1' || v === 'true';
    } catch (e) { /* ignore */ }
    return false;
  }

  // Lit la balance musique ↔ micro depuis localStorage (défaut 50).
  function loadVoiceOverBalance() {
    try {
      var v = localStorage.getItem(CFG.STORAGE_KEYS.VOICEOVER_BALANCE);
      if (v !== null) {
        var n = parseInt(v, 10);
        if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
      }
    } catch (e) { /* ignore */ }
    return 50;
  }

  function saveVoiceOverEnabled(enabled) {
    try {
      localStorage.setItem(CFG.STORAGE_KEYS.VOICEOVER_ENABLED, enabled ? '1' : '0');
    } catch (e) { /* ignore */ }
  }

  function saveVoiceOverBalance(balance) {
    try {
      localStorage.setItem(CFG.STORAGE_KEYS.VOICEOVER_BALANCE, String(balance));
    } catch (e) { /* ignore */ }
  }

  function loadVoiceOverEffect() {
    try {
      var v = localStorage.getItem(CFG.STORAGE_KEYS.VOICEOVER_EFFECT);
      if (v && ['off', 'pitch', 'distortion', 'both'].indexOf(v) !== -1) return v;
    } catch (e) { /* ignore */ }
    return 'off';
  }
  function saveVoiceOverEffect(mode) {
    try { localStorage.setItem(CFG.STORAGE_KEYS.VOICEOVER_EFFECT, mode); } catch (e) { /* */ }
  }
  function loadVoiceOverPitch() {
    try {
      var v = parseInt(localStorage.getItem(CFG.STORAGE_KEYS.VOICEOVER_PITCH), 10);
      if (Number.isFinite(v) && v >= -12 && v <= 12) return v;
    } catch (e) { /* */ }
    return 0;
  }
  function saveVoiceOverPitch(semi) {
    try { localStorage.setItem(CFG.STORAGE_KEYS.VOICEOVER_PITCH, String(semi)); } catch (e) { /* */ }
  }
  function loadVoiceOverDistortion() {
    try {
      var v = parseInt(localStorage.getItem(CFG.STORAGE_KEYS.VOICEOVER_DISTORTION), 10);
      if (Number.isFinite(v) && v >= 0 && v <= 100) return v;
    } catch (e) { /* */ }
    return 50;
  }
  function saveVoiceOverDistortion(pct) {
    try { localStorage.setItem(CFG.STORAGE_KEYS.VOICEOVER_DISTORTION, String(pct)); } catch (e) { /* */ }
  }

  // Toggle ON/OFF + branchement des listeners (geste utilisateur → getUserMedia).
  function initVoiceOver() {
    var btn = document.getElementById('voiceover-toggle');
    var slider = document.getElementById('voiceover-fade');
    var effectSel = document.getElementById('voiceover-effect');
    var pitchSlider = document.getElementById('voiceover-pitch');
    var distSlider = document.getElementById('voiceover-dist');
    if (!btn || !slider) return;

    // Charge l'état persisté et l'applique au moteur.
    var balance = loadVoiceOverBalance();
    slider.value = balance;
    var effect = loadVoiceOverEffect();
    var pitchVal = loadVoiceOverPitch();
    var distVal = loadVoiceOverDistortion();
    if (effectSel) effectSel.value = effect;
    if (pitchSlider) pitchSlider.value = pitchVal;
    if (distSlider) distSlider.value = distVal;
    if (window.AudioEngine) {
      if (AudioEngine.setVoiceOverBalance) AudioEngine.setVoiceOverBalance(balance);
      if (AudioEngine.setVoiceEffect) AudioEngine.setVoiceEffect(effect);
      if (AudioEngine.setVoicePitch) AudioEngine.setVoicePitch(pitchVal);
      if (AudioEngine.setVoiceDistortion) AudioEngine.setVoiceDistortion(distVal / 100);
    }

    // Visibilité conditionnelle des paramètres avancés selon le mode.
    function updateFxVisibility() {
      var mode = effectSel ? effectSel.value : 'off';
      if (pitchSlider) pitchSlider.hidden = !(mode === 'pitch' || mode === 'both');
      if (distSlider) distSlider.hidden = !(mode === 'distortion' || mode === 'both');
    }
    updateFxVisibility();

    btn.addEventListener('click', function () {
      if (!window.AudioEngine) return;
      var willEnable = !AudioEngine.isVoiceOverActive();
      if (willEnable) {
        btn.setAttribute('aria-pressed', 'true');
        slider.hidden = false;
        if (effectSel) effectSel.hidden = false;
        updateFxVisibility();
        saveVoiceOverEnabled(true);
        AudioEngine.startVoiceOver().catch(function (err) {
          // Rollback UI si l'utilisateur refuse le micro.
          btn.setAttribute('aria-pressed', 'false');
          slider.hidden = true;
          if (effectSel) effectSel.hidden = true;
          if (pitchSlider) pitchSlider.hidden = true;
          if (distSlider) distSlider.hidden = true;
          saveVoiceOverEnabled(false);
          showGlobalError(err && err.message ? err.message : 'Accès micro indisponible');
        });
      } else {
        btn.setAttribute('aria-pressed', 'false');
        slider.hidden = true;
        if (effectSel) effectSel.hidden = true;
        if (pitchSlider) pitchSlider.hidden = true;
        if (distSlider) distSlider.hidden = true;
        saveVoiceOverEnabled(false);
        AudioEngine.stopVoiceOver();
      }
    });

    slider.addEventListener('input', function () {
      var v = parseInt(slider.value, 10);
      if (!Number.isFinite(v)) return;
      saveVoiceOverBalance(v);
      if (window.AudioEngine && AudioEngine.setVoiceOverBalance) {
        AudioEngine.setVoiceOverBalance(v);
      }
    });

    if (effectSel) {
      effectSel.addEventListener('change', function () {
        var mode = effectSel.value;
        saveVoiceOverEffect(mode);
        if (window.AudioEngine && AudioEngine.setVoiceEffect) {
          AudioEngine.setVoiceEffect(mode);
        }
        updateFxVisibility();
      });
    }
    if (pitchSlider) {
      pitchSlider.addEventListener('input', function () {
        var v = parseInt(pitchSlider.value, 10);
        if (!Number.isFinite(v)) return;
        saveVoiceOverPitch(v);
        if (window.AudioEngine && AudioEngine.setVoicePitch) {
          AudioEngine.setVoicePitch(v);
        }
      });
    }
    if (distSlider) {
      distSlider.addEventListener('input', function () {
        var v = parseInt(distSlider.value, 10);
        if (!Number.isFinite(v)) return;
        saveVoiceOverDistortion(v);
        if (window.AudioEngine && AudioEngine.setVoiceDistortion) {
          AudioEngine.setVoiceDistortion(v / 100);
        }
      });
    }

    // Au boot, on ne ré-active PAS automatiquement le micro (il faut un geste
    // utilisateur pour getUserMedia). On mémorise juste l'intention.
    slider.hidden = true;
    if (effectSel) effectSel.hidden = true;
    if (pitchSlider) pitchSlider.hidden = true;
    if (distSlider) distSlider.hidden = true;
    btn.setAttribute('aria-pressed', 'false');
  }

  // Coupe le micro quand on quitte le mode DJ : en IFrame la musique ne passe
  // pas par le graphe Web Audio, le voice-over n'aurait plus rien à mixer
  // (les contrôles sont de toute façon masqués par CSS en mode IFrame).
  function stopVoiceOverForMode() {
    if (window.AudioEngine && AudioEngine.isVoiceOverActive && AudioEngine.isVoiceOverActive()) {
      try { AudioEngine.stopVoiceOver(); } catch (e) { /* ignore */ }
    }
    ['voiceover-fade', 'voiceover-effect', 'voiceover-pitch', 'voiceover-dist'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.hidden = true;
    });
    var btn = document.getElementById('voiceover-toggle');
    if (btn) btn.setAttribute('aria-pressed', 'false');
  }

  // ===== Bootstrap =====

  async function init() {
    if (window.I18n) await window.I18n.init();
    wireMuteButton('A');
    wireMuteButton('B');
    // Reflète l'état mute par défaut (non muté) sur les boutons au démarrage.
    updateMuteButtonUI('A');
    updateMuteButtonUI('B');
    wireDeckTransport('A');
    wireDeckTransport('B');
    window.DeckDj.init({ lsGet: lsGet, lsSet: lsSet, lsRemove: lsRemove });
    wireSearch('A');
    wireSearch('B');
    // Barres de voie + fenêtre « + ajout » (js/message-send.js). Avant la popup
    // playlist : elle redessine les barres quand son compte change.
    window.MessageSend.init({
      formatTime: formatTime,
      showDeckError: showDeckError,
      onSearchSelect: onSearchSelect,
      clearCueReadyBanner: clearCueReadyBanner,
      startStopAtWatch: startStopAtWatch,
      loadQueueItemOnDeck: loadQueueItemOnDeck,
    });
    initQueuePanel();
    // Fenêtre Paramètres + réglages de crossfade (js/settings-modal.js).
    // `syncSettingsModeSelect` reste ici : elle est appelée à l'ouverture de la
    // fenêtre et appartient au mode de lecture.
    window.SettingsModal.init({ syncModeSelect: window.DeckMode.syncSettingsSelect });
    initVoiceOver();
    // Scratch : activé au boot uniquement si le mode résolu est Piped.

    // Modes de lecture + cycle de vie des lecteurs (js/deck-mode.js).
    // Les helpers UI et la persistance restent ici jusqu'aux étapes 4 et 5.
    window.DeckMode.init({
      decks: decks,
      showDeckError: showDeckError,
      clearDeckError: clearDeckError,
      hidePlaceholder: hidePlaceholder,
      updateNowPlaying: updateNowPlaying,
      updateMuteButtonUI: updateMuteButtonUI,
      showCueReadyBanner: showCueReadyBanner,
      clearCueReadyBanner: clearCueReadyBanner,
      updateCueLoopUI: window.DeckDj.updateCueLoopUI,
      restoreDeckDj: window.DeckDj.restoreDeckDj,
      attachDeckVisualizer: attachDeckVisualizer,
      showGlobalError: showGlobalError,
      hideGlobalError: hideGlobalError,
      startVisualizers: startVisualizers,
      stopVisualizers: stopVisualizers,
      startBpmDetection: window.DeckDj.startBpmDetection,
      stopBpmDetection: window.DeckDj.stopBpmDetection,
      initScratch: initScratch,
      teardownScratch: teardownScratch,
      stopVoiceOverForMode: stopVoiceOverForMode,
      startLoopWatch: window.DeckDj.startLoopWatch,
      stopLoopWatch: window.DeckDj.stopLoopWatch,
      byId: byId,
      lsGet: lsGet,
      lsSet: lsSet,
      lsRemove: lsRemove,
    });

    // L'API IFrame est chargée en arrière-plan (utile si l'utilisateur
    // bascule en IFrame, ou si le mode résolu est IFrame).
    window.YTWrapper.init(function (apiErrorMessage) {
      if (state.resolvedMode === 'iframe') showGlobalError(apiErrorMessage);
    });

    // Lecture du mode persisté + résolution.
    state.playerMode = window.DeckMode.loadMode();
    const health = await (window.LocalAPI?.getHealth?.() || Promise.resolve(null));
    state.soundCloudAvailable = !!health?.dependencies?.ytDlp;
    state.soundCloudPreviewBatch = health?.capabilities?.scPreviewBatch || 0;
    state.audioAvailable = !!health?.capabilities?.audio;
    var resolved = state.playerMode;
    if (resolved === 'soundcloud' && !state.soundCloudAvailable) resolved = 'iframe';

    if (resolved === 'auto') {
      state.pipedAvailable = state.audioAvailable || !!(CFG.PIPED_INSTANCES && CFG.PIPED_INSTANCES.length);
      resolved = state.audioAvailable ? 'piped' : 'iframe';
    } else if (resolved === 'piped') {
      // Mode Piped forcé : si Piped n'est pas reachable au boot, repli IFrame.
      const pr = await window.DeckMode.probe();
      state.pipedAvailable = pr.reachable;
      if (!pr.reachable) {
        showGlobalError('Mode DJ demandé mais instances indisponibles : passage en YT IFrame.');
        resolved = 'iframe';
      }
    } else {
      // Mode IFrame forcé : on sonde Piped en arrière-plan pour mettre à jour
      // l'état du bouton (sans bloquer le démarrage).
      window.DeckMode.probe().then(function (pr) {
        state.pipedAvailable = pr.reachable;
        window.DeckMode.updateButton();
      });
    }

    state.resolvedMode = resolved;
    window.DeckMode.applyBodyClass(resolved);
    Mixer.setMode(resolved === 'piped' ? 'piped' : 'iframe');
    Mixer.init(state.players);

    // Restaurer les derniers videoIds depuis localStorage, fallback sur les vidéos de test
      const demo = new URLSearchParams(window.location.search).get('demo') === '1';
      const videoIdA = getPersistedVideoId('A') || (demo ? CFG.TEST_VIDEO_A : '');
      const videoIdB = getPersistedVideoId('B') || (demo ? CFG.TEST_VIDEO_B : '');
    decks.forEach((deck, i) => {
      const id = i === 0 ? videoIdA : videoIdB;
      if (id) window.DeckMode.seedLastTrack('youtube', deck, { source: 'youtube', videoId: id, currentTime: 0, wasPlaying: false });
      if (resolved === 'soundcloud') {
        state.sourceKind[deck] = 'soundcloud';
        state.muted[deck] = true;
        updateMuteButtonUI(deck);
      }
      window.DeckMode.createDeckPlayer(deck, resolved === 'soundcloud' ? '' : id);
    });
    window.DeckMode.updateSearchCatalogs();

    window.DeckMode.updateButton();
    window.DeckMode.syncSettingsSelect();

    // Démarre la boucle de rafraîchissement de la barre de transport (seek +
    // temps) une fois que les joueurs existent. wireDeckTransport a déjà
    // rattaché les contrôleurs ci-dessus.
    if (DeckTransport) DeckTransport.start();

    // Visualiseurs : démarrés en mode Piped (les canvas sont masqués en IFrame).
    if (state.resolvedMode === 'piped') { startVisualizers(); window.DeckDj.startBpmDetection(); initScratch(); }

    // Recalcule les backing stores des canvas au redimensionnement de fenêtre.
    window.addEventListener('resize', function () {
      if (Visualizer) Visualizer.resizeAll();
    });
  }

  // Exposer pour debug console
  window.state = state;
  // Exposé pour que bpm-detector.js puisse reporter le pitch résultant d'un
  // sync BPM vers le slider de l'UI (applyPitch est défini dans la closure).
  async function loadLocalFileOnDeck(deck, file, fileHandle) {
    if (state.resolvedMode !== 'piped') {
      const switched = await window.DeckMode.switchTo('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = state.players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    window.DeckMode.rememberCurrent(deck);
    state.sourceKind[deck] = 'local';
    state.videoIds[deck] = '';
    state.videoInfo[deck] = null;
    state.localFiles[deck] = file;
    state.localQueuePaths[deck] = '';
    const result = await player.loadLocalFile(file);
    const FL = window.FolderLibrary;
    if (FL && typeof FL.registerPickedFile === 'function') {
      state.localQueuePaths[deck] = await FL.registerPickedFile(fileHandle || null, file) || '';
    }
    updateNowPlaying(deck);
    return result;
  }

  // Charge une piste locale servie par le backend (`/api/library/file`) : le
  // lecteur accepte une URL directe (streaming + Range, pas de copie mémoire).
  async function loadLocalUrlOnDeck(deck, url, name) {
    if (state.resolvedMode !== 'piped') {
      const switched = await window.DeckMode.switchTo('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = state.players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    window.DeckMode.rememberCurrent(deck);
    state.sourceKind[deck] = 'local';
    state.videoIds[deck] = '';
    state.videoInfo[deck] = null;
    // Le mix vérifie que la voie joue toujours la bonne entrée via ce nom.
    state.localFiles[deck] = { name: name || String(url || '').split('/').pop() };
    state.localQueuePaths[deck] = '';
    const result = await player.loadLocalFile(url);
    updateNowPlaying(deck);
    return result;
  }

  // Charge une entrée locale de la playlist en pause, en conservant son chemin
  // persistant (ne pas la convertir en URL/ID YouTube).
  async function loadQueuedLocalFileOnDeck(deck, file, path, cueAt) {
    if (state.resolvedMode !== 'piped') {
      const switched = await window.DeckMode.switchTo('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = state.players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    window.DeckMode.rememberCurrent(deck);
    state.sourceKind[deck] = 'local';
    state.videoIds[deck] = '';
    state.videoInfo[deck] = null;
    state.localFiles[deck] = file;
    state.localQueuePaths[deck] = path;
    await player.loadLocalFile(file);
    if (typeof player.pauseVideo === 'function') player.pauseVideo();
    if (Number(cueAt) > 0 && typeof player.seekTo === 'function') player.seekTo(Number(cueAt));
    updateNowPlaying(deck);
    return true;
  }

  // Charge une piste en PAUSE au cue, sur le chemin déjà utilisé par les
  // messages DJ (pendingCue one-shot, pas pendingRestore). Utilisé par le mix
  // de playlist pour précharger la piste suivante sur l'autre voie.
  function cueTrackOnDeck(deck, track, cueAt) {
    if (!track) return Promise.resolve(false);
    window.MessageSend.applyToDeck(deck, {
      track: track,
      cueAt: Math.max(0, Number(cueAt) || 0),
      cueEndAt: 0, // le mix gère ses propres bornes, pas state.stopAt
    });
    return Promise.resolve(true);
  }

  window.YTMixerApp = {
    applyPitch: function (deck, value) { window.DeckDj.applyPitch(deck, value); },
    loadLocalFile: loadLocalFileOnDeck,
    loadLocalUrl: loadLocalUrlOnDeck,
    loadQueuedLocalFile: loadQueuedLocalFileOnDeck,
    playQueueItem: playQueueItem,
    switchResolvedMode: function (target, options) { return window.DeckMode.switchTo(target, options); },
    cueTrack: cueTrackOnDeck,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
