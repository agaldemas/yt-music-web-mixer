/* English summary: Playback entry points — queue row play, local file/URL loading, cue. */
/* js/deck-playback.js — Lecture : ligne de playlist, fichiers locaux, cue
 *
 * Surface extraite de `app.js` (étape 5 de `improve-app.js.md`) :
 *   - `playQueueItem` : ▶ d'une ligne de playlist. Choisit la voie libre, charge
 *     en pause au cue, joue, puis ramène le crossfader par un fondu (rendu à
 *     l'AudioEngine en DJ, par pas de 25 Hz en IFrame). Le mix automatique n'est
 *     jamais désarmé : `adopt()` fait suivre la tête de liste (`keepMix`).
 *   - `loadQueueItemOnDeck` : résolution d'une entrée `local` (dossier navigateur
 *     puis bibliothèque servie par le backend, avec sonde HTTP HEAD).
 *   - `loadLocalFile`, `loadLocalUrl`, `loadQueuedLocalFile` : chargement d'un
 *     MP3 local, avec bascule forcée en mode DJ si nécessaire.
 *   - `cueTrackOnDeck` : préchargement en pause au cue (mix de playlist).
 *
 * ⚠️ `loadQueueItemOnDeck` passe par `window.YTMixerApp.loadQueuedLocalFile` /
 * `loadLocalUrl` **et non par ses propres fonctions** : c'est un point
 * d'indirection conservé exprès, `tests/test_queue_row_play.js` y branche ses
 * espions. Ne pas le « simplifier » en appel interne.
 *
 * Dépendances reçues par `init(deps)` : `showDeckError`, `startStopAtWatch`,
 * `updateNowPlaying`. Globals relus par `bind()` : YT_CONFIG, STATE, Mixer,
 * AudioEngine, DeckTransport, BPMDetector.
 *
 * Contrat : `window.DeckPlayback = { init, playQueueItem, loadQueueItemOnDeck,
 * cueTrack, loadLocalFile, loadLocalUrl, loadQueuedLocalFile }`.
 */

'use strict';

