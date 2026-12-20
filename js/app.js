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
  const modeLabels = { iframe: 'YouTube', soundcloud: 'SoundCloud', piped: 'DJ' };
  const modeMemory = {
    last: { youtube: {}, soundcloud: {} }, dj: {}, replacements: {},
  };
  const playerEpoch = { A: 0, B: 0 };
  let switching = false;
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

  // ===== Détection BPM & affichage (phase 9) =====
  //
  // Le BPMDetector échantillonne les AnalyserNode à ~50 ms. On démarre/
  // arrête la détection en même temps que les visualiseurs (mode Piped
  // uniquement — en IFrame il n'y a pas d'AnalyserNode).
  // Une boucle requestAnimationFrame légère (throttlée ~10 Hz) rafraîchit
  // les badges BPM par voie : on affiche le BPM effectif (tenant compte du
  // pitch courant) plutôt que le BPM brut, pour que l'utilisateur voie le
  // tempo réel de sortie.
  function startBpmDetection() {
    if (!BPMDetector) return;
    ['A', 'B'].forEach(function (deck) {
      BPMDetector.reset(deck);
      BPMDetector.start(deck);
    });
    startBpmDisplayLoop();
  }

  function stopBpmDetection() {
    if (!BPMDetector) return;
    BPMDetector.stopAll();
    stopBpmDisplayLoop();
    // Remet les badges à l'état inactif (pas de calcul en cours).
    ['A', 'B'].forEach(function (deck) {
      var badge = document.querySelector('.dj-bpm[data-deck="' + deck + '"]');
      if (badge) badge.setAttribute('data-bpm-state', 'idle');
      var el = badge ? badge.querySelector('.dj-bpm-value') : null;
      if (el) el.textContent = '—';
    });
  }

  function startBpmDisplayLoop() {
    if (state.bpmRafId) return;
    var last = 0;
    var INTERVAL = 250; // ~4 Hz : plus réactif pendant la phase d'estimation
    function loop(t) {
      state.bpmRafId = requestAnimationFrame(loop);
      if (t - last < INTERVAL) return;
      last = t;
      ['A', 'B'].forEach(function (deck) {
        var el = document.querySelector('.dj-bpm[data-deck="' + deck + '"] .dj-bpm-value');
        if (!el) return;
        if (!BPMDetector) return;
        var st = BPMDetector.getState(deck);
        var badge = el.parentElement;
        if (badge) badge.setAttribute('data-bpm-state', st);

        if (st === 'locked') {
          // BPM verrouillé (vert) : on ne met à jour le chiffre QUE s'il a
          // vraiment changé (> 3 % OU > 1 BPM absolu pour suivre le pitch).
          // Sinon on garde le chiffre affiché tel quel — le compteur ne
          // clignote pas.
          var changed = BPMDetector.getEffectiveBPMIfChanged(deck);
          if (changed !== null) {
            el.textContent = changed + ' BPM';
          }
        } else if (st === 'estimating') {
          // BPM provisoire (orange) : on affiche la valeur provisoire dès
          // qu'elle est dispo. On utilise le BPM provisoire EFFECTIF (tenant
          // compte du pitch) pour rester cohérent avec l'état 'locked'.
          var prov = (typeof BPMDetector.getProvisionalBPMEffective === 'function')
            ? BPMDetector.getProvisionalBPMEffective(deck)
            : BPMDetector.getProvisionalBPM(deck);
          if (prov > 0) {
            el.textContent = prov + ' BPM';
          }
        } else {
          // idle / detecting : pas encore de valeur. On garde le texte
          // courant (reset garde l'ancienne valeur en grisé) ou '—'.
          if (!el.textContent || el.textContent === '—' || /BPM$/.test(el.textContent) === false) {
            el.textContent = '—';
          }
        }
      });
    }
    state.bpmRafId = requestAnimationFrame(loop);
  }

  function stopBpmDisplayLoop() {
    if (state.bpmRafId) {
      cancelAnimationFrame(state.bpmRafId);
      state.bpmRafId = null;
    }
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

  // Bouton SYNC BPM (beatmatch B→A) dans la barre de mixage.
  // Ajuste le playbackRate de B pour matcher le BPM de A (±8 %). Affiche
  // un retour statut dans la zone sync-ba (réutilise le statut du sync
  // positionnel, sans ajouter de nouveau bloc DOM).
  function wireSyncBpmButton() {
    var btn = document.getElementById('sync-bpm');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (!BPMDetector) return;
      var res = BPMDetector.syncBtoA();
      // Reflète le pitch résultant sur le slider PITCH de B (si sync ok).
      if (res.ok && AudioEngine && typeof AudioEngine.getPitch === 'function') {
        var pitchPct = AudioEngine.getPitch('B');
        applyPitch('B', pitchPct);
        persistPitch('B', pitchPct);
      }
      // Retour visuel : on clignote le bouton brièvement + message.
      btn.classList.toggle('is-error', !res.ok);
      btn.classList.add('is-pulsing');
      setTimeout(function () { btn.classList.remove('is-pulsing'); }, 500);
      var statusEl = document.getElementById('sync-status');
      if (statusEl) {
        statusEl.textContent = res.message || (res.ok ? 'Sync BPM OK' : 'Sync BPM impossible');
        statusEl.hidden = false;
        clearTimeout(statusEl._t);
        statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
      }
    });
    // Create reset buttons if they don't exist
    var resetBtnA = document.querySelector('.deck[data-deck="A"] .dj-bpm .dj-reset');
    if (!resetBtnA) {
      resetBtnA = document.createElement('button');
      resetBtnA.className = 'dj-reset';
      resetBtnA.textContent = '↺';
      if (window.I18n) window.I18n.bindAttribute(resetBtnA, 'title', 'tooltips.dj.recalculateBpm');
      resetBtnA.style.marginLeft = '5px';
      resetBtnA.addEventListener('click', function () {
        if (!BPMDetector) return;
        BPMDetector.reset('A');
        BPMDetector.start('A');
        var statusEl = document.getElementById('sync-status');
        if (statusEl) {
          statusEl.textContent = 'Recalcul du BPM en cours...';
          statusEl.hidden = false;
          clearTimeout(statusEl._t);
          statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
        }
      });
      var bpmContainerA = document.querySelector('.deck[data-deck="A"] .dj-bpm');
      if (bpmContainerA) {
        bpmContainerA.appendChild(resetBtnA);
      }
    }
    
    var resetBtnB = document.querySelector('.deck[data-deck="B"] .dj-bpm .dj-reset');
    if (!resetBtnB) {
      resetBtnB = document.createElement('button');
      resetBtnB.className = 'dj-reset';
      resetBtnB.textContent = '↺';
      if (window.I18n) window.I18n.bindAttribute(resetBtnB, 'title', 'tooltips.dj.recalculateBpm');
      resetBtnB.style.marginLeft = '5px';
      resetBtnB.addEventListener('click', function () {
        if (!BPMDetector) return;
        BPMDetector.reset('B');
        BPMDetector.start('B');
        var statusEl = document.getElementById('sync-status');
        if (statusEl) {
          statusEl.textContent = 'Recalcul du BPM en cours...';
          statusEl.hidden = false;
          clearTimeout(statusEl._t);
          statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
        }
      });
      var bpmContainerB = document.querySelector('.deck[data-deck="B"] .dj-bpm');
      if (bpmContainerB) {
        bpmContainerB.appendChild(resetBtnB);
      }
    }
    
    // Function to update reset button visibility based on BPM state
    function updateResetButtonVisibility(deck) {
      var bpmValueDiv = document.querySelector('.deck[data-deck="' + deck + '"] .dj-bpm-value');
      var resetBtn = document.querySelector('.deck[data-deck="' + deck + '"] .dj-bpm .dj-reset');
      if (bpmValueDiv && resetBtn) {
        var bpmValue = bpmValueDiv.textContent.trim();
        // Show button only when BPM is stable (not calculating or '--')
        if (bpmValue && bpmValue !== '--' && bpmValue !== 'Calcul...') {
          resetBtn.style.display = 'inline-block';
          // Add green color to indicate BPM is stable
          bpmValueDiv.style.color = '#4CAF50';
        } else {
          resetBtn.style.display = 'none';
          bpmValueDiv.style.color = '';
        }
      }
    }
    
    // Initial visibility check - hide buttons initially
    var resetBtnA = document.querySelector('.deck[data-deck="A"] .dj-bpm .dj-reset');
    var resetBtnB = document.querySelector('.deck[data-deck="B"] .dj-bpm .dj-reset');
    if (resetBtnA) resetBtnA.style.display = 'none';
    if (resetBtnB) resetBtnB.style.display = 'none';
    
    // Update button visibility when BPM changes
    if (BPMDetector) {
      BPMDetector.onBPMUpdate = function(deck) {
        updateResetButtonVisibility(deck);
      };
    }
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
    syncMessageSendButton(deck);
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
    try {
      if (videoId) localStorage.setItem(key, videoId);
      else localStorage.removeItem(key);
    } catch (e) { /* ignore */ }
  }

  // Lit le dernier videoId persisté pour une voie (ou '' si absent)
  function getPersistedVideoId(deck) {
    const key = (deck === 'A') ? CFG.STORAGE_KEYS.LAST_VIDEO_A : CFG.STORAGE_KEYS.LAST_VIDEO_B;
    try {
      var stored = localStorage.getItem(key) || '';
      // Nettoie les anciennes valeurs issues du parsing permissif des requêtes
      // (ex. « africando » enregistré comme videoId).
      var validId = SEARCH && typeof SEARCH.extractVideoId === 'function'
        ? SEARCH.extractVideoId(stored)
        : null;
      // Défense supplémentaire contre les anciennes valeurs corrompues
      // (ex. la requête "groundation" enregistrée comme videoId).
      if (validId && /^[a-z]+$/.test(validId)) validId = null;
      if (validId) return validId;
      if (stored) localStorage.removeItem(key);
    } catch (e) { /* ignore */ }
    return '';
  }

  // Mode de lecture persisté ('auto' | 'piped' | 'iframe'), défaut CFG.PLAYER_MODE_DEFAULT
  function loadPlayerMode() {
    try {
      var m = localStorage.getItem(CFG.STORAGE_KEYS.PLAYER_MODE);
      if (m === 'auto' || Object.hasOwn(modeLabels, m)) return m;
    } catch (e) { /* ignore */ }
    return CFG.PLAYER_MODE_DEFAULT || 'auto';
  }

  function persistPlayerMode(mode) {
    try { localStorage.setItem(CFG.STORAGE_KEYS.PLAYER_MODE, mode); } catch (e) { /* ignore */ }
  }

  // ===== Mode de lecture (dual mode) =====

  // Teste l'état de Piped au démarrage. On distingue deux notions :
  //   - reachable : l'instance répond (elle est vivante). Un 500 anti-bot
  //     ("Sign in to confirm you're not a bot") compte comme reachable —
  //     l'instance est UP, c'est juste la vidéo de test que YouTube bloque.
  //   - playable : la vidéo de test renvoie réellement des flux.
  // Le bouton de bascule n'est verrouillé que si Piped n'est PAS reachable.
  // Le mode 'auto' démarre en Piped si playable, sinon en IFrame (sûr).
  function probePiped() {
    if (!PipedStreams) return Promise.resolve({ reachable: false, playable: false });
    var localHealth = (window.LocalAPI && window.LocalAPI.getHealth)
      ? window.LocalAPI.getHealth()
      : Promise.resolve({ ok: false, ready: false, capabilities: { audio: false } });
    return localHealth.then(function (health) {
      state.audioAvailable = !!(health && health.capabilities && health.capabilities.audio);
      if (state.audioAvailable) return { reachable: true, playable: true, local: true };
      // Le probe public est volontairement explicite; il n'est plus utilisé au boot auto.
      return PipedStreams.fetchStreamInfo(CFG.TEST_VIDEO_A).then(function (entry) {
        return { reachable: true, playable: !!(entry && entry.bestAudio), local: false };
      }).catch(function (err) {
        if (err && err.isAntiBot) return { reachable: true, playable: false, local: false };
        return { reachable: false, playable: false, local: false };
      });
    });
  }

  // Applique la classe de mode sur <body> (hooks CSS pour l'UI DJ future).
  function applyModeBodyClass(mode) {
    document.body.classList.toggle('mode-piped', mode === 'piped');
    document.body.classList.toggle('mode-iframe', mode !== 'piped');
    document.body.classList.toggle('mode-soundcloud', mode === 'soundcloud');
  }

  // Met à jour le bouton global de bascule (libellé + état désactivé).
  // Désactivé quand on est en IFrame ET que Piped est injoignable (bascule
  // impossible vers Piped). En Piped, on peut toujours revenir en IFrame.
  function updateModeButton() {
    var btn = document.getElementById('player-mode-btn');
    if (!btn) return;
    btn.textContent = modeLabels[state.resolvedMode] + ' ▾';
    document.querySelectorAll('#player-mode-menu [data-mode]').forEach(function (item) {
      item.setAttribute('aria-checked', String(item.dataset.mode === state.resolvedMode));
      if (item.dataset.mode === 'soundcloud') item.hidden = !state.soundCloudAvailable;
    });
  }

  // Synchronise le <select> de la modal Paramètres avec l'état courant.
  function syncSettingsModeSelect() {
    var sel = document.getElementById('player-mode-select');
    if (sel) {
      const soundcloud = sel.querySelector('option[value="soundcloud"]');
      if (soundcloud) soundcloud.hidden = soundcloud.disabled = !state.soundCloudAvailable;
      sel.value = state.playerMode === 'soundcloud' && !state.soundCloudAvailable ? state.resolvedMode : state.playerMode;
    }
  }

  // ===== Alerte fallback Piped → IFrame =====

  function showPipedFallbackAlert() {
    // Ne s'affiche qu'en mode Piped (sinon on est déjà en IFrame).
    if (state.resolvedMode !== 'piped') return;
    var el = document.getElementById('piped-fallback-alert');
    if (el) el.hidden = false;
  }

  function hidePipedFallbackAlert() {
    var el = document.getElementById('piped-fallback-alert');
    if (el) el.hidden = true;
  }

  // ===== Câblage des contrôles de mode =====

  function wireModeButton() {
    var btn = document.getElementById('player-mode-btn');
    const menu = document.getElementById('player-mode-menu');
    if (!btn || !menu) return;
    const items = () => Array.from(menu.querySelectorAll('button:not([hidden])'));
    function close(focus) {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      if (focus) btn.focus();
    }
    function open(last) {
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      const choices = items();
      (last ? choices.at(-1) : choices.find(i => i.dataset.mode === state.resolvedMode) || choices[0])?.focus();
    }
    btn.addEventListener('click', () => { if (menu.hidden) open(false); else close(false); });
    btn.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); open(event.key === 'ArrowUp'); }
    });
    menu.addEventListener('keydown', event => {
      if (event.key === 'Tab') { close(true); return; }
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Escape') { event.stopPropagation(); close(true); return; }
      const choices = items();
      const at = choices.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
        : (at + (event.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length;
      choices[next]?.focus();
    });
    document.addEventListener('pointerdown', event => {
      if (!menu.hidden && !menu.contains(event.target) && !btn.contains(event.target)) close(false);
    });
    menu.addEventListener('click', async function (event) {
      const target = event.target.closest('[data-mode]')?.dataset.mode;
      if (!target) return;
      close(true);
      if (await switchResolvedMode(target)) { state.playerMode = target; persistPlayerMode(target); }
      syncSettingsModeSelect();
    });
  }

  function wireSettingsModeSelect() {
    var sel = document.getElementById('player-mode-select');
    var status = document.getElementById('player-mode-status');
    if (!sel) return;

    function showStatus(key, ok, params) {
      if (!status) return;
      if (!key) {
        status.textContent = '';
        status.removeAttribute('data-i18n');
        status.removeAttribute('data-i18n-text-params');
        status.className = 'modal-status';
        status.hidden = true;
        return;
      }
      if (window.I18n) window.I18n.bindText(status, key, params);
      status.className = 'modal-status ' + (ok ? 'modal-status-ok' : 'modal-status-err');
      status.hidden = false;
    }

    sel.addEventListener('change', function () {
      var m = sel.value;
      showStatus('', true);
      if (m === 'auto') {
        // 'auto' n'est atteignable que depuis ce menu : on persiste et on
        // résout maintenant (Piped si dispo, sinon IFrame).
        state.playerMode = 'auto';
        persistPlayerMode('auto');
        showStatus('settings.mode.detecting', true);
        probePiped().then(function (pr) {
          state.pipedAvailable = pr.reachable;
          updateModeButton();
          switchResolvedMode(pr.playable ? 'piped' : 'iframe').then(function () {
            showStatus(pr.playable ? 'settings.mode.autoDjAvailable' : 'settings.mode.autoDjUnavailable', pr.reachable);
          });
        });
      } else {
        switchResolvedMode(m).then(function (ok) {
          if (ok) {
            state.playerMode = m;
            persistPlayerMode(m);
            showStatus('settings.mode.enabled', true, { mode: modeLabels[m] });
          } else {
            showStatus('settings.mode.switchFailed', false);
          }
          syncSettingsModeSelect();
        });
      }
    });
  }

  function wireFallbackAlert() {
    var switchBtn = document.getElementById('pfa-switch');
    var dismissBtn = document.getElementById('pfa-dismiss');
    if (switchBtn) {
      switchBtn.addEventListener('click', function () {
        hidePipedFallbackAlert();
        switchResolvedMode('iframe').then(function (ok) {
          if (ok) { state.playerMode = 'iframe'; persistPlayerMode('iframe'); }
          syncSettingsModeSelect();
        });
      });
    }
    if (dismissBtn) {
      dismissBtn.addEventListener('click', function () { hidePipedFallbackAlert(); });
    }
  }

  // ===== Création / destruction des lecteurs =====

  // Reconstruit le <div id="player-X"> (YT.Player remplace ce div par un
  // iframe ; avant de recréer un lecteur IFrame, il faut remettre le div).
  function resetPlayerDiv(deck) {
    var id = 'player-' + deck;
    var existing = document.getElementById(id);
    var container = document.querySelector('.deck[data-deck="' + deck + '"] .deck-player');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    if (container) {
      var div = document.createElement('div');
      div.id = id;
      container.appendChild(div);
    }
  }

  // Masque le démontage/remontage du lecteur pendant un changement de moteur.
  // L'iframe vidéo disparaît forcément à la bascule (le mode DJ est audio seul),
  // mais l'utilisateur ne doit pas voir un cadre vide : un voile sombre couvre
  // la zone le temps que le nouveau lecteur soit monté.
  var switchingTimers = { A: null, B: null };

  function setDeckSwitching(deck, on, label) {
    var container = document.querySelector('.deck[data-deck="' + deck + '"] .deck-player');
    if (!container) return;
    if (switchingTimers[deck]) {
      clearTimeout(switchingTimers[deck]);
      switchingTimers[deck] = null;
    }
    if (on) {
      container.setAttribute('data-switching-label', label || 'Changement de moteur…');
      container.classList.add('is-switching');
      return;
    }
    // On laisse le nouveau lecteur s'installer avant de retirer le voile.
    switchingTimers[deck] = setTimeout(function () {
      switchingTimers[deck] = null;
      container.classList.remove('is-switching');
      container.removeAttribute('data-switching-label');
    }, 600);
  }

  // Détruit proprement le lecteur d'une voie (audio Piped ou iframe YouTube).
  // - Piped : déconnecte la chaîne Web Audio + retire l'élément <audio>.
  // - IFrame : retire l'iframe et recrée le div placeholder.
  function teardownPlayer(deck) {
    playerEpoch[deck] += 1;
    var p = state.players[deck];
    if (p) {
      try { if (typeof p.pauseVideo === 'function') p.pauseVideo(); } catch (e) {}
    }
    var backend = state.backendMode[deck] || state.playerType[deck];
    if (backend === 'piped') {
      if (AudioEngine && AudioEngine.hasDeck(deck)) AudioEngine.destroyDeckChain(deck);
      if (p && typeof p.dispose === 'function') { try { p.dispose(); } catch (e) {} }
      else if (p && typeof p._getAudioElement === 'function') {
        var audio = p._getAudioElement();
        if (audio && audio.parentNode) audio.parentNode.removeChild(audio);
      }
    } else {
      // Détruit l'iframe et ses callbacks avant de recréer le conteneur.
      if (p && typeof p.dispose === 'function') p.dispose();
      resetPlayerDiv(deck);
    }
    if (DeckTransport) DeckTransport.clearDownloadStatus(deck);
    state.players[deck] = null;
    state.ready[deck] = false;
    state.pendingVideoId[deck] = '';
    state.sourceKind[deck] = 'youtube';
  }

  // Crée le lecteur d'une voie selon le mode résolu. `restore` (optionnel)
  // permet de reprendre lecture + position après une bascule de mode :
  //   { videoId, currentTime, wasPlaying }
  function createDeckPlayer(deck, videoId, restore) {
    // restore (optionnel) : reprise ONE-SHOT après une bascule de mode. On
    // l'isole dans pendingRestore car l'<audio> Piped réémet onReady à chaque
    // canplay (changement de vidéo) — il ne faut pas réappliquer la position
    // d'origine sur une vidéo nouvellement sélectionnée.
    var pendingRestore = restore
      ? { ...restore }
      : null;
    const playerElId = 'player-' + deck;
    const backend = state.resolvedMode;
    const usePiped = backend === 'piped';
    const useSoundCloud = backend === 'soundcloud';
    const epoch = ++playerEpoch[deck];
    state.backendMode[deck] = backend;
    state.playerType[deck] = state.backendMode[deck];
    state.videoIds[deck] = videoId || '';

    // Callbacks communs aux deux backends (interface unifiée).
    const callbacks = {
      onReady: function () {
        if (epoch !== playerEpoch[deck]) return;
        state.ready[deck] = true;
        state.playbackErrors[deck] = null;
        state.backendMode[deck] = backend;
        state.playerType[deck] = state.backendMode[deck];
        const player = state.players[deck];
        if (state.pendingVideoId[deck] && player) {
          var pendingId = state.pendingVideoId[deck];
          state.pendingVideoId[deck] = '';
          if (typeof player.loadVideoById === 'function') player.loadVideoById(pendingId);
        }
        // Ré-appliquer l'état mute courant (préservé au-delà du wrapper).
        if (state.muted[deck]) {
          if (player && typeof player.mute === 'function') player.mute();
        } else if (player && typeof player.unMute === 'function') {
          player.unMute();
        }
        Mixer.applyVolumes();
        hidePlaceholder(deck);
        clearDeckError(deck);
        if (state.sourceKind[deck] === 'soundcloud') state.searches[deck]?.markActive?.(state.videoIds[deck]);
        updateNowPlaying(deck);
        // Ré-applique les réglages DJ persistés (EQ + filtre) sur la chaîne
        // (re)créée — les nœuds Web Audio sont neufs, ils repartent à 0.
        restoreDeckDj(deck);
        // (Re)branche le visualiseur de la voie sur son nouvel AnalyserNode.
        attachDeckVisualizer(deck);
        // Cue imposé par un message DJ : appliqué une seule fois, et seulement
        // si la piste courante est toujours celle du message.
        if (state.pendingCue[deck] && player) {
          var pc = state.pendingCue[deck];
          if (pc.videoId === state.videoIds[deck] && pc.source === state.sourceKind[deck]) {
            state.pendingCue[deck] = null;
            if (typeof player.seekTo === 'function') player.seekTo(pc.cueAt);
            showCueReadyBanner(deck, pc.cueAt);
          }
        }
        // Reprise one-shot après bascule : restaurer position + lecture, une
        // seule fois (pendingRestore est immédiatement consommé).
        if (pendingRestore) {
          var r = pendingRestore;
          pendingRestore = null;
          const sameTrack = r.videoId === state.videoIds[deck] && r.source === state.sourceKind[deck]
            && (!r.file || r.file === state.localFiles[deck]);
          if (sameTrack && r.currentTime && player && typeof player.seekTo === 'function') {
            player.seekTo(r.currentTime);
          }
          if (sameTrack && r.wasPlaying && player && typeof player.playVideo === 'function') {
            player.playVideo();
          }
        }
      },
      onStateChange: function (evt) {
        if (epoch !== playerEpoch[deck]) return;
        // Notifie l'UI de transport (icône play/pause + spinner de buffering).
        // On force toujours la mise à jour (même si l'état n'a pas changé)
        // pour resynchroniser l'icône après un échec de play() optimiste.
        if (DeckTransport) DeckTransport.onStateChange(deck, evt && evt.data);
        // Lecture démarrée : le bandeau « prêt au cue » a rempli son rôle.
        if (evt && evt.data === STATE.PLAYING) clearCueReadyBanner(deck);
        if (!usePiped && evt && [STATE.CUED, STATE.PLAYING, STATE.PAUSED].includes(evt.data)) {
          updateNowPlaying(deck);
        }
        // Scratch (phase 11) : on précharge SYSTÉMATIQUEMENT le buffer PCM en
        // mémoire dès que le morceau est exploitable (CUED = chargé/ready) ou
        // lancé (PLAYING). Plus on déclenche tôt, plus le buffer est prêt au
        // moment du clic platine → engage instantané, plus de "Chargement…".
        // precache() est idempotent : ne fait rien si déjà prêt ou en cours.
        if (state.resolvedMode === 'piped' && Scratch
          && evt && (evt.data === STATE.CUED || evt.data === STATE.PLAYING)) {
          try { Scratch.precache(deck); } catch (e) { /* silencieux */ }
        }
      },
      onError: function (err) {
        if (epoch !== playerEpoch[deck]) return;
        state.playbackErrors[deck] = err || new Error('Erreur de lecture.');
        // En mode Piped, une erreur de lecture non récupérable (URL expirée,
        // instances down, CORS) dégrade le mixage : on propose le fallback
        // global vers IFrame (jamais de mode hybride laissé en place).
        if (backend === 'piped' && state.sourceKind[deck] === 'soundcloud' && err?.code === 'preview-only') {
          state.searches[deck]?.markPreviewOnly(state.videoIds[deck]);
        }
        if (state.resolvedMode === 'piped' && state.sourceKind[deck] === 'youtube') showPipedFallbackAlert();
        showDeckError(deck, (err && err.message) || 'Erreur de lecture.');
      },
    };

    if (usePiped) {
      // Lecteur audio Piped + chaîne Web Audio (createDeckChain appelé dedans).
      state.players[deck] = AudioPlayer.createAudioPlayer(deck, callbacks);
      // createAudioPlayer ne charge pas la vidéo lui-même → on le fait ici.
      if (restore?.file) {
        Promise.resolve(state.players[deck].loadLocalFile(restore.file)).catch(callbacks.onError);
      } else if (videoId) {
        const player = state.players[deck];
        if (restore) player.cueVideoById(videoId, state.sourceKind[deck]);
        else player.loadVideoById(videoId, state.sourceKind[deck]);
      }
    } else if (useSoundCloud) {
      state.players[deck] = window.SCWrapper.createPlayer(playerElId, Object.assign({
        color: deck === 'A' ? '#3b82f6' : '#ec4899',
      }, callbacks));
      if (videoId) state.players[deck].cueVideoById(state.videoInfo[deck]?.url || videoId);
    } else {
      // Lecteur IFrame YouTube (le constructeur cue la videoId fournie).
      state.players[deck] = window.YTWrapper.createPlayer(playerElId, Object.assign(
        { videoId: videoId || '' },
        callbacks
      ));
    }
  }

  // Bascule les DEUX decks vers `target` ('piped' | 'iframe') en préservant
  // vidéo + position + lecture. Aucun mode hybride : les deux decks suivent.
  // Retourne true si la bascule a réussi, false si elle a été abandonnée
  // (Piped injoignable → on reste en IFrame avec un message clair).
  function updateSearchCatalogs(provenance) {
    const mode = state.resolvedMode;
    const toggle = mode === 'piped' && state.audioAvailable && state.soundCloudAvailable;
    const allows = source => source === 'soundcloud' ? mode === 'soundcloud' || toggle : mode !== 'soundcloud';
    decks.forEach(deck => {
      const source = mode === 'soundcloud' || (toggle && (state.sourceKind[deck] === 'soundcloud'
        || ((!state.videoIds[deck] || state.sourceKind[deck] === 'local') && provenance === 'soundcloud'))) ? 'soundcloud' : 'youtube';
      state.searches[deck]?.setCatalog?.(source, toggle, allows, state.soundCloudPreviewBatch);
    });
  }

  function captureDeck(deck) {
    const p = state.players[deck];
    const source = state.sourceKind[deck];
    const videoId = state.videoIds[deck] || '';
    const file = source === 'local' ? state.localFiles[deck] : null;
    if (!videoId && !file) return null;
    let currentTime = 0;
    let wasPlaying = false;
    try {
      currentTime = p?.getCurrentTime?.() || 0;
      wasPlaying = p?.getPlayerState?.() === STATE.PLAYING;
    } catch (_) { /* Un lecteur en cours de chargement peut ne pas répondre. */ }
    return { source, videoId, file, localPath: source === 'local' ? state.localQueuePaths[deck] : '', info: state.videoInfo[deck], currentTime, wasPlaying };
  }

  function rememberTrack(deck, track) {
    if (track && modeMemory.last[track.source]) modeMemory.last[track.source][deck] = track;
  }

  async function switchResolvedMode(target, options) {
    if (switching || !Object.hasOwn(modeLabels, target)) return false;
    if (target === state.resolvedMode) return true;
    switching = true;
    try { return await doSwitchMode(target, options || {}); }
    finally { switching = false; }
  }

  async function doSwitchMode(target, options) {
    // Le mix de playlist ne survit pas à un changement de moteur : les deux
    // voies sont recréées, la courbe de fondu et les préchargements sautent.
    if (window.PlaylistMix && typeof window.PlaylistMix.isRunning === 'function'
      && window.PlaylistMix.isRunning()) {
      window.PlaylistMix.stop();
    }
    if (target === 'soundcloud' && (!state.soundCloudAvailable || !window.SCWrapper)) {
      showGlobalError('SoundCloud nécessite le serveur local avec yt-dlp.');
      return false;
    }
    const previous = state.resolvedMode;

    // Vers Piped : on vérifie d'abord que Piped est reachable (les instances
    // ont pu tomber depuis le boot). Sinon, bascule abandonnée + message.
    // Un anti-bot sur la vidéo de test ne bloque pas (l'instance est vivante ;
    // la vidéo choisie par l'utilisateur peut très bien passer).
    if (target === 'piped' && !options.localOnly) {
      var pr = await probePiped();
      state.pipedAvailable = pr.reachable;
      updateModeButton();
      if (!pr.reachable) {
        showGlobalError('Mode DJ indisponible. Le mode actuel est conservé.');
        return false;
      }
    }
    hideGlobalError();

    const snapshot = {};
    const targetTracks = {};
    const targetSource = target === 'soundcloud' ? 'soundcloud' : 'youtube';
    decks.forEach(deck => {
      const current = snapshot[deck] = captureDeck(deck);
      rememberTrack(deck, current);
      if (previous === 'piped' && (current || state.sourceKind[deck] !== 'soundcloud' || state.audioAvailable)) {
        modeMemory.dj[deck] = current;
      }
      if (target === 'piped') {
        const lastDj = modeMemory.dj[deck];
        targetTracks[deck] = current && !modeMemory.replacements[deck] ? current : lastDj || current;
        modeMemory.replacements[deck] = false;
      } else {
        const matches = current?.source === targetSource;
        const replacement = modeMemory.last[targetSource][deck];
        targetTracks[deck] = matches ? current : replacement ? { ...replacement, currentTime: 0, wasPlaying: false } : null;
        modeMemory.replacements[deck] = !matches;
      }
    });

    // Voile de transition : évite le cadre vide entre démontage et remontage.
    decks.forEach(function (deck) {
      setDeckSwitching(deck, true, 'Bascule vers ' + (modeLabels[target] || target) + '…');
    });

    // Détruit les 2 lecteurs dans l'ancien mode.
    ['A', 'B'].forEach(teardownPlayer);

    // Applique le nouveau mode (mixer + CSS + alerte).
    state.resolvedMode = target;
    Mixer.setMode(target === 'piped' ? 'piped' : 'iframe');
    applyModeBodyClass(target);
    hidePipedFallbackAlert();

    // Recrée les 2 lecteurs dans le mode cible (avec restauration).
    decks.forEach(deck => {
      const track = targetTracks[deck];
      const unavailable = track?.source === 'soundcloud' && target === 'piped' && !state.audioAvailable;
      state.sourceKind[deck] = track?.source || targetSource;
      state.videoInfo[deck] = track?.info || null;
      state.localFiles[deck] = track?.file || null;
      state.localQueuePaths[deck] = track?.localPath || '';
      if (target === 'soundcloud') { state.muted[deck] = true; updateMuteButtonUI(deck); }
      createDeckPlayer(deck, unavailable ? '' : track?.videoId, unavailable ? null : track);
      const placeholder = document.querySelector('.player-placeholder[data-deck="' + deck + '"]');
      if (placeholder && target === 'soundcloud') {
        placeholder.style.display = track ? 'none' : '';
        placeholder.textContent = 'Cherchez une piste SoundCloud ou collez son lien.';
      }
      if (unavailable) showDeckError(deck, 'Piste SoundCloud mémorisée : le serveur audio local est requis en DJ.');
      else if (!track) showDeckError(deck, 'Aucune piste dans ce mode. Choisissez un morceau.');
      else clearDeckError(deck);
    });
    updateSearchCatalogs(previous);

    updateModeButton();
    syncSettingsModeSelect();
    Mixer.applyVolumes();
    // Visualiseurs : démarrés uniquement en mode Piped (besoin d'AnalyserNode).
    if (target === 'piped') { startVisualizers(); startBpmDetection(); initScratch(); }
    else { stopVisualizers(); stopBpmDetection(); teardownScratch(); stopVoiceOverForMode(); }
    // Cue/loop (phase 10) : ne fonctionne qu'en mode Piped (loop précis sur
    // <audio>). En IFrame, on désactive toute boucle active et on arrête la
    // surveillance. Les marqueurs restent en mémoire (et localStorage) pour
    // un retour éventuel en Piped, mais ils ne sont pas appliqués.
    if (target !== 'piped') {
      state.loopActive.A = false; state.loopActive.B = false;
      updateCueLoopUI('A'); updateCueLoopUI('B');
      stopLoopWatch();
    } else {
      // Retour en Piped : on rafraîchit l'UI (marqueurs restaurés depuis le
      // localStorage). On ne réactive pas la boucle automatiquement (une
      // boucle auto-active au reload serait surprenante).
      ['A', 'B'].forEach(function (deck) { updateCueLoopUI(deck); });
      // Si une boucle était active avant la bascule IFrame, on la relance.
      if (state.loopActive.A || state.loopActive.B) startLoopWatch();
    }
    // Le badge de mode (Piped/IFrame) change immédiatement à la bascule : on
    // rafraîchit le now-playing tout de suite (les métadonnées détaillées
    // arriveront au onReady du nouveau lecteur).
    ['A', 'B'].forEach(function (deck) { updateNowPlaying(deck); });
    decks.forEach(function (deck) { setDeckSwitching(deck, false); });
    return true;
  }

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
    rememberTrack(deck, captureDeck(deck));
    modeMemory.replacements[deck] = false;
    state.videoIds[deck] = videoId || '';
    state.sourceKind[deck] = source;
    state.localFiles[deck] = null;
    state.localQueuePaths[deck] = '';
    state.videoInfo[deck] = info ? Object.assign({ id: videoId }, info) : null;
    if (DeckTransport) DeckTransport.clearDownloadStatus(deck);
    updateNowPlaying(deck);
    syncMessageSendButton(deck);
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
    persistCuePoint(deck, null);
    state.loopIn[deck] = null;
    state.loopOut[deck] = null;
    state.loopActive[deck] = false;
    state.stopAt[deck] = null;
    persistLoopMarker(deck, 'in', null);
    persistLoopMarker(deck, 'out', null);
    updateCueLoopUI(deck);
    if (!state.loopActive.A && !state.loopActive.B) stopLoopWatch();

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

  // ===== Contrôles DJ par voie (EQ 3 bandes + filtre DJ) — phase 6 =====
  //
  // Visible uniquement en mode Piped (Web Audio DSP). En IFrame, pas de DSP
  // possible → le bloc .deck-dj reste masqué (CSS body.mode-iframe).
  // On câble les faders EQ (low/mid/high, -12..+12 dB) et le knob filtre DJ
  // (-1..+1) vers AudioEngine.setEQ / setDjFilter, avec :
  //   - double-clic = reset à 0 (EQ neutre / filtre bypass)
  //   - persistance localStorage (EQ_*_A/B, DJ_FILTER_A/B)
  //   - restauration au chargement + ré-application après bascule de mode
  //     (l'AudioContext recrée les nœuds, il faut repousser les valeurs).

  var EQ_BANDS = ['low', 'mid', 'high'];

  function eqStorageKey(deck, band) {
    return CFG.STORAGE_KEYS['EQ_' + band.toUpperCase() + '_' + deck];
  }

  function djFilterStorageKey(deck) {
    return CFG.STORAGE_KEYS['DJ_FILTER_' + deck];
  }

  function pitchStorageKey(deck) {
    return CFG.STORAGE_KEYS['PITCH_' + deck];
  }

  function gainStorageKey(deck) {
    return CFG.STORAGE_KEYS['GAIN_' + deck];
  }

  // Plage du gain de voie (±dB) — source de vérité dans config.js.
  function gainRangeDb() {
    return Math.abs(Number(CFG.GAIN_RANGE_DB) || 10);
  }

  // Lit la valeur persistée d'une bande d'EQ (number, défaut 0).
  function loadEqValue(deck, band) {
    try {
      var v = localStorage.getItem(eqStorageKey(deck, band));
      if (v !== null) return parseFloat(v) || 0;
    } catch (e) { /* ignore */ }
    return 0;
  }

  function loadDjFilterValue(deck) {
    try {
      var v = localStorage.getItem(djFilterStorageKey(deck));
      if (v !== null) return (parseFloat(v) || 0) / 100; // stocké en -100..+100
    } catch (e) { /* ignore */ }
    return 0;
  }

  function loadPitchValue(deck) {
    try {
      var v = localStorage.getItem(pitchStorageKey(deck));
      if (v !== null) return parseFloat(v) || 0;
    } catch (e) { /* ignore */ }
    return 0;
  }

  // Lit le gain de voie persisté (dB, défaut 0 = neutre).
  function loadGainValue(deck) {
    try {
      var v = localStorage.getItem(gainStorageKey(deck));
      if (v !== null) return Math.max(-gainRangeDb(), Math.min(gainRangeDb(), parseFloat(v) || 0));
    } catch (e) { /* ignore */ }
    return CFG.GAIN_DEFAULT_DB || 0;
  }

  // Pousse une valeur d'EQ vers l'AudioEngine + met à jour le fader DOM + label dB.
  function applyEq(deck, band, value) {
    var fader = document.querySelector(
      '.deck-dj[data-deck="' + deck + '"] .dj-band[data-band="' + band + '"] .dj-fader');
    var valEl = document.querySelector(
      '.deck-dj[data-deck="' + deck + '"] .dj-band[data-band="' + band + '"] .dj-band-value');
    if (fader) fader.value = value;
    if (valEl) {
      var db = Number(value) || 0;
      var sign = db >= 0 ? '+' : '-';
      valEl.textContent = sign + Math.abs(db).toFixed(1) + ' dB';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setEQ(deck, band, value); } catch (e) { /* deck pas prêt */ }
    }
  }

  function applyDjFilter(deck, position) {
    var knob = document.querySelector('.deck-dj[data-deck="' + deck + '"] .dj-knob');
    var valEl = document.querySelector('.deck-dj[data-deck="' + deck + '"] .dj-filter .dj-band-value');
    if (knob) knob.value = Math.round(position * 100);
    if (valEl) {
      // Position -1..+1 → libellé lisible : LP x% (lowpass) / HP x% (highpass) / OFF (bypass).
      var pos = Number(position) || 0;
      if (pos < -0.005) valEl.textContent = 'LP ' + Math.round(-pos * 100) + '%';
      else if (pos > 0.005) valEl.textContent = 'HP ' + Math.round(pos * 100) + '%';
      else valEl.textContent = 'OFF';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setDjFilter(deck, position); } catch (e) { /* deck pas prêt */ }
    }
  }

  // Pousse le gain de voie (dB) vers l'AudioEngine + met à jour fader + label.
  function applyGain(deck, value) {
    var root = document.querySelector('.deck-dj[data-deck="' + deck + '"]');
    var fader = root ? root.querySelector('.dj-gain-fader') : null;
    var valEl = root ? root.querySelector('.dj-gain-value') : null;
    var db = Number(value) || 0;
    if (fader) fader.value = db;
    if (valEl) {
      var sign = db >= 0 ? '+' : '-';
      valEl.textContent = sign + Math.abs(db).toFixed(1) + ' dB';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setDeckTrim(deck, db); } catch (e) { /* deck pas prêt */ }
    }
  }

  // Pousse la valeur de pitch vers l'AudioEngine + met à jour fader + affichage.
  // L'ajustement de tempo ne fonctionne qu'en mode Piped (playbackRate <audio>).
  // En mode IFrame, l'<iframe> YouTube n'expose pas playbackRate → no-op.
  function applyPitch(deck, value) {
    var root = document.querySelector('.deck-dj[data-deck="' + deck + '"]');
    var fader = root ? root.querySelector('.dj-pitch-fader') : null;
    var valEl = root ? root.querySelector('.dj-pitch-value') : null;
    if (fader) fader.value = value;
    if (valEl) {
      var sign = value > 0 ? '+' : '';
      valEl.textContent = sign + value.toFixed(1) + '%';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setPitch(deck, value); } catch (e) { /* deck pas prêt */ }
    }
    // Force le rafraîchissement du badge BPM effectif : le playbackRate vient
    // de changer, on réinitialise la mémoire du dernier affichage pour que la
    // boucle d'affichage (getEffectiveBPMIfChanged) renvoie la nouvelle valeur
    // dès le prochain tick au lieu d'attendre que l'écart dépasse 3 %.
    if (BPMDetector && typeof BPMDetector.resetEffectiveDisplay === 'function') {
      try { BPMDetector.resetEffectiveDisplay(deck); } catch (e) { /* ignore */ }
    }
  }

  // Restore toutes les valeurs DJ persistées d'un deck vers l'AudioEngine.
  // Appelé après création de la chaîne (onReady) et après bascule de mode.
  function restoreDeckDj(deck) {
    EQ_BANDS.forEach(function (band) { applyEq(deck, band, loadEqValue(deck, band)); });
    applyDjFilter(deck, loadDjFilterValue(deck));
    applyPitch(deck, loadPitchValue(deck));
    applyGain(deck, loadGainValue(deck));
  }

  function persistEq(deck, band, value) {
    try { localStorage.setItem(eqStorageKey(deck, band), String(value)); } catch (e) { /* ignore */ }
  }

  function persistDjFilter(deck, position) {
    try { localStorage.setItem(djFilterStorageKey(deck), String(Math.round(position * 100))); } catch (e) { /* ignore */ }
  }

  function persistPitch(deck, value) {
    try { localStorage.setItem(pitchStorageKey(deck), String(value)); } catch (e) { /* ignore */ }
  }

  function persistGain(deck, value) {
    try { localStorage.setItem(gainStorageKey(deck), String(value)); } catch (e) { /* ignore */ }
  }

  function wireDeckDj(deck) {
    var root = document.querySelector('.deck-dj[data-deck="' + deck + '"]');
    if (!root) return;

    // --- Fader gain de voie (16.6) ---
    var gainFader = root.querySelector('.dj-gain-fader');
    if (gainFader) {
      var gainRange = gainRangeDb();
      gainFader.min = String(-gainRange);
      gainFader.max = String(gainRange);
      gainFader.value = loadGainValue(deck);
      gainFader.addEventListener('input', function () {
        var v = parseFloat(gainFader.value) || 0;
        applyGain(deck, v);
        persistGain(deck, v);
      });
      // Double-clic = reset à 0 dB (neutre)
      gainFader.addEventListener('dblclick', function () {
        gainFader.value = 0;
        applyGain(deck, 0);
        persistGain(deck, 0);
      });
    }

    // --- Faders EQ ---
    EQ_BANDS.forEach(function (band) {
      var fader = root.querySelector('.dj-band[data-band="' + band + '"] .dj-fader');
      if (!fader) return;
      // Valeur initiale depuis le localStorage (cohérence au reload).
      fader.value = loadEqValue(deck, band);

      fader.addEventListener('input', function () {
        var v = parseFloat(fader.value) || 0;
        applyEq(deck, band, v);
        persistEq(deck, band, v);
      });
      // Double-clic = reset à 0 (EQ neutre)
      fader.addEventListener('dblclick', function () {
        fader.value = 0;
        applyEq(deck, band, 0);
        persistEq(deck, band, 0);
      });
    });

    // --- Knob filtre DJ ---
    var knob = root.querySelector('.dj-knob');
    if (knob) {
      knob.value = Math.round(loadDjFilterValue(deck) * 100);
      knob.addEventListener('input', function () {
        var pos = (parseFloat(knob.value) || 0) / 100;
        applyDjFilter(deck, pos);
        persistDjFilter(deck, pos);
      });
      knob.addEventListener('dblclick', function () {
        knob.value = 0;
        applyDjFilter(deck, 0);
        persistDjFilter(deck, 0);
      });
    }

    // --- Fader pitch / tempo (phase 7) ---
    // Slider vertical centré à 0. La plage min/max est pilotée par
    // config.PITCH_RANGE_PERCENT (source de vérité unique) : les attributs
    // HTML restent à -8/+8 par défaut, on les remet à jour ici au boot pour
    // que tout changement de PITCH_RANGE_PERCENT se répercute sans toucher
    // au HTML. Double-clic = reset.
    // ⚠️ Ne fonctionne qu'en mode Piped (playbackRate <audio>). En IFrame,
    // le fader reste visible dans .deck-dj (masqué en IFrame via CSS).
    var pitchFader = root.querySelector('.dj-pitch-fader');
    if (pitchFader) {
      var pitchRange = CFG.PITCH_RANGE_PERCENT || 8;
      pitchFader.min = String(-pitchRange);
      pitchFader.max = String(pitchRange);
      pitchFader.value = loadPitchValue(deck);
      pitchFader.addEventListener('input', function () {
        var v = parseFloat(pitchFader.value) || 0;
        applyPitch(deck, v);
        persistPitch(deck, v);
      });
      pitchFader.addEventListener('dblclick', function () {
        pitchFader.value = 0;
        applyPitch(deck, 0);
        persistPitch(deck, 0);
      });
    }

    // --- Boutons RAZ (reset) par slider vertical (phase 7/9) ---
    // data-reset="eq-low" | "eq-mid" | "eq-high" | "filter" | "pitch" | "gain"
    var resetBtns = root.querySelectorAll('.dj-reset[data-reset]');
    Array.prototype.forEach.call(resetBtns, function (btn) {
      btn.addEventListener('click', function () {
        var target = btn.getAttribute('data-reset');
        if (target === 'eq-low' || target === 'eq-mid' || target === 'eq-high') {
          var band = target.replace('eq-', '');
          applyEq(deck, band, 0);
          persistEq(deck, band, 0);
        } else if (target === 'filter') {
          applyDjFilter(deck, 0);
          persistDjFilter(deck, 0);
        } else if (target === 'pitch') {
          applyPitch(deck, 0);
          persistPitch(deck, 0);
        } else if (target === 'gain') {
          applyGain(deck, 0);
          persistGain(deck, 0);
        }
      });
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

  // ===== Cue points & boucles (phase 10) — mode Piped uniquement =====
  //
  // Fonctions DJ de navigation dans le morceau. Disponible uniquement en
  // mode Piped (l'IFrame ne permet pas un loop précis ni l'accès au
  // currentTime à la milliseconde). Le bloc .deck-cue-loop est masqué en
  // IFrame via CSS (body.mode-iframe).
  //
  // - CUE : bouton par voie. Premier clic = mémorise la position courante.
  //   Re-clic = seek au point mémorisé. Double-clic = play depuis le cue.
  // - LOOP IN / OUT : 2 marqueurs par voie. Quand les deux sont posés, on
  //   peut activer la boucle (bouton LOOP) : l'audio rejoue de loopIn dès
  //   qu'on atteint loopOut. Une boucle de surveillance (requestAnimationFrame)
  //   vérifie currentTime à ~60 Hz pour une transition quasi sample-accurate.
  // - Loop de N beats : 1/2/4/8 → calcule la durée d'un beat à partir du BPM
  //   détecté (BPMDetector.getBPM) et pose loopIn=position actuelle,
  //   loopOut=loopIn + N beats. Active immédiatement la boucle.
  // - Persistance : cueA/B, loopInA/OutA, loopInB/OutB en localStorage. Les
  //   marqueurs sont restaurés au démarrage mais restent inactifs tant que
  //   l'utilisateur ne relance pas la boucle (une boucle auto-active au
  //   reload serait surprenante).

  function cueStorageKey(deck) { return CFG.STORAGE_KEYS['CUE_' + deck]; }
  function loopInStorageKey(deck) { return CFG.STORAGE_KEYS['LOOP_IN_' + deck]; }
  function loopOutStorageKey(deck) { return CFG.STORAGE_KEYS['LOOP_OUT_' + deck]; }

  function loadCuePoint(deck) {
    try {
      var v = localStorage.getItem(cueStorageKey(deck));
      if (v !== null) { var f = parseFloat(v); if (isFinite(f) && f >= 0) return f; }
    } catch (e) { /* ignore */ }
    return null;
  }

  function loadLoopMarker(deck, which) {
    var key = (which === 'in') ? loopInStorageKey(deck) : loopOutStorageKey(deck);
    try {
      var v = localStorage.getItem(key);
      if (v !== null) { var f = parseFloat(v); if (isFinite(f) && f >= 0) return f; }
    } catch (e) { /* ignore */ }
    return null;
  }

  function persistCuePoint(deck, sec) {
    try {
      if (sec == null) localStorage.removeItem(cueStorageKey(deck));
      else localStorage.setItem(cueStorageKey(deck), String(sec));
    } catch (e) { /* ignore */ }
  }

  function persistLoopMarker(deck, which, sec) {
    var key = (which === 'in') ? loopInStorageKey(deck) : loopOutStorageKey(deck);
    try {
      if (sec == null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(sec));
    } catch (e) { /* ignore */ }
  }

  // Met à jour l'aspect visuel des boutons cue/loop selon l'état.
  function updateCueLoopUI(deck) {
    var root = document.querySelector('.deck-cue-loop[data-deck="' + deck + '"]');
    if (!root) return;

    var cueBtn = root.querySelector('.cl-cue');
    if (cueBtn) cueBtn.classList.toggle('is-set', state.cue[deck] != null);

    var inBtn = root.querySelector('.cl-loop-in');
    if (inBtn) inBtn.setAttribute('aria-pressed', state.loopIn[deck] != null ? 'true' : 'false');

    var outBtn = root.querySelector('.cl-loop-out');
    if (outBtn) outBtn.setAttribute('aria-pressed', state.loopOut[deck] != null ? 'true' : 'false');

    var toggleBtn = root.querySelector('.cl-loop-toggle');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-pressed', state.loopActive[deck] ? 'true' : 'false');
      // On n'active la boucle que si les deux marqueurs sont posés.
      var canLoop = (state.loopIn[deck] != null && state.loopOut[deck] != null
        && state.loopOut[deck] > state.loopIn[deck]);
      toggleBtn.disabled = !canLoop;
      toggleBtn.style.opacity = canLoop ? '1' : '0.5';
    }
  }

  // Active/désactive la boucle A↔B d'une voie. Si active, la boucle de
  // surveillance (startLoopWatch) la prend en charge.
  function setLoopActive(deck, active) {
    state.loopActive[deck] = active;
    updateCueLoopUI(deck);
    if (active) startLoopWatch();
  }

  // Efface les marqueurs de boucle ET le cue point d'une voie, puis désactive la boucle.
  function clearLoop(deck) {
    state.cue[deck] = null;
    persistCuePoint(deck, null);
    state.loopIn[deck] = null;
    state.loopOut[deck] = null;
    state.loopActive[deck] = false;
    persistLoopMarker(deck, 'in', null);
    persistLoopMarker(deck, 'out', null);
    updateCueLoopUI(deck);
  }

  // Pose un loop de N beats à partir de la position actuelle. Nécessite le
  // BPM détecté (BPMDetector.getBPM) ; si non acquis, on signale l'utilisateur.
  function setBeatLoop(deck, beats) {
    var player = state.players[deck];
    if (!player || !state.ready[deck]) return;
    var bpm = BPMDetector ? BPMDetector.getBPM(deck) : 0;
    if (!bpm) {
      // BPM non verrouillé : on tente le provisoire (moins fiable mais utile).
      if (BPMDetector && typeof BPMDetector.getProvisionalBPM === 'function') {
        bpm = BPMDetector.getProvisionalBPM(deck);
      }
    }
    if (!bpm) {
      flashLoopStatus(deck, 'BPM non détecté — impossible de calibrer la boucle.');
      return;
    }
    var beatSec = 60 / bpm;
    var pos = player.getCurrentTime() || 0;
    var loopIn = pos;
    var loopOut = Math.min(pos + beats * beatSec, player.getDuration() || Infinity);
    if (!(loopOut > loopIn)) {
      flashLoopStatus(deck, 'Impossible de définir la boucle (durée insuffisante).');
      return;
    }
    state.loopIn[deck] = loopIn;
    state.loopOut[deck] = loopOut;
    persistLoopMarker(deck, 'in', loopIn);
    persistLoopMarker(deck, 'out', loopOut);
    setLoopActive(deck, true);
    flashLoopStatus(deck, 'Boucle ' + beats + ' beat' + (beats > 1 ? 's' : '') + ' activée (' + bpm + ' BPM).');
  }

  // Affiche un message temporaire sous le bloc cue/loop (zone de statut sync
  // réutilisée si elle existe, sinon on bascule une classe sur le bloc).
  function flashLoopStatus(deck, msg) {
    var statusEl = document.getElementById('sync-status');
    if (statusEl) {
      statusEl.textContent = msg;
      statusEl.hidden = false;
      clearTimeout(statusEl._t);
      statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
    }
  }

  // Boucle de surveillance des loops (une seule rAF pour les 2 voies).
  // Vérifie currentTime à ~60 Hz ; si on atteint loopOut, on re-seek loopIn.
  function startLoopWatch() {
    if (state.loopRafId) return;
    function tick() {
      state.loopRafId = requestAnimationFrame(tick);
      ['A', 'B'].forEach(function (deck) {
        if (!state.loopActive[deck]) return;
        if (state.loopIn[deck] == null || state.loopOut[deck] == null) return;
        var player = state.players[deck];
        if (!player || !state.ready[deck]) return;
        var cur = player.getCurrentTime();
        if (!isFinite(cur)) return;
        // Si on dépasse loopOut (ou qu'on est avant loopIn après un seek
        // manuel), on reboucle vers loopIn.
        if (cur >= state.loopOut[deck] || cur < state.loopIn[deck] - 0.05) {
          if (typeof player.seekTo === 'function') {
            player.seekTo(state.loopIn[deck]);
          }
        }
      });
    }
    state.loopRafId = requestAnimationFrame(tick);
  }

  function stopLoopWatch() {
    if (state.loopRafId) {
      cancelAnimationFrame(state.loopRafId);
      state.loopRafId = null;
    }
  }

  function wireDeckCueLoop(deck) {
    var root = document.querySelector('.deck-cue-loop[data-deck="' + deck + '"]');
    if (!root) return;

    // --- Bouton CUE ---
    // Clic simple : si pas de cue → mémorise la position. Si cue existe →
    // seek au cue. Double-clic → play depuis le cue (comportement console DJ).
    var cueBtn = root.querySelector('.cl-cue');
    if (cueBtn) {
      var lastCueClick = 0;
      cueBtn.addEventListener('click', function () {
        var player = state.players[deck];
        if (!player || !state.ready[deck]) return;
        var now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        var dbl = (now - lastCueClick) < 350;
        lastCueClick = now;

        if (dbl && state.cue[deck] != null) {
          // Double-clic : play depuis le cue.
          player.seekTo(state.cue[deck]);
          if (typeof player.playVideo === 'function') player.playVideo();
          return;
        }
        if (state.cue[deck] == null) {
          // Premier posé : mémorise la position courante.
          state.cue[deck] = player.getCurrentTime() || 0;
          persistCuePoint(deck, state.cue[deck]);
          updateCueLoopUI(deck);
          flashLoopStatus(deck, 'Cue point défini à ' + formatTime(state.cue[deck]) + '.');
        } else {
          // Cue déjà posé : seek au cue.
          player.seekTo(state.cue[deck]);
        }
      });
      // Maintien long (clic droit similaire) = reset du cue. On l'obtient
      // via un bouton dédié ? Non : on garde le cue simple. Reset = double
      // clic sans cue existant → on clear.
      cueBtn.addEventListener('dblclick', function (e) {
        e.preventDefault();
        // Le dblclick natif arrive APRÈS le 2e click ; si pas de cue, on
        // n'a rien à clearer — le handler click a déjà posé le cue.
        // On ne clear donc que via le bouton LOOP CLEAR (qui clear tout).
      });
    }

    // --- LOOP IN ---
    var inBtn = root.querySelector('.cl-loop-in');
    if (inBtn) {
      inBtn.addEventListener('click', function () {
        var player = state.players[deck];
        if (!player || !state.ready[deck]) return;
        var pos = player.getCurrentTime() || 0;
        // Si loopOut existe et est avant pos → on clear loopOut (invalide).
        if (state.loopOut[deck] != null && state.loopOut[deck] <= pos) {
          state.loopOut[deck] = null;
          persistLoopMarker(deck, 'out', null);
        }
        state.loopIn[deck] = pos;
        persistLoopMarker(deck, 'in', pos);
        // Invalide la boucle active si les marqueurs ne sont plus cohérents.
        if (state.loopActive[deck] && !(state.loopOut[deck] > pos)) {
          state.loopActive[deck] = false;
        }
        updateCueLoopUI(deck);
        flashLoopStatus(deck, 'Loop In à ' + formatTime(pos) + '.');
      });
    }

    // --- LOOP OUT ---
    var outBtn = root.querySelector('.cl-loop-out');
    if (outBtn) {
      outBtn.addEventListener('click', function () {
        var player = state.players[deck];
        if (!player || !state.ready[deck]) return;
        var pos = player.getCurrentTime() || 0;
        if (state.loopIn[deck] != null && pos <= state.loopIn[deck]) {
          // loopOut avant loopIn → on clear loopIn (invalide).
          state.loopIn[deck] = null;
          persistLoopMarker(deck, 'in', null);
        }
        state.loopOut[deck] = pos;
        persistLoopMarker(deck, 'out', pos);
        if (state.loopActive[deck] && !(pos > state.loopIn[deck])) {
          state.loopActive[deck] = false;
        }
        updateCueLoopUI(deck);
        flashLoopStatus(deck, 'Loop Out à ' + formatTime(pos) + '.');
      });
    }

    // --- Loop de N beats (1/2/4/8) ---
    var beatBtns = root.querySelectorAll('.cl-beat-loop');
    Array.prototype.forEach.call(beatBtns, function (btn) {
      btn.addEventListener('click', function () {
        var beats = parseInt(btn.getAttribute('data-beats'), 10);
        if (!beats) return;
        setBeatLoop(deck, beats);
      });
    });

    // --- LOOP toggle ---
    var toggleBtn = root.querySelector('.cl-loop-toggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', function () {
        if (state.loopIn[deck] == null || state.loopOut[deck] == null) return;
        if (!(state.loopOut[deck] > state.loopIn[deck])) return;
        setLoopActive(deck, !state.loopActive[deck]);
      });
    }

    // --- LOOP CLEAR ---
    var clearBtn = root.querySelector('.cl-loop-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        clearLoop(deck);
        flashLoopStatus(deck, 'Boucle effacée.');
      });
    }

    // Restauration initiale depuis le localStorage (sans activer la boucle).
    state.cue[deck] = loadCuePoint(deck);
    state.loopIn[deck] = loadLoopMarker(deck, 'in');
    state.loopOut[deck] = loadLoopMarker(deck, 'out');
    state.loopActive[deck] = false;
    updateCueLoopUI(deck);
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
  var messageBarsRender = null;

  function initDeckMessages() {
    var DM = window.DeckMessages;
    if (!DM || !DM.isEnabled()) return;

    function renderBar(deck, head, pending) {
      var bar = document.querySelector('.deck-msg-bar[data-deck="' + deck + '"]');
      if (!bar) return;
      var btn = bar.querySelector('.deck-msg-btn');
      var titleEl = bar.querySelector('.deck-msg-title');
      var cueEl = bar.querySelector('.deck-msg-cue');
      var countEl = bar.querySelector('.deck-msg-count');
      var queueEl = bar.querySelector('.deck-queue-btn');
      var labelEl = bar.querySelector('.deck-msg-label');

      // Le bandeau suit la playlist : il montre l'entrée À VENIR (celle que
      // joueront « >> » et le mix), pas la tête figée de la file. À défaut, un
      // message reçu. Rien à venir et aucun message : le bandeau disparaît.
      // Le libellé distingue les deux files, que le popup playlist ne mélange pas.
      var upcoming = window.QueuePanel && typeof window.QueuePanel.upcoming === 'function'
        ? window.QueuePanel.upcoming()
        : null;
      if (labelEl) labelEl.textContent = upcoming ? 'Playlist' : 'Message';
      if (!upcoming && !head) {
        bar.hidden = true;
        return;
      }
      bar.hidden = false;
      btn.hidden = false;
      btn.disabled = false;
      if (upcoming) {
        var tcue = Number(upcoming.cueAt) || 0;
        var tend = Number(upcoming.cueEndAt) || 0;
        titleEl.textContent = upcoming.title || '(piste)';
        cueEl.textContent = formatTime(tcue)
          + (tend > tcue ? ' → ' + formatTime(tend) : '')
          + (Number(upcoming.duration) > 0 ? ' / ' + formatTime(upcoming.duration) : '');
        if (window.I18n) window.I18n.bindAttribute(btn, 'title', 'tooltips.playlist.loadCue', { deck: deck, cue: formatTime(tcue) });
        countEl.hidden = true;
      } else {
        titleEl.textContent = head.track && head.track.title ? head.track.title : '(piste)';
        var cueTxt = formatTime(head.cueAt || 0);
        var dur = head.track && Number(head.track.duration) > 0 ? ' / ' + formatTime(head.track.duration) : '';
        cueEl.textContent = cueTxt + dur;
        if (window.I18n) window.I18n.bindAttribute(btn, 'title', 'tooltips.playlist.loadMessage', { deck: deck, cue: cueTxt });
        var others = Math.max(0, (pending || 0) - 1);
        countEl.hidden = others <= 0;
        countEl.textContent = '+' + others;
      }
      if (queueEl) {
        queueEl.hidden = false;
        var n = window.QueuePanel ? window.QueuePanel.count() : 0;
        if (window.I18n) window.I18n.bindAttribute(queueEl, 'title', n > 0 ? 'tooltips.playlist.openCount' : 'tooltips.playlist.open', n > 0 ? { count: n } : undefined);
      }
    }

    function renderAll(head, pending) {
      renderBar('A', head, pending);
      renderBar('B', head, pending);
    }
    messageBarsRender = function () { renderAll(DM.head(), DM.pending()); };

    ['A', 'B'].forEach(function (deck) {
      var bar = document.querySelector('.deck-msg-bar[data-deck="' + deck + '"]');
      if (!bar) return;
      var btn = bar.querySelector('.deck-msg-btn');

      btn.addEventListener('click', function () {
        var QP = window.QueuePanel;
        var entry = QP && typeof QP.upcoming === 'function' ? QP.upcoming() : null;
        if (entry) {
          // Charger l'entrée affichée (celle à venir) dans cette voie, en pause
          // au cue, puis la retirer de la file : l'entrée suivante monte.
          btn.setAttribute('aria-busy', 'true');
          btn.disabled = true;
          loadQueueItemOnDeck(deck, entry).then(function (loaded) {
            if (!loaded) {
              btn.removeAttribute('aria-busy');
              btn.disabled = false;
              return;
            }
            var mirror = DM.head();
            if (mirror && mirror.track && mirror.track.id === entry.id) {
              DM.claim(mirror.id, deck).catch(function () { /* déjà pris ailleurs */ });
            }
            if (typeof QP.take === 'function') {
              return QP.take(entry.index).then(function () { btn.removeAttribute('aria-busy'); });
            }
            btn.removeAttribute('aria-busy');
          }).catch(function (err) {
            btn.removeAttribute('aria-busy');
            btn.disabled = false;
            showDeckError(deck, (err && err.message) || 'Impossible de charger cette piste de la playlist.');
          });
          return;
        }

        var head = DM.head();
        if (!head) return;
        btn.setAttribute('aria-busy', 'true');
        btn.disabled = true;
        DM.claim(head.id, deck).then(function (res) {
          btn.removeAttribute('aria-busy');
          applyMessageToDeck(deck, head);
          renderAll(res.next, DM.pending());
        }).catch(function (err) {
          btn.removeAttribute('aria-busy');
          btn.disabled = false;
          // File déjà avancée : on se resynchronise sans rien charger.
          if (err && err.status === 409) {
            DM.refresh().then(function () { renderAll(DM.head(), DM.pending()); });
            if (err.code === 'taken') showDeckError(deck, 'Message déjà pris par une autre fenêtre.');
          } else {
            showDeckError(deck, 'Message indisponible.');
          }
        });
      });
    });

    DM.start({
      onChange: function (head, pending) {
        renderAll(head, pending);
        // Toute fenêtre reçoit l'événement d'envoi : la file de la playlist a
        // pu changer, on relit pour mettre le badge à jour sans attendre.
        if (window.QueuePanel && typeof window.QueuePanel.refresh === 'function') {
          window.QueuePanel.refresh();
        }
      },
      onError: function () { /* SSE retente seul */ },
    });
  }

  // Popup partagée de la file d'attente (A et B ouvrent la même).
  function initQueuePanel() {
    var QP = window.QueuePanel;
    if (!QP) return;
    QP.init({
      onCountChange: function () {
        if (messageBarsRender) messageBarsRender();
      },
      onPlayItem: function (item) { return playQueueItem(item); },
    });
  }

  // Active le bouton « Envoyer » d'un deck dès qu'une piste exploitable y est
  // chargée (le message ne transporte qu'une référence, pas l'audio).
  function syncMessageSendButton(deck) {
    var btn = document.querySelector('.deck-msg-send[data-deck="' + deck + '"]');
    if (!btn) return;
    var hasTrack = !!(state.videoIds[deck] || state.localFiles[deck]);
    btn.disabled = !hasTrack;
  }

  // Message → entrée de playlist (/api/queue). Le cue est celui du slider de
  // la modale, pas la position courante du deck. SoundCloud n'expose que son
  // identifiant numérique dans l'URL de la piste.
  function queueItemFromMessage(info, track, cueAt, cueEndAt) {
    if (!track || !track.id) return null;
    var src = track.provider === 'soundcloud' ? 'sc' : 'yt';
    var id = String(track.id || '');
    if (src === 'sc') {
      var m = (id + ' ' + (track.url || '')).match(/(\d{6,})/);
      id = m ? m[1] : '';
    }
    if (!id) return null;
    var thumb = (info && info.thumbnailUrl) || '';
    if (!thumb && src === 'yt') thumb = 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';
    return {
      id: id,
      src: src,
      title: (info && info.title) || track.title || '',
      uploader: (info && info.uploader) || '',
      duration: Number(track.duration) || 0,
      thumbnailUrl: thumb,
      cueAt: Math.max(0, Number(cueAt) || 0),
      cueEndAt: Math.max(0, Number(cueEndAt) || 0),
    };
  }

  // Entrée de playlist → message chargeable (miroir du chemin d'envoi).
  function queueTopToMessage(item) {
    return {
      track: {
        provider: item.src === 'sc' ? 'soundcloud' : 'youtube',
        id: item.id,
        url: '',
        title: item.title || '',
        duration: Number(item.duration) || null,
      },
      cueAt: Number(item.cueAt) || 0,
      cueEndAt: Number(item.cueEndAt) || 0,
    };
  }

  // Charge la piste d'un message dans un deck, EN PAUSE, positionnée au cue.
  function applyMessageToDeck(deck, message) {
    var track = message && message.track;
    if (!track || !track.id) return;
    var info = {
      provider: track.provider,
      title: track.title,
      url: track.url,
      duration: track.duration,
    };
    var id = track.provider === 'soundcloud' ? (track.url || track.id) : track.id;
    onSearchSelect(deck, id, info, { cueAt: message.cueAt });
    clearCueReadyBanner(deck);
    // Cue de fin programmé dans la playlist : borne de lecture pour cette voie.
    if (Number(message.cueEndAt) > Number(message.cueAt || 0)) {
      state.stopAt[deck] = Number(message.cueEndAt);
      startStopAtWatch();
    }
  }

  function loadQueueItemOnDeck(deck, item) {
    if (!item || item.src !== 'local') {
      applyMessageToDeck(deck, queueTopToMessage(item));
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
  var msgSendDeck = null;

  function wireMessageSendButtons() {
    var DM = window.DeckMessages;
    var modal = document.getElementById('msg-send-modal');
    if (!modal) return;

    var trackEl = document.getElementById('msg-send-track');
    var modalTitle = document.getElementById('msg-send-title');
    var slider = document.getElementById('msg-cue-slider');
    var valueEl = document.getElementById('msg-cue-value');
    var durEl = document.getElementById('msg-cue-duration');
    var endSlider = document.getElementById('msg-cue-end');
    var endValueEl = document.getElementById('msg-cue-end-value');
    var endHintEl = document.getElementById('msg-cue-end-hint');
    var statusEl = document.getElementById('msg-send-status');
    var confirmBtn = document.getElementById('msg-send-confirm');
    var durLabel = '';

    function currentCue() {
      return Math.max(0, Number(slider.value) || 0);
    }
    function cueMax() {
      return Math.max(0, Number(slider.max) || 0);
    }
    function currentCueEnd() {
      if (!endSlider) return cueMax();
      return Math.max(0, Number(endSlider.value) || 0);
    }
    // La fin ne peut pas précéder le départ : remonter la fin si besoin.
    function clampCueEnd() {
      if (!endSlider) return;
      var start = currentCue();
      if (Number(endSlider.value) < start) endSlider.value = String(start);
    }
    function syncReadout() {
      clampCueEnd();
      valueEl.textContent = formatTime(currentCue());
      durEl.textContent = durLabel;
      if (endValueEl) endValueEl.textContent = formatTime(currentCueEnd());
      if (endHintEl) {
        endHintEl.textContent = currentCueEnd() >= cueMax() ? 'fin du morceau' : durLabel;
      }
    }

    // Ouvre/réouvre la modale avec une durée exploitable. Appelée une fois avec
    // la durée locale (souvent 0 en Piped quand l'audio n'est pas décodé), puis
    // une seconde fois avec la durée renvoyée par le backend.
    function openSendModalWith(deck, durationSec, currentSec) {
      var dur = Math.max(1, Math.round(Number(durationSec) || 0));
      slider.max = String(dur);
      durLabel = dur > 1 ? '/ ' + formatTime(dur) : '';
      slider.value = String(currentSec > 3 ? Math.min(dur - 1, Math.round(currentSec)) : 0);
      // Fin par défaut : le morceau entier.
      if (endSlider) {
        endSlider.max = String(dur);
        endSlider.value = String(dur);
      }
      syncReadout();
      statusEl.hidden = true;
      modal.hidden = false;
    }

    function closeModal() {
      modal.hidden = true;
      msgSendDeck = null;
      statusEl.hidden = true;
      statusEl.textContent = '';
    }
    modal.querySelectorAll('[data-close-modal="msg-send"]').forEach(function (el) {
      el.addEventListener('click', closeModal);
    });

    ['A', 'B'].forEach(function (deck) {
      var btn = document.querySelector('.deck-msg-send[data-deck="' + deck + '"]');
      if (!btn) return;
      btn.addEventListener('click', function () {
        var info = state.videoInfo[deck];
        var isLocal = state.sourceKind[deck] === 'local' && !!state.localFiles[deck];
        var isMobile = !!window.ReactNativeWebView;
        var addToPlaylist = isLocal || isMobile;
        if (modalTitle) modalTitle.textContent = addToPlaylist ? '♫ Ajouter à la playlist' : '📨 Envoyer la piste';
        confirmBtn.textContent = addToPlaylist ? 'Ajouter à la playlist' : 'Envoyer';
        if (!isLocal && !isMobile && (!DM || !DM.isEnabled())) {
          showDeckError(deck, 'Messagerie indisponible : serveur local requis.');
          return;
        }
        if (!state.videoIds[deck] && !state.localFiles[deck]) {
          showDeckError(deck, 'Chargez d’abord une piste dans cette voie.');
          return;
        }
        msgSendDeck = deck;
        var player = state.players[deck];
        var dur = 0;
        if (player && typeof player.getDuration === 'function') dur = Number(player.getDuration()) || 0;
        if (!dur && info && Number(info.duration) > 0) dur = Number(info.duration);
        var pos = 0;
        if (player && typeof player.getCurrentTime === 'function') pos = Number(player.getCurrentTime()) || 0;
        trackEl.textContent = (info && info.title ? info.title : 'Piste en cours de la voie ' + deck);
        openSendModalWith(deck, dur, pos);

        // Durée inconnue (fichier pas encore décodé, ou piste chargée par URL
        // collée sans métadonnées) : on la demande au backend plutôt que
        // d'afficher un slider inutilisable. `/api/video-info` ne la fournit
        // pas — `/api/meta` oui.
        if (dur <= 0 && state.videoIds[deck] && (!info || info.provider !== 'soundcloud')
            && window.LocalAPI && window.LocalAPI.available()) {
          window.LocalAPI.fetch('/api/meta/' + encodeURIComponent(state.videoIds[deck]))
            .then(function (res) { return res.ok ? res.json() : null; })
            .then(function (data) {
              var fetched = data && Number(data.duration);
              if (msgSendDeck === deck && fetched > 0) openSendModalWith(deck, fetched, pos);
            })
            .catch(function () { /* slider reste au pas 1 s */ });
        }
      });
    });

    slider.addEventListener('input', syncReadout);
    if (endSlider) endSlider.addEventListener('input', syncReadout);
    modal.querySelectorAll('[data-cue-step]').forEach(function (el) {
      el.addEventListener('click', function () {
        var step = Number(el.dataset.cueStep) || 0;
        slider.value = String(Math.min(Number(slider.max), Math.max(0, currentCue() + step)));
        syncReadout();
      });
    });
    modal.querySelectorAll('[data-cue-start]').forEach(function (el) {
      el.addEventListener('click', function () {
        slider.value = '0';
        syncReadout();
      });
    });
    modal.querySelectorAll('[data-cue-end-step]').forEach(function (el) {
      el.addEventListener('click', function () {
        var step = Number(el.dataset.cueEndStep) || 0;
        endSlider.value = String(Math.min(cueMax(), Math.max(0, currentCueEnd() + step)));
        syncReadout();
      });
    });
    modal.querySelectorAll('[data-cue-end-fin]').forEach(function (el) {
      el.addEventListener('click', function () {
        endSlider.value = String(cueMax());
        syncReadout();
      });
    });

    confirmBtn.addEventListener('click', function () {
      if (!msgSendDeck) return;
      var deck = msgSendDeck;
      var info = state.videoInfo[deck];
      var cueAt = currentCue();
      // Fin au maximum = aucune borne (jusqu'à la fin du morceau).
      var cueEndAt = currentCueEnd();
      if (cueEndAt >= cueMax() || cueEndAt <= cueAt) cueEndAt = 0;
      if (state.sourceKind[deck] === 'local') {
        var player = state.players[deck];
        var path = state.localQueuePaths[deck] || (player && player.lastLocalPath) || '';
        var file = state.localFiles[deck];
        var queue = window.QueuePanel;
        if (!path || !file || !queue || typeof queue.add !== 'function') {
          statusEl.textContent = 'Impossible d’ajouter ce fichier local : référence de playlist indisponible.';
          statusEl.hidden = false;
          return;
        }
        confirmBtn.disabled = true;
        var localTitle = (player && player.lastLocalTitle) || (file && file.name) || 'Fichier local';
        queue.add({
          id: path,
          src: 'local',
          path: path,
          size: Number(file.size) || 0,
          title: localTitle,
          uploader: (player && player.lastLocalArtist) || '',
          duration: Number(player && player.getDuration && player.getDuration()) || Number(slider.max) || 0,
          thumbnailUrl: '',
          cueAt: cueAt,
          cueEndAt: cueEndAt,
        }).then(function () {
          confirmBtn.disabled = false;
          closeModal();
        }).catch(function (err) {
          confirmBtn.disabled = false;
          statusEl.textContent = (err && err.message) ? err.message : 'Ajout à la playlist impossible.';
          statusEl.hidden = false;
        });
        return;
      }
      if (!DM) return;
      var npTitleEl = document.querySelector('.deck-nowplaying[data-deck="' + deck + '"] .np-title');
      var fallbackTitle = npTitleEl && npTitleEl.textContent !== '—' ? npTitleEl.textContent.trim() : '';
      var track = {
        provider: info && info.provider === 'soundcloud' ? 'soundcloud' : 'youtube',
        id: state.videoIds[msgSendDeck] || '',
        url: (info && info.url) || '',
        title: (info && info.title) || fallbackTitle || 'Piste ' + msgSendDeck,
        duration: Number(slider.max) || null,
      };
      if (!track.id) {
        statusEl.textContent = 'Piste sans identifiant exploitable.';
        statusEl.hidden = false;
        return;
      }
      if (window.ReactNativeWebView) {
        var mobileQueueItem = queueItemFromMessage(info, track, cueAt, cueEndAt);
        var mobileQueue = window.QueuePanel;
        if (!mobileQueueItem || !mobileQueue || typeof mobileQueue.add !== 'function') {
          statusEl.textContent = 'Ajout à la playlist impossible.';
          statusEl.hidden = false;
          return;
        }
        confirmBtn.disabled = true;
        mobileQueue.add(mobileQueueItem).then(function () {
          confirmBtn.disabled = false;
          closeModal();
        }).catch(function (err) {
          confirmBtn.disabled = false;
          statusEl.textContent = (err && err.message) ? err.message : 'Ajout à la playlist impossible.';
          statusEl.hidden = false;
        });
        return;
      }
      confirmBtn.disabled = true;
      DM.send({ track: track, cueAt: cueAt, cueEndAt: cueEndAt }).then(function () {
        // Le deck d'origine doit voir la file bouger : la piste envoyée entre
        // aussi dans la playlist, puis on relit immédiatement la file.
        var queueItem = queueItemFromMessage(info, track, cueAt, cueEndAt);
        if (queueItem && window.QueuePanel && typeof window.QueuePanel.add === 'function') {
          window.QueuePanel.add(queueItem).catch(function () {
            /* le message est déjà parti : une file indisponible ne le défait pas */
          });
        }
        confirmBtn.disabled = false;
        closeModal();
      }).catch(function (err) {
        confirmBtn.disabled = false;
        statusEl.textContent = (err && err.message) ? err.message : 'Envoi impossible.';
        statusEl.hidden = false;
      });
    });
  }

  // ===== Modal Paramètres (clé API) =====

  function initSettingsModal() {
    const btn = document.getElementById('settings-btn');
    const modal = document.getElementById('settings-modal');
    const input = document.getElementById('api-key-input');
    const saveBtn = document.getElementById('api-key-save');
    const clearBtn = document.getElementById('api-key-clear');
    const status = document.getElementById('api-key-status');
    const acoustidInput = document.getElementById('acoustid-app-key-input');
    const acoustidUserInput = document.getElementById('acoustid-user-key-input');
    const acoustidSaveBtn = document.getElementById('acoustid-app-key-save');
    const acoustidClearBtn = document.getElementById('acoustid-app-key-clear');
    const acoustidStatus = document.getElementById('acoustid-app-key-status');
    if (!btn || !modal || !input || !saveBtn || !clearBtn || !status) return;

    function updateButtonIndicator() {
      btn.classList.toggle('has-api-key', !!SEARCH.getApiKey());
      // Le bouton PipedSearch n'est visible que si une clé API est présente.
      syncAllModeButtons();
    }

    // Met à jour l'état des boutons de mode de recherche (visibilité + label)
    // sur les deux voies. Appelé quand la clé API change.
    function syncAllModeButtons() {
      ['A', 'B'].forEach(function (deck) {
        const s = state.searches[deck];
        if (s && typeof s.syncModeButton === 'function') s.syncModeButton();
      });
    }
    updateButtonIndicator();

    function showStatus(key, ok) {
      if (window.I18n) window.I18n.bindText(status, key);
      else status.textContent = '';
      status.className = 'modal-status ' + (ok ? 'modal-status-ok' : 'modal-status-err');
      status.hidden = false;
    }
    function hideStatus() {
      status.textContent = '';
      status.removeAttribute('data-i18n');
      status.removeAttribute('data-i18n-text-params');
      status.className = 'modal-status';
      status.hidden = true;
    }
    function showAcoustidStatus(key, ok) {
      if (!acoustidStatus) return;
      if (window.I18n) window.I18n.bindText(acoustidStatus, key);
      else acoustidStatus.textContent = '';
      acoustidStatus.className = 'modal-status ' + (ok ? 'modal-status-ok' : 'modal-status-err');
      acoustidStatus.hidden = false;
    }
    function hideAcoustidStatus() {
      if (!acoustidStatus) return;
      acoustidStatus.textContent = '';
      acoustidStatus.removeAttribute('data-i18n');
      acoustidStatus.removeAttribute('data-i18n-text-params');
      acoustidStatus.className = 'modal-status';
      acoustidStatus.hidden = true;
    }

    // Gestion des onglets Client / Serveur
    const tabBtns = modal.querySelectorAll('.modal-tab-btn');
    const tabPanes = modal.querySelectorAll('.modal-tab-pane');
    const cfgMaxDuration = document.getElementById('cfg-max-duration');
    const cfgYtdlpTimeout = document.getElementById('cfg-ytdlp-timeout');
    const cfgScratchMaxDuration = document.getElementById('cfg-scratch-max-duration');
    const btnSaveServerCfg = document.getElementById('btn-save-server-config');
    const serverCfgStatus = document.getElementById('server-config-status');

    function showServerStatus(key, ok, params) {
      if (!serverCfgStatus) return;
      if (window.I18n) window.I18n.bindText(serverCfgStatus, key, params);
      else serverCfgStatus.textContent = '';
      serverCfgStatus.style.color = ok ? '#2ecc71' : '#e74c3c';
    }

    async function loadServerConfig() {
      if (!cfgMaxDuration || !cfgYtdlpTimeout || !cfgScratchMaxDuration) return;
      try {
        const fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
        const res = await fetcher('/api/config');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (typeof data.maxTrackDurationSec === 'number') cfgMaxDuration.value = data.maxTrackDurationSec;
        if (typeof data.ytdlpBinTimeoutMs === 'number') cfgYtdlpTimeout.value = data.ytdlpBinTimeoutMs;
        if (typeof data.scratchMaxDurationSec === 'number') cfgScratchMaxDuration.value = data.scratchMaxDurationSec;
      } catch (err) {
        showServerStatus('settings.server.loadFailed', false);
      }
    }

    tabBtns.forEach(function (tabBtn) {
      tabBtn.addEventListener('click', function () {
        const targetId = tabBtn.dataset.tab;
        tabBtns.forEach(function (b) { b.classList.remove('active'); });
        tabPanes.forEach(function (p) {
          p.classList.remove('active');
          p.hidden = true;
        });

        tabBtn.classList.add('active');
        const targetPane = document.getElementById(targetId);
        if (targetPane) {
          targetPane.classList.add('active');
          targetPane.hidden = false;
        }

        if (targetId === 'tab-server') {
          loadServerConfig();
        }
      });
    });

    if (btnSaveServerCfg) {
      btnSaveServerCfg.addEventListener('click', async function () {
        const dur = Number(cfgMaxDuration ? cfgMaxDuration.value : 0);
        const timeout = Number(cfgYtdlpTimeout ? cfgYtdlpTimeout.value : 0);
        const scratch = Number(cfgScratchMaxDuration ? cfgScratchMaxDuration.value : 0);

        try {
          const fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
          const res = await fetcher('/api/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              maxTrackDurationSec: dur,
              ytdlpBinTimeoutMs: timeout,
              scratchMaxDurationSec: scratch
            })
          });
          if (!res.ok) {
            const error = new Error('Server settings request failed');
            error.httpStatus = res.status;
            throw error;
          }
          const saved = await res.json();
          if (cfgMaxDuration && typeof saved.maxTrackDurationSec === 'number') cfgMaxDuration.value = saved.maxTrackDurationSec;
          if (cfgYtdlpTimeout && typeof saved.ytdlpBinTimeoutMs === 'number') cfgYtdlpTimeout.value = saved.ytdlpBinTimeoutMs;
          if (cfgScratchMaxDuration && typeof saved.scratchMaxDurationSec === 'number') cfgScratchMaxDuration.value = saved.scratchMaxDurationSec;
          showServerStatus('settings.server.saveSuccess', true);
          setTimeout(function () {
            if (serverCfgStatus && serverCfgStatus.getAttribute('data-i18n') === 'settings.server.saveSuccess') {
              serverCfgStatus.textContent = '';
              serverCfgStatus.removeAttribute('data-i18n');
              serverCfgStatus.removeAttribute('data-i18n-text-params');
            }
          }, 3000);
        } catch (err) {
          showServerStatus(err && err.httpStatus ? 'settings.server.saveFailedHttp' : 'settings.server.saveFailed', false,
            err && err.httpStatus ? { status: String(err.httpStatus) } : undefined);
        }
      });
    }

    function openModal() {
      input.value = SEARCH.getApiKey() || '';
      try {
        if (acoustidInput) acoustidInput.value = localStorage.getItem(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY) || '';
        if (acoustidUserInput) acoustidUserInput.value = localStorage.getItem(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY) || '';
      } catch (_) {
        if (acoustidInput) acoustidInput.value = '';
        if (acoustidUserInput) acoustidUserInput.value = '';
      }
      hideStatus();
      hideAcoustidStatus();
      syncSettingsModeSelect();
      modal.hidden = false;
      // Petit délai pour laisser le focus avant transition
      setTimeout(function () { input.focus(); input.select(); }, 0);
    }

    function closeModal() {
      modal.hidden = true;
      hideStatus();
      hideAcoustidStatus();
    }

    btn.addEventListener('click', openModal);

    // Fermeture (backdrop, croix, Escape)
    modal.addEventListener('click', function (e) {
      const t = e.target;
      if (t && t.dataset && t.dataset.closeModal === 'settings') {
        closeModal();
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !modal.hidden) closeModal();
    });

    // Enregistrer
    saveBtn.addEventListener('click', function () {
      const value = input.value.trim();
      // Format basique : commence par AIza (clé publique Google)
      if (value && !/^AIza[0-9A-Za-z_-]{30,}$/.test(value)) {
        showStatus('settings.apiKey.invalidFormat', false);
        return;
      }
      SEARCH.setApiKey(value);
      updateButtonIndicator();
      if (value) showStatus('settings.apiKey.saved', true);
      else showStatus('settings.apiKey.deletedSearchDisabled', true);
      // Fermer après un court délai pour laisser lire
      setTimeout(closeModal, 1100);
    });

    // Supprimer
    clearBtn.addEventListener('click', function () {
      input.value = '';
      SEARCH.setApiKey('');
      updateButtonIndicator();
      showStatus('settings.apiKey.deleted', true);
    });

    if (acoustidSaveBtn && acoustidInput) {
      acoustidSaveBtn.addEventListener('click', function () {
        const appKey = String(acoustidInput.value || '').trim();
        const userKey = String(acoustidUserInput && acoustidUserInput.value || '').trim();
        try {
          if (appKey) localStorage.setItem(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY, appKey);
          else localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY);
          if (userKey) localStorage.setItem(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY, userKey);
          else localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY);
          const messageKey = appKey ? 'settings.acoustid.saved'
            : userKey ? 'settings.acoustid.savedWithoutAppKey' : 'settings.acoustid.deleted';
          showAcoustidStatus(messageKey, !!appKey);
        } catch (_) {
          showAcoustidStatus('settings.acoustid.invalid', false);
        }
      });
    }
    if (acoustidClearBtn && acoustidInput) {
      acoustidClearBtn.addEventListener('click', function () {
        acoustidInput.value = '';
        if (acoustidUserInput) acoustidUserInput.value = '';
        try {
          localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY);
          localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY);
          showAcoustidStatus('settings.acoustid.deleted', true);
        } catch (_) {
          showAcoustidStatus('settings.acoustid.invalid', false);
        }
      });
    }
    [acoustidInput, acoustidUserInput].forEach(function (keyInput) {
      if (!keyInput || !acoustidSaveBtn) return;
      keyInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          acoustidSaveBtn.click();
        }
      });
    });

    // Enter dans l'input enregistre
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveBtn.click();
      }
    });
  }

  // ===== Crossfade progressif (paramètres palier / intervalle) =====

  // Lit les réglages depuis localStorage (avec fallback sur config.js)
  function loadStepOptions() {
    var percent = CFG.CROSSFADE_STEP_PERCENT;
    var intervalMs = CFG.CROSSFADE_STEP_INTERVAL_MS;
    try {
      var p = localStorage.getItem(CFG.STORAGE_KEYS.CROSSFADE_STEP_PERCENT);
      var i = localStorage.getItem(CFG.STORAGE_KEYS.CROSSFADE_STEP_INTERVAL_MS);
      if (p !== null) percent = parseInt(p, 10);
      if (i !== null) intervalMs = parseInt(i, 10);
    } catch (e) { /* ignore */ }
    return {
      percent: Math.max(1, Math.min(100, isNaN(percent) ? 100 : percent)),
      intervalMs: Math.max(0, isNaN(intervalMs) ? 0 : intervalMs),
    };
  }

  // Sauvegarde les réglages dans localStorage + pousse vers le mixer
  function saveStepOptions(percent, intervalMs) {
    try {
      localStorage.setItem(CFG.STORAGE_KEYS.CROSSFADE_STEP_PERCENT, String(percent));
      localStorage.setItem(CFG.STORAGE_KEYS.CROSSFADE_STEP_INTERVAL_MS, String(intervalMs));
    } catch (e) { /* ignore */ }
    Mixer.setStepOptions(percent, intervalMs);
  }

  // Câble les 2 paires slider + champ numérique de la modal Paramètres
  function initStepControls() {
    var pSlider = document.getElementById('xf-step-percent');
    var pNum = document.getElementById('xf-step-percent-num');
    var iSlider = document.getElementById('xf-step-interval');
    var iNum = document.getElementById('xf-step-interval-num');
    if (!pSlider || !iSlider) return;

    var opts = loadStepOptions();
    pSlider.value = opts.percent;
    pNum.value = opts.percent;
    iSlider.value = opts.intervalMs;
    iNum.value = opts.intervalMs;
    Mixer.setStepOptions(opts.percent, opts.intervalMs);

    function clampPercent(v) {
      v = parseInt(v, 10);
      if (isNaN(v)) v = 100;
      return Math.max(1, Math.min(100, v));
    }
    function clampInterval(v) {
      v = parseInt(v, 10);
      if (isNaN(v)) v = 0;
      return Math.max(0, Math.min(5000, v));
    }

    // Slider palier → met à jour le champ numérique + persistance
    pSlider.addEventListener('input', function () {
      var percent = clampPercent(pSlider.value);
      var intervalMs = clampInterval(iNum.value);
      pNum.value = percent;
      saveStepOptions(percent, intervalMs);
    });

    // Champ numérique palier → met à jour le slider + persistance
    pNum.addEventListener('input', function () {
      var percent = clampPercent(pNum.value);
      var intervalMs = clampInterval(iNum.value);
      pSlider.value = percent;
      saveStepOptions(percent, intervalMs);
    });
    pNum.addEventListener('blur', function () {
      var percent = clampPercent(pNum.value);
      pNum.value = percent;
      pSlider.value = percent;
    });

    // Slider intervalle → met à jour le champ numérique + persistance
    iSlider.addEventListener('input', function () {
      var intervalMs = clampInterval(iSlider.value);
      var percent = clampPercent(pNum.value);
      iNum.value = intervalMs;
      saveStepOptions(percent, intervalMs);
    });

    // Champ numérique intervalle → met à jour le slider + persistance
    iNum.addEventListener('input', function () {
      var intervalMs = clampInterval(iNum.value);
      var percent = clampPercent(pNum.value);
      iSlider.value = intervalMs;
      saveStepOptions(percent, intervalMs);
    });
    iNum.addEventListener('blur', function () {
      var intervalMs = clampInterval(iNum.value);
      iNum.value = intervalMs;
      iSlider.value = intervalMs;
    });
  }

  // ===== Auto crossfade (tâche 18) — case « 🔄 Auto XF » =====

  // Lit l'état armé/désarmé depuis localStorage (fallback config.js)
  function loadAutoXf() {
    var arm = CFG.AUTO_XF_DEFAULT;
    try {
      var v = localStorage.getItem(CFG.STORAGE_KEYS.AUTO_XF);
      if (v !== null) arm = v === '1' || v === 'true';
    } catch (e) { /* ignore */ }
    return !!arm;
  }

  // Sauvegarde l'état + pousse vers le mixer
  function saveAutoXf(arm) {
    try {
      localStorage.setItem(CFG.STORAGE_KEYS.AUTO_XF, arm ? '1' : '0');
    } catch (e) { /* ignore */ }
    Mixer.setAutoXf(arm);
  }

  // Lit l'état persisté, met la case à jour, câble le changement
  function initAutoXf() {
    var chk = document.getElementById('auto-xf');
    if (!chk) return;
    var arm = loadAutoXf();
    chk.checked = arm;
    Mixer.setAutoXf(arm);
    chk.addEventListener('change', function () {
      saveAutoXf(chk.checked);
    });
  }

  // Durée du fondu du mix de playlist (modal Paramètres, un seul champ).
  function initPlaylistMixFade() {
    var input = document.getElementById('playlist-mix-fade');
    if (!input || !window.PlaylistMix) return;
    input.value = String(window.PlaylistMix.getFadeSec());
    input.addEventListener('change', function () {
      input.value = String(window.PlaylistMix.setFadeSec(input.value));
    });
  }

  // ===== Voice-Over (micro) =====

  // Lit l'état armé/désarmé depuis localStorage.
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
    wireDeckDj('A');
    wireDeckDj('B');
    wireDeckCueLoop('A');
    wireDeckCueLoop('B');
    wireSearch('A');
    wireSearch('B');
    initDeckMessages();
    initQueuePanel();
    wireMessageSendButtons();
    initSettingsModal();
    initStepControls();
    initAutoXf();
    initPlaylistMixFade();
    initVoiceOver();
    wireModeButton();
    wireSettingsModeSelect();
    wireFallbackAlert();
    wireSyncBpmButton();
    // Scratch : activé au boot uniquement si le mode résolu est Piped.

    // L'API IFrame est chargée en arrière-plan (utile si l'utilisateur
    // bascule en IFrame, ou si le mode résolu est IFrame).
    window.YTWrapper.init(function (apiErrorMessage) {
      if (state.resolvedMode === 'iframe') showGlobalError(apiErrorMessage);
    });

    // Lecture du mode persisté + résolution.
    state.playerMode = loadPlayerMode();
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
      const pr = await probePiped();
      state.pipedAvailable = pr.reachable;
      if (!pr.reachable) {
        showGlobalError('Mode DJ demandé mais instances indisponibles : passage en YT IFrame.');
        resolved = 'iframe';
      }
    } else {
      // Mode IFrame forcé : on sonde Piped en arrière-plan pour mettre à jour
      // l'état du bouton (sans bloquer le démarrage).
      probePiped().then(function (pr) {
        state.pipedAvailable = pr.reachable;
        updateModeButton();
      });
    }

    state.resolvedMode = resolved;
    applyModeBodyClass(resolved);
    Mixer.setMode(resolved === 'piped' ? 'piped' : 'iframe');
    Mixer.init(state.players);

    // Restaurer les derniers videoIds depuis localStorage, fallback sur les vidéos de test
      const demo = new URLSearchParams(window.location.search).get('demo') === '1';
      const videoIdA = getPersistedVideoId('A') || (demo ? CFG.TEST_VIDEO_A : '');
      const videoIdB = getPersistedVideoId('B') || (demo ? CFG.TEST_VIDEO_B : '');
    decks.forEach((deck, i) => {
      const id = i === 0 ? videoIdA : videoIdB;
      if (id) modeMemory.last.youtube[deck] = { source: 'youtube', videoId: id, currentTime: 0, wasPlaying: false };
      if (resolved === 'soundcloud') {
        state.sourceKind[deck] = 'soundcloud';
        state.muted[deck] = true;
        updateMuteButtonUI(deck);
      }
      createDeckPlayer(deck, resolved === 'soundcloud' ? '' : id);
    });
    updateSearchCatalogs();

    updateModeButton();
    syncSettingsModeSelect();

    // Démarre la boucle de rafraîchissement de la barre de transport (seek +
    // temps) une fois que les joueurs existent. wireDeckTransport a déjà
    // rattaché les contrôleurs ci-dessus.
    if (DeckTransport) DeckTransport.start();

    // Visualiseurs : démarrés en mode Piped (les canvas sont masqués en IFrame).
    if (state.resolvedMode === 'piped') { startVisualizers(); startBpmDetection(); initScratch(); }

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
      const switched = await switchResolvedMode('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = state.players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    rememberTrack(deck, captureDeck(deck));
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
      const switched = await switchResolvedMode('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = state.players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    rememberTrack(deck, captureDeck(deck));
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
      const switched = await switchResolvedMode('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = state.players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    rememberTrack(deck, captureDeck(deck));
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
    applyMessageToDeck(deck, {
      track: track,
      cueAt: Math.max(0, Number(cueAt) || 0),
      cueEndAt: 0, // le mix gère ses propres bornes, pas state.stopAt
    });
    return Promise.resolve(true);
  }

  window.YTMixerApp = {
    applyPitch: applyPitch,
    loadLocalFile: loadLocalFileOnDeck,
    loadLocalUrl: loadLocalUrlOnDeck,
    loadQueuedLocalFile: loadQueuedLocalFileOnDeck,
    playQueueItem: playQueueItem,
    switchResolvedMode: switchResolvedMode,
    cueTrack: cueTrackOnDeck,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
