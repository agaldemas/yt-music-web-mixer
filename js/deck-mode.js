/* English summary: Playback-mode surface — probe Piped, create/destroy deck players, switch modes. */
/* js/deck-mode.js — Modes de lecture et cycle de vie des lecteurs
 *
 * Surface extraite de `app.js` (étape 3 de `improve-app.js.md`) : sonde Piped,
 * résolution du mode persisté, bouton/menu de bascule, alerte de repli, et
 * création/destruction des lecteurs (`<audio>` Piped, iframe YouTube, widget
 * SoundCloud) avec préservation de la piste, de la position et de la lecture.
 *
 * ⚠️ `teardownPlayer` et `createDeckPlayer` doivent rester **synchrones dans
 * leur ordre d'effets** : détruire la chaîne audio (`AudioEngine.destroyDeckChain`)
 * AVANT de recréer l'élément `<audio>`, sinon on crée un second
 * `MediaElementAudioSourceNode` sur le même élément — interdit (CLAUDE.md).
 *
 * Dépendances reçues une seule fois par `init(deps)` : les helpers UI et la
 * persistance restent dans `app.js` (étapes 4 et 5 pour certains).
 * Globals lus sur `window` à l'appel (voir `bind()`) : YT_CONFIG, STATE, Mixer,
 * AudioPlayer, AudioEngine, PipedStreams, DeckTransport, Scratch, YTWrapper,
 * SCWrapper, PlaylistMix, LocalAPI.
 *
 * Contrat : `window.DeckMode = { init, probe, loadMode, persistMode,
 * applyBodyClass, updateButton, syncSettingsSelect, switchTo, createDeckPlayer,
 * teardownPlayer, rememberCurrent, updateSearchCatalogs, modeLabels }`.
 */

'use strict';