(function () {
  var deps = {};
  var CFG, STATE, Mixer, AudioEngine, DeckTransport, BPMDetector;
  // Jeton de génération : une nouvelle lecture manuelle annule les fondus et
  // les reprises encore en vol de la précédente.
  var playGeneration = 0;
  // Fondu de bascule entre deux pistes d'une compilation (secondes) :
  // l'ancienne s'efface, la nouvelle remonte, sans couper net.
  var TRACK_SWITCH_FADE_SEC = 1.2;

  function bind() {
    CFG = window.YT_CONFIG;
    STATE = window.YTWrapper && window.YTWrapper.STATE;
    Mixer = window.YTMixer;
    AudioEngine = window.AudioEngine;
    DeckTransport = window.DeckTransport;
    BPMDetector = window.BPMDetector;
  }
  bind();

  function S() { return window.state; }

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
        // Sur mobile `resolve` rend l'URL du dossier SAF, pas un `File` : on
        // sonde la route avant de charger. Une clé USB que le système a
        // démontée à l'inactivité répond 410 (« folder-unreachable ») et le
        // bandeau doit le dire, au lieu du « fichier illisible » générique
        // levé par l'erreur du lecteur audio.
        if (typeof file !== 'string' || !window.LocalAPI || typeof window.LocalAPI.fetch !== 'function') {
          return window.YTMixerApp.loadQueuedLocalFile(deck, file, item.path, item.cueAt);
        }
        return window.LocalAPI.fetch(file, { method: 'HEAD' }).then(function (res) {
          if (res.status === 410) {
            var gone = new Error('Dossier ou clé USB injoignable (démontée ou dossier renommé). Rebranchez la clé ou réassociez le dossier, puis rejouez la piste.');
            gone.code = 'folder-unreachable';
            throw gone;
          }
          return window.YTMixerApp.loadQueuedLocalFile(deck, file, item.path, item.cueAt);
        });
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
          var player = S().players[deck];
          if (player && player.pauseVideo) player.pauseVideo();
          if (Number(item.cueAt) > 0 && player && player.seekTo) player.seekTo(Number(item.cueAt));
          return true;
        });
      }
      // Aucune source : nommer la vraie cause quand le dossier est associé —
      // « fichier illisible » accusait le morceau alors qu'il avait seulement
      // changé de nom (ou que la clé n'était plus montée).
      const FL = window.FolderLibrary;
      if (item && item.src === 'local' && FL && typeof FL.hasFolder === 'function' && FL.hasFolder()) {
        const label = typeof FL.folderLabel === 'function' ? FL.folderLabel() : '';
        const missing = new Error('Fichier absent' + (label ? ' du dossier « ' + label + ' »' : ' du dossier associé')
          + ' : il a peut-être été renommé ou déplacé.');
        missing.code = 'local-file';
        throw missing;
      }
      throw new Error('Fichier local introuvable ou accès au fichier refusé.');
    });
  }

  function otherDeck(deck) { return deck === 'A' ? 'B' : 'A'; }

  // Voie qui ne joue pas : celle du mix s'il tourne (l'autre est libre), sinon
  // la voie muette. Sert aux pistes de compilation, jouées seules.
  function freeDeck() {
    var M = window.PlaylistMix;
    var status = M && typeof M.status === 'function' ? M.status() : null;
    if (status && status.running && (status.deck === 'A' || status.deck === 'B')) {
      // Pendant un fondu, la voie déjà audible est l'autre : la voie du mix
      // reste alors celle qu'on peut prendre.
      return status.fading ? status.deck : otherDeck(status.deck);
    }
    var aPlaying = !!(S().players.A && Number(S().players.A.getPlayerState()) === STATE.PLAYING);
    var bPlaying = !!(S().players.B && Number(S().players.B.getPlayerState()) === STATE.PLAYING);
    if (aPlaying && !bPlaying) return 'B';
    return 'A';
  }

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
      var player = S().players[deck];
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
    if (S().resolvedMode === 'piped' && AudioEngine && typeof AudioEngine.rampCrossfade === 'function') {
      AudioEngine.rampCrossfade(target, duration);
      if (Mixer && typeof Mixer.setCrossfade === 'function') Mixer.setCrossfade(targetPercent, { apply: false });
      return new Promise(function (resolve) {
        window.setTimeout(function () { resolve(generation === playGeneration); }, duration * 1000);
      });
    }
    var slider = document.getElementById('crossfade');
    var from = Math.max(0, Math.min(100, Number(slider && slider.value) || 0));
    var steps = Math.max(1, Math.ceil(duration * 25));
    var step = 0;
    return new Promise(function (resolve) {
      (function tick() {
        if (generation !== playGeneration) return resolve(false);
        step += 1;
        var value = from + (targetPercent - from) * Math.min(1, step / steps);
        if (Mixer && typeof Mixer.setCrossfade === 'function') Mixer.setCrossfade(value);
        if (step >= steps) return resolve(true);
        window.setTimeout(tick, duration * 1000 / steps);
      })();
    });
  }

  // Voie qui a DÉJÀ cette source chargée : elle se replace au cue sans
  // recharger. Recharger repart toujours de 0 et peut échouer (flux expiré),
  // d'où l'impression que « ça repart au début et que le son est coupé ».
  function deckHoldingItem(item) {
    var st = S();
    if (!st || !st.players) return '';
    var decks = ['A', 'B'];
    for (var i = 0; i < decks.length; i += 1) {
      var d = decks[i];
      var p = st.players[d];
      if (!p) continue;
      if (item.src === 'local') {
        var path = (p.lastLocalPath || (st.localQueuePaths && st.localQueuePaths[d]) || '');
        if (path && item.path && path === item.path) return d;
      } else if (item.id && st.videoIds && st.videoIds[d] === item.id
        && (st.sourceKind[d] === 'youtube' || st.sourceKind[d] === 'soundcloud')) {
        return d;
      }
    }
    return '';
  }

  // Enchaînement automatique d'une piste de compilation : la piste suivante
  // démarre sur l'AUTRE voie et le crossfader bascule en `fadeSec`, puis la
  // voie sortante s'arrête. Aucun mix, aucune reprise de liste.
  function chainTrack(deck, item, from, fadeSec) {
    if (!item) return Promise.resolve(false);
    var generation = ++playGeneration;
    var cueStart = Number(item.cueAt) || 0;
    var cueEnd = Number(item.cueEndAt) || 0;
    var seconds = Math.max(0, Number(fadeSec) || 0);
    S().stopAt[deck] = null;
    S().playbackErrors[deck] = null;
    return loadQueueItemOnDeck(deck, item)
      .then(function (loaded) {
        if (!loaded) throw new Error('La piste suivante n’a pas pu être chargée.');
        var player = S().players[deck];
        if (!player || typeof player.playVideo !== 'function') throw new Error('Lecteur indisponible.');
        if (cueStart > 0 && typeof player.seekTo === 'function') {
          try { player.seekTo(cueStart); } catch (err) { /* seek différé */ }
        }
        S().stopAt[deck] = cueEnd > cueStart ? cueEnd : null;
        if (S().stopAt[deck]) deps.startStopAtWatch();
        return Promise.resolve(player.playVideo()).catch(function () { return false; });
      })
      .then(function () {
        if (generation !== playGeneration) return false;
        if (!from) return true;
        return fadeCrossfaderToDeck(deck, seconds, generation);
      })
      .then(function (faded) {
        if (faded && generation === playGeneration && from) {
          var outgoing = S().players[from];
          if (outgoing && typeof outgoing.pauseVideo === 'function') outgoing.pauseVideo();
          S().stopAt[from] = null;
        }
        return faded;
      })
      .catch(function (err) {
        if (generation === playGeneration) {
          deps.showDeckError(deck, (err && err.message) || 'La piste suivante ne démarre pas.');
        }
        // Sans enchaînement, la voie sortante s'arrête normalement.
        var outgoing = from ? S().players[from] : null;
        if (outgoing && typeof outgoing.pauseVideo === 'function') outgoing.pauseVideo();
        return false;
      });
  }

  function playQueueItem(item) {
    if (!item) return Promise.resolve(false);
    var generation = ++playGeneration;
    // Une piste de compilation (`track`) se joue SEULE : ni fondu de l'ancienne
    // voie, ni reprise du mix automatique. Sans ça, `adopt()` reprenait la tête
    // de liste, effaçait la borne d'arrêt et le morceau demandé n'était plus
    // celui qu'on entendait.
    var single = item.track === true;
    var handoff = single ? null : chooseQueuePlayHandoff();
    var from = handoff ? handoff.from : null;
    // Piste de compilation : la voie qui a déjà la source se replace au cue
    // (aucun rechargement, donc aucun retour à 0) ; sinon la voie libre.
    var holding = single ? deckHoldingItem(item) : '';
    var deck = single ? (holding || freeDeck()) : handoff.to;
    var fadeSec = Math.max(0, Number(handoff ? handoff.fadeSec : 0) || 4);
    if (from) S().stopAt[from] = null;
    // Durée du fondu de bascule entre deux pistes d'une compilation.
    var switchFadeSec = TRACK_SWITCH_FADE_SEC;
    if (single) {
      var mixModule = window.PlaylistMix;
      if (mixModule && typeof mixModule.stop === 'function') mixModule.stop({ keepPlaying: true });
      var otherDeckId = otherDeck(deck);
      var other = S().players[otherDeckId];
      if (other && typeof other.pauseVideo === 'function') {
        // L'autre voie s'efface en douceur au lieu d'être coupée net.
        if (switchFadeSec > 0 && Number(other.getPlayerState()) === STATE.PLAYING
          && AudioEngine && typeof AudioEngine.fadeDeck === 'function') {
          AudioEngine.fadeDeck(otherDeckId, 0, switchFadeSec).then(function () {
            var p = S().players[otherDeckId];
            if (p && typeof p.pauseVideo === 'function') p.pauseVideo();
          });
        } else {
          other.pauseVideo();
        }
      }
      S().stopAt[otherDeckId] = null;
    }

    // Unlock DSP in the click stack before directory access or source loading awaits.
    var unlock = S().resolvedMode === 'piped' || item.src === 'local'
      ? (AudioEngine && typeof AudioEngine.resume === 'function' ? AudioEngine.resume() : Promise.resolve())
      : Promise.resolve();
    if (handoff && handoff.fading && from && AudioEngine && typeof AudioEngine.rampCrossfade === 'function') {
      var sourceP = from === 'B' ? 1 : 0;
      AudioEngine.rampCrossfade(sourceP, 0.12);
      if (Mixer && typeof Mixer.setCrossfade === 'function') Mixer.setCrossfade(sourceP * 100, { apply: false });
    } else if (!from && Mixer && typeof Mixer.setCrossfade === 'function') {
      Mixer.setCrossfade(deck === 'B' ? 100 : 0);
    }

    S().stopAt[deck] = null;
    S().playbackErrors[deck] = null;
    // Chaîne d'enchaînement : à la fin de cette piste, la suivante démarre sur
    // l'autre voie en fondu (voir chainTrack et app.js stopAtTick).
    if (single && Number(item.trackIndex) >= 0) {
      S().trackChain = {
        position: Number(item.trackPosition),
        index: Number(item.trackIndex),
        total: Number(item.trackTotal) || 0,
        deck: deck,
      };
    } else {
      S().trackChain = null;
    }
    // Changement de piste sur la voie qui porte déjà le fichier : la piste en
    // cours s'efface avant le placement au cue, la nouvelle remonte ensuite.
    var fadeOut = false;
    if (single && holding && switchFadeSec > 0 && AudioEngine && typeof AudioEngine.fadeDeck === 'function') {
      var held = S().players[deck];
      fadeOut = !!(held && Number(held.getPlayerState()) === STATE.PLAYING);
    }
    return Promise.resolve(unlock)
      .then(function () { return fadeOut ? AudioEngine.fadeDeck(deck, 0, switchFadeSec) : null; })
      .then(function () { return holding ? true : loadQueueItemOnDeck(deck, item); })
      .then(function (loaded) {
        if (!loaded) throw new Error('La piste n’a pas pu être chargée.');
        var player = S().players[deck];
        if (!player || typeof player.playVideo !== 'function') throw new Error('Lecteur indisponible.');
        var cueStart = Number(item.cueAt) || 0;
        var cueEnd = Number(item.cueEndAt) || 0;
        // Se placer sur le début de la plage AVANT de lancer la lecture : un
        // morceau de compilation (ou un cue programmé) commence à cueAt, jamais
        // à 0. Le lecteur retient la demande si la source n'est pas encore
        // chargée (wrapper piped : pendingSeek appliqué au canplay).
        if (cueStart > 0 && typeof player.seekTo === 'function') {
          try { player.seekTo(cueStart); } catch (err) { /* seek différé par le lecteur */ }
        }
        S().stopAt[deck] = cueEnd > cueStart ? cueEnd : null;
        if (S().stopAt[deck]) deps.startStopAtWatch();
        // On demande la lecture sans attendre qu'elle démarre : un échec est
        // signalé par onError (bandeau de la voie), jamais par un blocage.
        return Promise.resolve(player.playVideo()).catch(function (err) {
          if (generation === playGeneration) {
            deps.showDeckError(deck, (err && err.message) || 'La piste ne démarre pas.');
          }
          return false;
        }).then(function (played) {
          // La nouvelle piste remonte en douceur (même durée que la sortie).
          if (fadeOut) AudioEngine.fadeDeck(deck, 1, switchFadeSec);
          return played;
        });
      })
      .then(function () {
        if (generation !== playGeneration) return false;
        if (!from) return true;
        return fadeCrossfaderToDeck(deck, fadeSec, generation).then(function (faded) {
          if (faded && generation === playGeneration) {
            var outgoing = S().players[from];
            if (outgoing && typeof outgoing.pauseVideo === 'function') outgoing.pauseVideo();
            var playlistMix = window.PlaylistMix;
            if (handoff && handoff.keepMix && playlistMix && typeof playlistMix.adopt === 'function') {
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
        if (generation === playGeneration) {
          deps.showDeckError(deck, (err && err.message) || 'Impossible de lire cette piste de la playlist.');
          var FL = window.FolderLibrary;
          if (item.src === 'local' && !(FL && typeof FL.hasFolder === 'function' && FL.hasFolder())
            && window.QueuePanel && typeof window.QueuePanel.showFolderAssociation === 'function') {
            window.QueuePanel.showFolderAssociation();
          }
        }
        throw err;
      });
  }

  async function loadLocalFileOnDeck(deck, file, fileHandle) {
    if (S().resolvedMode !== 'piped') {
      const switched = await window.DeckMode.switchTo('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = S().players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    window.DeckMode.rememberCurrent(deck);
    S().sourceKind[deck] = 'local';
    S().videoIds[deck] = '';
    S().videoInfo[deck] = null;
    S().localFiles[deck] = file;
    S().localQueuePaths[deck] = '';
    const result = await player.loadLocalFile(file);
    const FL = window.FolderLibrary;
    if (FL && typeof FL.registerPickedFile === 'function') {
      S().localQueuePaths[deck] = await FL.registerPickedFile(fileHandle || null, file) || '';
    }
    deps.updateNowPlaying(deck);
    return result;
  }

  // Charge une piste locale servie par le backend (`/api/library/file`) : le
  // lecteur accepte une URL directe (streaming + Range, pas de copie mémoire).
  async function loadLocalUrlOnDeck(deck, url, name) {
    if (S().resolvedMode !== 'piped') {
      const switched = await window.DeckMode.switchTo('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = S().players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    window.DeckMode.rememberCurrent(deck);
    S().sourceKind[deck] = 'local';
    S().videoIds[deck] = '';
    S().videoInfo[deck] = null;
    // Le mix vérifie que la voie joue toujours la bonne entrée via ce nom.
    S().localFiles[deck] = { name: name || String(url || '').split('/').pop() };
    S().localQueuePaths[deck] = '';
    const result = await player.loadLocalFile(url);
    deps.updateNowPlaying(deck);
    return result;
  }

  // Charge une entrée locale de la playlist en pause, en conservant son chemin
  // persistant (ne pas la convertir en URL/ID YouTube).
  async function loadQueuedLocalFileOnDeck(deck, file, path, cueAt) {
    if (S().resolvedMode !== 'piped') {
      const switched = await window.DeckMode.switchTo('piped', { localOnly: true });
      if (!switched) throw new Error('Impossible d’activer le moteur audio local.');
    }
    const player = S().players[deck];
    if (!player || typeof player.loadLocalFile !== 'function') throw new Error('Lecteur audio local indisponible.');
    window.DeckMode.rememberCurrent(deck);
    S().sourceKind[deck] = 'local';
    S().videoIds[deck] = '';
    S().videoInfo[deck] = null;
    S().localFiles[deck] = file;
    S().localQueuePaths[deck] = path;
    await player.loadLocalFile(file);
    if (typeof player.pauseVideo === 'function') player.pauseVideo();
    if (Number(cueAt) > 0 && typeof player.seekTo === 'function') player.seekTo(Number(cueAt));
    deps.updateNowPlaying(deck);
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
      cueEndAt: 0, // le mix gère ses propres bornes, pas S().stopAt
    });
    return Promise.resolve(true);
  }

  function init(options) {
    bind();
    deps = options || {};
  }

  window.DeckPlayback = {
    init: init,
    playQueueItem: playQueueItem,
    chainTrack: chainTrack,
    trackFadeSec: function () { return TRACK_SWITCH_FADE_SEC; },
    loadQueueItemOnDeck: loadQueueItemOnDeck,
    cueTrack: cueTrackOnDeck,
    loadLocalFile: loadLocalFileOnDeck,
    loadLocalUrl: loadLocalUrlOnDeck,
    loadQueuedLocalFile: loadQueuedLocalFileOnDeck,
  };
})();