(function () {
  var deps = {};
  var CFG, STATE, Mixer, AudioPlayer, AudioEngine, PipedStreams, DeckTransport, Scratch;
  var DECKS = ['A', 'B'];

  // Les modules voisins sont chargés avant celui-ci, mais on relit les alias à
  // l'init : un test peut monter les scripts dans un autre ordre.
  function bind() {
    CFG = window.YT_CONFIG;
    STATE = window.YTWrapper && window.YTWrapper.STATE;
    Mixer = window.YTMixer;
    AudioPlayer = window.AudioPlayer;
    AudioEngine = window.AudioEngine;
    PipedStreams = window.PipedStreams;
    DeckTransport = window.DeckTransport;
    Scratch = window.Scratch;
  }
  bind();

  function S() { return window.state; }

  const modeLabels = { iframe: 'YouTube', soundcloud: 'SoundCloud', piped: 'DJ' };

  const modeMemory = {
    last: { youtube: {}, soundcloud: {} }, dj: {}, replacements: {},
  };
  const playerEpoch = { A: 0, B: 0 };
  let switching = false;

  function loadPlayerMode() {
    var m = deps.lsGet(CFG.STORAGE_KEYS.PLAYER_MODE, null);
    if (m === 'auto' || Object.hasOwn(modeLabels, m)) return m;
    return CFG.PLAYER_MODE_DEFAULT || 'auto';
  }

  function persistPlayerMode(mode) {
    deps.lsSet(CFG.STORAGE_KEYS.PLAYER_MODE, mode);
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
      S().audioAvailable = !!(health && health.capabilities && health.capabilities.audio);
      if (S().audioAvailable) return { reachable: true, playable: true, local: true };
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
    var btn = deps.byId('player-mode-btn');
    if (!btn) return;
    btn.textContent = modeLabels[S().resolvedMode] + ' ▾';
    document.querySelectorAll('#player-mode-menu [data-mode]').forEach(function (item) {
      item.setAttribute('aria-checked', String(item.dataset.mode === S().resolvedMode));
      if (item.dataset.mode === 'soundcloud') item.hidden = !S().soundCloudAvailable;
    });
  }

  // Synchronise le <select> de la modal Paramètres avec l'état courant.
  function syncSettingsModeSelect() {
    var sel = deps.byId('player-mode-select');
    if (sel) {
      const soundcloud = sel.querySelector('option[value="soundcloud"]');
      if (soundcloud) soundcloud.hidden = soundcloud.disabled = !S().soundCloudAvailable;
      sel.value = S().playerMode === 'soundcloud' && !S().soundCloudAvailable ? S().resolvedMode : S().playerMode;
    }
  }

  // ===== Alerte fallback Piped → IFrame =====

  function showPipedFallbackAlert() {
    // Ne s'affiche qu'en mode Piped (sinon on est déjà en IFrame).
    if (S().resolvedMode !== 'piped') return;
    var el = deps.byId('piped-fallback-alert');
    if (el) el.hidden = false;
  }

  function hidePipedFallbackAlert() {
    var el = deps.byId('piped-fallback-alert');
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
      (last ? choices.at(-1) : choices.find(i => i.dataset.mode === S().resolvedMode) || choices[0])?.focus();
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
      if (await switchResolvedMode(target)) { S().playerMode = target; persistPlayerMode(target); }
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
        S().playerMode = 'auto';
        persistPlayerMode('auto');
        showStatus('settings.mode.detecting', true);
        probePiped().then(function (pr) {
          S().pipedAvailable = pr.reachable;
          updateModeButton();
          switchResolvedMode(pr.playable ? 'piped' : 'iframe').then(function () {
            showStatus(pr.playable ? 'settings.mode.autoDjAvailable' : 'settings.mode.autoDjUnavailable', pr.reachable);
          });
        });
      } else {
        switchResolvedMode(m).then(function (ok) {
          if (ok) {
            S().playerMode = m;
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
          if (ok) { S().playerMode = 'iframe'; persistPlayerMode('iframe'); }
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

  function teardownPlayer(deck) {
    playerEpoch[deck] += 1;
    var p = S().players[deck];
    if (p) {
      try { if (typeof p.pauseVideo === 'function') p.pauseVideo(); } catch (e) {}
    }
    var backend = S().backendMode[deck] || S().playerType[deck];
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
    S().players[deck] = null;
    S().ready[deck] = false;
    S().pendingVideoId[deck] = '';
    // Le lecteur est détruit : la voie ne porte plus rien. Même écrivain que
    // partout, pour que les cinq champs média restent cohérents entre eux.
    window.DeckRuntime.setSource(deck, { kind: 'youtube', id: '' });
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
    const backend = S().resolvedMode;
    const usePiped = backend === 'piped';
    const useSoundCloud = backend === 'soundcloud';
    const epoch = ++playerEpoch[deck];
    S().backendMode[deck] = backend;
    S().playerType[deck] = S().backendMode[deck];
    // L'identité de la voie a été publiée par l'appelant (`switchTo`) : la
    // fabrique du lecteur ne réécrit pas ce qu'elle ne possède pas.

    // Callbacks communs aux deux backends (interface unifiée).
    const callbacks = {
      onReady: function () {
        if (epoch !== playerEpoch[deck]) return;
        S().ready[deck] = true;
        S().playbackErrors[deck] = null;
        S().backendMode[deck] = backend;
        S().playerType[deck] = S().backendMode[deck];
        const player = S().players[deck];
        if (S().pendingVideoId[deck] && player) {
          var pendingId = S().pendingVideoId[deck];
          S().pendingVideoId[deck] = '';
          if (typeof player.loadVideoById === 'function') player.loadVideoById(pendingId);
        }
        // Ré-appliquer l'état mute courant (préservé au-delà du wrapper).
        if (S().muted[deck]) {
          if (player && typeof player.mute === 'function') player.mute();
        } else if (player && typeof player.unMute === 'function') {
          player.unMute();
        }
        Mixer.applyVolumes();
        deps.hidePlaceholder(deck);
        deps.clearDeckError(deck);
        if (S().sourceKind[deck] === 'soundcloud') S().searches[deck]?.markActive?.(S().videoIds[deck]);
        deps.updateNowPlaying(deck);
        // Ré-applique les réglages DJ persistés (EQ + filtre) sur la chaîne
        // (re)créée — les nœuds Web Audio sont neufs, ils repartent à 0.
        deps.restoreDeckDj(deck);
        // (Re)branche le visualiseur de la voie sur son nouvel AnalyserNode.
        deps.attachDeckVisualizer(deck);
        // Cue imposé par un message DJ : appliqué une seule fois, et seulement
        // si la piste courante est toujours celle du message.
        if (S().pendingCue[deck] && player) {
          var pc = S().pendingCue[deck];
          if (pc.videoId === S().videoIds[deck] && pc.source === S().sourceKind[deck]) {
            S().pendingCue[deck] = null;
            if (typeof player.seekTo === 'function') player.seekTo(pc.cueAt);
            deps.showCueReadyBanner(deck, pc.cueAt);
          }
        }
        // Reprise one-shot après bascule : restaurer position + lecture, une
        // seule fois (pendingRestore est immédiatement consommé).
        if (pendingRestore) {
          var r = pendingRestore;
          pendingRestore = null;
          const sameTrack = r.videoId === S().videoIds[deck] && r.source === S().sourceKind[deck]
            && (!r.file || r.file === S().localFiles[deck]);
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
        if (evt && evt.data === STATE.PLAYING) deps.clearCueReadyBanner(deck);
        if (!usePiped && evt && [STATE.CUED, STATE.PLAYING, STATE.PAUSED].includes(evt.data)) {
          deps.updateNowPlaying(deck);
        }
        // Scratch (phase 11) : on précharge SYSTÉMATIQUEMENT le buffer PCM en
        // mémoire dès que le morceau est exploitable (CUED = chargé/ready) ou
        // lancé (PLAYING). Plus on déclenche tôt, plus le buffer est prêt au
        // moment du clic platine → engage instantané, plus de "Chargement…".
        // precache() est idempotent : ne fait rien si déjà prêt ou en cours.
        if (S().resolvedMode === 'piped' && Scratch
          && evt && (evt.data === STATE.CUED || evt.data === STATE.PLAYING)) {
          try { Scratch.precache(deck); } catch (e) { /* silencieux */ }
        }
      },
      onError: function (err) {
        if (epoch !== playerEpoch[deck]) return;
        S().playbackErrors[deck] = err || new Error('Erreur de lecture.');
        // En mode Piped, une erreur de lecture non récupérable (URL expirée,
        // instances down, CORS) dégrade le mixage : on propose le fallback
        // global vers IFrame (jamais de mode hybride laissé en place).
        if (backend === 'piped' && S().sourceKind[deck] === 'soundcloud' && err?.code === 'preview-only') {
          S().searches[deck]?.markPreviewOnly(S().videoIds[deck]);
        }
        if (S().resolvedMode === 'piped' && S().sourceKind[deck] === 'youtube') showPipedFallbackAlert();
        deps.showDeckError(deck, (err && err.message) || 'Erreur de lecture.');
      },
    };

    if (usePiped) {
      // Lecteur audio Piped + chaîne Web Audio (createDeckChain appelé dedans).
      S().players[deck] = AudioPlayer.createAudioPlayer(deck, callbacks);
      // createAudioPlayer ne charge pas la vidéo lui-même → on le fait ici.
      if (restore?.file) {
        Promise.resolve(S().players[deck].loadLocalFile(restore.file)).catch(callbacks.onError);
      } else if (videoId) {
        const player = S().players[deck];
        if (restore) player.cueVideoById(videoId, S().sourceKind[deck]);
        else player.loadVideoById(videoId, S().sourceKind[deck]);
      }
    } else if (useSoundCloud) {
      S().players[deck] = window.SCWrapper.createPlayer(playerElId, Object.assign({
        color: deck === 'A' ? '#3b82f6' : '#ec4899',
      }, callbacks));
      if (videoId) S().players[deck].cueVideoById(S().videoInfo[deck]?.url || videoId);
    } else {
      // Lecteur IFrame YouTube (le constructeur cue la videoId fournie).
      S().players[deck] = window.YTWrapper.createPlayer(playerElId, Object.assign(
        { videoId: videoId || '' },
        callbacks
      ));
    }
  }

  // Bascule les DEUX DECKS vers `target` ('piped' | 'iframe') en préservant
  // vidéo + position + lecture. Aucun mode hybride : les deux DECKS suivent.
  // Retourne true si la bascule a réussi, false si elle a été abandonnée
  // (Piped injoignable → on reste en IFrame avec un message clair).

  function updateSearchCatalogs(provenance) {
    const mode = S().resolvedMode;
    const toggle = mode === 'piped' && S().audioAvailable && S().soundCloudAvailable;
    const allows = source => source === 'soundcloud' ? mode === 'soundcloud' || toggle : mode !== 'soundcloud';
    DECKS.forEach(deck => {
      const source = mode === 'soundcloud' || (toggle && (S().sourceKind[deck] === 'soundcloud'
        || ((!S().videoIds[deck] || S().sourceKind[deck] === 'local') && provenance === 'soundcloud'))) ? 'soundcloud' : 'youtube';
      S().searches[deck]?.setCatalog?.(source, toggle, allows, S().soundCloudPreviewBatch);
    });
  }

  function captureDeck(deck) {
    const p = S().players[deck];
    const source = S().sourceKind[deck];
    const videoId = S().videoIds[deck] || '';
    const file = source === 'local' ? S().localFiles[deck] : null;
    if (!videoId && !file) return null;
    let currentTime = 0;
    let wasPlaying = false;
    try {
      currentTime = p?.getCurrentTime?.() || 0;
      wasPlaying = p?.getPlayerState?.() === STATE.PLAYING;
    } catch (_) { /* Un lecteur en cours de chargement peut ne pas répondre. */ }
    return { source, videoId, file, localPath: source === 'local' ? S().localQueuePaths[deck] : '', info: S().videoInfo[deck], currentTime, wasPlaying };
  }

  function rememberTrack(deck, track) {
    if (track && modeMemory.last[track.source]) modeMemory.last[track.source][deck] = track;
  }

  async function switchResolvedMode(target, options) {
    if (switching || !Object.hasOwn(modeLabels, target)) return false;
    if (target === S().resolvedMode) return true;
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
    if (target === 'soundcloud' && (!S().soundCloudAvailable || !window.SCWrapper)) {
      deps.showGlobalError('SoundCloud nécessite le serveur local avec yt-dlp.');
      return false;
    }
    const previous = S().resolvedMode;

    // Vers Piped : on vérifie d'abord que Piped est reachable (les instances
    // ont pu tomber depuis le boot). Sinon, bascule abandonnée + message.
    // Un anti-bot sur la vidéo de test ne bloque pas (l'instance est vivante ;
    // la vidéo choisie par l'utilisateur peut très bien passer).
    if (target === 'piped' && !options.localOnly) {
      var pr = await probePiped();
      S().pipedAvailable = pr.reachable;
      updateModeButton();
      if (!pr.reachable) {
        deps.showGlobalError('Mode DJ indisponible. Le mode actuel est conservé.');
        return false;
      }
    }
    deps.hideGlobalError();

    const snapshot = {};
    const targetTracks = {};
    const targetSource = target === 'soundcloud' ? 'soundcloud' : 'youtube';
    DECKS.forEach(deck => {
      const current = snapshot[deck] = captureDeck(deck);
      rememberTrack(deck, current);
      if (previous === 'piped' && (current || S().sourceKind[deck] !== 'soundcloud' || S().audioAvailable)) {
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
    DECKS.forEach(function (deck) {
      setDeckSwitching(deck, true, 'Bascule vers ' + (modeLabels[target] || target) + '…');
    });

    // Détruit les 2 lecteurs dans l'ancien mode.
    ['A', 'B'].forEach(teardownPlayer);

    // Applique le nouveau mode (mixer + CSS + alerte).
    S().resolvedMode = target;
    Mixer.setMode(target === 'piped' ? 'piped' : 'iframe');
    applyModeBodyClass(target);
    hidePipedFallbackAlert();

    // Recrée les 2 lecteurs dans le mode cible (avec restauration).
    DECKS.forEach(deck => {
      const track = targetTracks[deck];
      const unavailable = track?.source === 'soundcloud' && target === 'piped' && !S().audioAvailable;
      // Source de la voie : un seul écrivain (voir `DeckRuntime.setSource`).
      DeckRuntime.setSource(deck, {
        kind: track?.source || targetSource,
        id: unavailable ? '' : track?.videoId,
        info: track?.info || null,
        file: track?.file,
        path: track?.localPath,
      });
      if (target === 'soundcloud') deps.updateMuteButtonUI(deck);
      createDeckPlayer(deck, unavailable ? '' : track?.videoId, unavailable ? null : track);
      const placeholder = document.querySelector('.player-placeholder[data-deck="' + deck + '"]');
      if (placeholder && target === 'soundcloud') {
        placeholder.style.display = track ? 'none' : '';
        placeholder.textContent = 'Cherchez une piste SoundCloud ou collez son lien.';
      }
      if (unavailable) deps.showDeckError(deck, 'Piste SoundCloud mémorisée : le serveur audio local est requis en DJ.');
      else if (!track) deps.showDeckError(deck, 'Aucune piste dans ce mode. Choisissez un morceau.');
      else deps.clearDeckError(deck);
    });
    updateSearchCatalogs(previous);

    updateModeButton();
    syncSettingsModeSelect();
    Mixer.applyVolumes();
    // Visualiseurs : démarrés uniquement en mode Piped (besoin d'AnalyserNode).
    if (target === 'piped') { deps.startVisualizers(); deps.startBpmDetection(); deps.initScratch(); }
    else { deps.stopVisualizers(); deps.stopBpmDetection(); deps.teardownScratch(); deps.stopVoiceOverForMode(); }
    // Cue/loop (phase 10) : ne fonctionne qu'en mode Piped (loop précis sur
    // <audio>). En IFrame, on désactive toute boucle active et on arrête la
    // surveillance. Les marqueurs restent en mémoire (et localStorage) pour
    // un retour éventuel en Piped, mais ils ne sont pas appliqués.
    if (target !== 'piped') {
      S().loopActive.A = false; S().loopActive.B = false;
      deps.updateCueLoopUI('A'); deps.updateCueLoopUI('B');
      deps.stopLoopWatch();
    } else {
      // Retour en Piped : on rafraîchit l'UI (marqueurs restaurés depuis le
      // localStorage). On ne réactive pas la boucle automatiquement (une
      // boucle auto-active au reload serait surprenante).
      ['A', 'B'].forEach(function (deck) { deps.updateCueLoopUI(deck); });
      // Si une boucle était active avant la bascule IFrame, on la relance.
      if (S().loopActive.A || S().loopActive.B) deps.startLoopWatch();
    }
    // Le badge de mode (Piped/IFrame) change immédiatement à la bascule : on
    // rafraîchit le now-playing tout de suite (les métadonnées détaillées
    // arriveront au onReady du nouveau lecteur).
    ['A', 'B'].forEach(function (deck) { deps.updateNowPlaying(deck); });
    DECKS.forEach(function (deck) { setDeckSwitching(deck, false); });
    return true;
  }


  function init(options) {
    bind();
    deps = options || {};
    if (Array.isArray(options && options.decks) && options.decks.length) DECKS = options.decks;
    wireModeButton();
    wireSettingsModeSelect();
    wireFallbackAlert();
  }

  // Mémoire « dernière piste par mode » : amorcée au boot depuis localStorage.
  function seedLastTrack(source, deck, track) {
    if (modeMemory.last[source]) modeMemory.last[source][deck] = track;
  }

  // Une nouvelle piste choisie à la main annule le marqueur « remplacement »
  // posé par la dernière bascule de mode.
  function clearReplacement(deck) { modeMemory.replacements[deck] = false; }

  // Rappel : mémorise l'état courant d'une voie (bascule de mode et chargements).
  function rememberCurrent(deck) {
    rememberTrack(deck, captureDeck(deck));
  }

  window.DeckMode = {
    init: init,
    probe: probePiped,
    loadMode: loadPlayerMode,
    persistMode: persistPlayerMode,
    applyBodyClass: applyModeBodyClass,
    updateButton: updateModeButton,
    syncSettingsSelect: syncSettingsModeSelect,
    switchTo: switchResolvedMode,
    createDeckPlayer: createDeckPlayer,
    teardownPlayer: teardownPlayer,
    rememberCurrent: rememberCurrent,
    clearReplacement: clearReplacement,
    seedLastTrack: seedLastTrack,
    updateSearchCatalogs: updateSearchCatalogs,
    modeLabels: function () { return modeLabels; },
  };
})();
