/* English summary: Playback entry points — queue row play, local file/URL loading, cue. */
/* js/deck-playback.js — Lecture : ligne de playlist, fichiers locaux, cue
 *
 * Surface extraite de `app.js` (étape 5 de `improve-app.js.md`) :
 *   - `play(intent)` : LE chemin de lecture. Charge si besoin, se place au début
 *     de la plage, borne la fin, joue, puis fond. Un seul classement d'erreur,
 *     un seul fondu.
 *   - `playQueueItem` : ▶ d'une ligne de playlist. Choisit la voie, décide de la
 *     bascule, puis passe par `play`. Le mix automatique n'est jamais désarmé :
 *     `adopt()` fait suivre la tête de liste (`keepMix`).
 *   - `next(deck)` : enchaînement d'une piste de compilation. La voie porte sa
 *     suite (`DeckRuntime.next`) ; ici on la consomme et on repasse par `play`.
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
 * Contrat : `window.DeckPlayback = { init, play, next, playQueueItem,
 * loadQueueItemOnDeck, cueTrack, loadLocalFile, loadLocalUrl,
 * loadQueuedLocalFile }`.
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

  // ===== Un seul chemin pour lancer une source sur une voie ================

  function spanOf(entry) {
    var from = Math.max(0, Number(entry && entry.cueAt) || 0);
    var to = Math.max(0, Number(entry && entry.cueEndAt) || 0);
    return { from: from, to: to > from ? to : null };
  }

  function entryKey(entry) {
    var runtime = window.DeckRuntime;
    return runtime && typeof runtime.keyOf === 'function' ? runtime.keyOf(entry) : '';
  }

  function deckHolding(key) {
    var runtime = window.DeckRuntime;
    return runtime && key ? (runtime.find(key) || '') : '';
  }

  // Lance une source sur une voie : charge si nécessaire, se place au début de
  // la plage, borne la fin, joue, puis fond. C'est le SEUL endroit qui charge,
  // qui cherche une position, qui pose une borne et qui classe une erreur — la
  // lecture manuelle et l'enchaînement d'une compilation passent par ici.
  //
  //   intent = { entry, deck, span, from, seconds, owner, reuse }
  //     span    { from, to } ; par défaut le cue de l'entrée
  //     from    voie sortante (null : aucun fondu de crossfader)
  //     seconds durée du fondu (0 : coupe nette)
  //     owner   'manual' | 'chain' — enregistré par `DeckRuntime`
  //     reuse   réutiliser la source si la voie porte DÉJÀ ce fichier
  function play(intent) {
    var entry = intent && intent.entry;
    var deck = intent && intent.deck;
    if (!entry || (deck !== 'A' && deck !== 'B')) return Promise.resolve(false);
    var span = intent.span || spanOf(entry);
    var from = intent.from === 'A' || intent.from === 'B' ? intent.from : null;
    var seconds = Math.max(0, Number(intent.seconds) || 0);
    var owner = intent.owner || 'manual';
    var runtime = window.DeckRuntime;
    var generation = ++playGeneration;
    var key = entryKey(entry);
    // La source est déjà sur CETTE voie : on ne recharge pas (un rechargement
    // repart de 0 et peut échouer sur un flux expiré), on se replace au cue.
    var reuse = intent.reuse === true && !!key && deckHolding(key) === deck;

    S().stopAt[deck] = null;
    S().playbackErrors[deck] = null;
    if (from) S().stopAt[from] = null;
    // Sans voie sortante, le crossfader se cale sur la voie qui joue : sinon il
    // resterait sur une voie muette et le morceau serait inaudible.
    if (!from && Mixer && typeof Mixer.setCrossfade === 'function') {
      Mixer.setCrossfade(deck === 'B' ? 100 : 0);
    }

    var fadeOut = false;
    if (reuse && seconds > 0 && AudioEngine && typeof AudioEngine.fadeDeck === 'function') {
      var held = S().players[deck];
      fadeOut = !!(held && Number(held.getPlayerState()) === STATE.PLAYING);
    }

    // Déverrouillage du DSP dans la pile du clic, avant tout await réseau.
    var unlock = S().resolvedMode === 'piped' || entry.src === 'local'
      ? (AudioEngine && typeof AudioEngine.resume === 'function' ? AudioEngine.resume() : Promise.resolve())
      : Promise.resolve();

    return Promise.resolve(unlock)
      .then(function () { return fadeOut ? AudioEngine.fadeDeck(deck, 0, seconds) : null; })
      .then(function () { return reuse ? true : loadQueueItemOnDeck(deck, entry); })
      .then(function (loaded) {
        if (!loaded) throw new Error('La piste n’a pas pu être chargée.');
        var player = S().players[deck];
        if (!player || typeof player.playVideo !== 'function') throw new Error('Lecteur indisponible.');
        // Se placer sur le début de la plage AVANT de lancer la lecture : une
        // piste de compilation commence à `cueAt`, jamais à 0. Le lecteur retient
        // la demande si la source n'est pas encore chargée.
        if (span.from > 0 && typeof player.seekTo === 'function') {
          try { player.seekTo(span.from); } catch (err) { /* seek différé par le lecteur */ }
        }
        S().stopAt[deck] = span.to;
        if (span.to) deps.startStopAtWatch();
        // La source chargée devient la vérité des voies, avec sa plage et sa
        // suite : c'est ce que lisent la popup et le mix, personne ne le devine.
        if (runtime) {
          runtime.set(deck, {
            key: key,
            span: { from: span.from, to: span.to },
            owner: owner,
            next: owner === 'chain' ? (intent.next !== undefined ? intent.next : (entry.trackNext || null)) : null,
          });
        }
        // On demande la lecture sans attendre qu'elle démarre : un échec est
        // signalé par le bandeau de la voie, jamais par un blocage.
        return Promise.resolve(player.playVideo()).catch(function (err) {
          if (generation === playGeneration) {
            deps.showDeckError(deck, (err && err.message) || 'La piste ne démarre pas.');
          }
          return false;
        }).then(function (played) {
          // La nouvelle piste remonte en douceur (même durée que la sortie).
          if (fadeOut && AudioEngine) AudioEngine.fadeDeck(deck, 1, seconds);
          return played;
        });
      })
      .then(function (played) {
        // `playVideo()` peut rendre `undefined` : seul `false` veut dire échec.
        if (played === false || generation !== playGeneration) return played;
        if (!from) return true;
        return fadeCrossfaderToDeck(deck, seconds, generation).then(function (faded) {
          if (faded && generation === playGeneration) {
            var outgoing = S().players[from];
            if (outgoing && typeof outgoing.pauseVideo === 'function') outgoing.pauseVideo();
            S().stopAt[from] = null;
          }
          return faded;
        });
      });
  }

  // Enchaînement : la voie propriétaire `chain` sait quelle suite jouer. Le
  // pointeur est consommé UNE fois (deux ticks ne peuvent pas enchaîner deux
  // fois la même piste), puis converti en plage par la popup — seule à connaître
  // la structure d'une compilation.
  function next(deck) {
    var runtime = window.DeckRuntime;
    var record = runtime && typeof runtime.get === 'function' ? runtime.get(deck) : null;
    if (!record || record.owner !== 'chain' || !record.next) return false;
    var step = record.next;
    runtime.set(deck, { next: null });
    var QP = window.QueuePanel;
    var built = QP && typeof QP.chapterStep === 'function' ? QP.chapterStep(step) : null;
    if (!built || !built.entry) return false;
    // La suite démarre sur l'AUTRE voie, en fondu ; la sortante s'arrête après.
    // Aucun mix, aucune reprise de liste.
    var target = otherDeck(deck);
    play({
      entry: built.entry, deck: target, from: deck,
      seconds: TRACK_SWITCH_FADE_SEC, owner: 'chain', next: built.next,
    }).catch(function (err) {
      // Sans enchaînement, la voie sortante s'arrête normalement.
      var outgoing = S().players[deck];
      if (outgoing && typeof outgoing.pauseVideo === 'function') outgoing.pauseVideo();
      deps.showDeckError(target, (err && err.message) || 'La piste suivante ne démarre pas.');
      return false;
    });
    return true;
  }

  // ▶ d'une ligne de playlist : choisit la voie, prépare la bascule, puis passe
  // par `play`. La suite de la liste (mix automatique) est décidée après.
  function playQueueItem(item) {
    if (!item) return Promise.resolve(false);
    // Une piste de compilation (`track`) se joue SEULE : ni fondu annoncé par le
    // mix, ni reprise de liste. Sans ça, `adopt()` reprenait la tête de liste,
    // effaçait la borne d'arrêt et le morceau demandé n'était plus celui qu'on
    // entendait.
    var single = item.track === true;
    var handoff = single ? null : chooseQueuePlayHandoff();
    var from = handoff ? handoff.from : null;
    var key = entryKey(item);
    // Piste de compilation : la voie qui porte déjà le fichier se replace au
    // cue ; sinon la voie libre.
    var deck = single ? (deckHolding(key) || freeDeck()) : handoff.to;
    var fadeSec = Math.max(0, Number(handoff ? handoff.fadeSec : 0) || 4);
    if (from) S().stopAt[from] = null;

    if (single) {
      var mixModule = window.PlaylistMix;
      if (mixModule && typeof mixModule.stop === 'function') mixModule.stop({ keepPlaying: true });
      // L'autre voie s'efface en douceur au lieu d'être coupée net.
      var otherDeckId = otherDeck(deck);
      var other = S().players[otherDeckId];
      if (other && typeof other.pauseVideo === 'function') {
        if (TRACK_SWITCH_FADE_SEC > 0 && Number(other.getPlayerState()) === STATE.PLAYING
          && AudioEngine && typeof AudioEngine.fadeDeck === 'function') {
          AudioEngine.fadeDeck(otherDeckId, 0, TRACK_SWITCH_FADE_SEC).then(function () {
            var p = S().players[otherDeckId];
            if (p && typeof p.pauseVideo === 'function') p.pauseVideo();
          });
        } else {
          other.pauseVideo();
        }
      }
      S().stopAt[otherDeckId] = null;
    }

    // Fondu déjà en vol côté mix : la voie sortante n'est pas au repos, on
    // repart de son niveau au lieu de la faire sauter au début.
    if (handoff && handoff.fading && from && AudioEngine && typeof AudioEngine.rampCrossfade === 'function') {
      var sourcePercent = from === 'B' ? 1 : 0;
      AudioEngine.rampCrossfade(sourcePercent, 0.12);
      if (Mixer && typeof Mixer.setCrossfade === 'function') Mixer.setCrossfade(sourcePercent * 100, { apply: false });
    }

    // L'enchaînement n'est plus un état à part : `play` enregistre la suite sur
    // la voie (`DeckRuntime.next`), et `stopAtTick` n'a qu'à lire le
    // propriétaire de la voie pour savoir qu'il y a quelque chose à enchaîner.
    return play({
      entry: item,
      deck: deck,
      from: from,
      seconds: single ? TRACK_SWITCH_FADE_SEC : fadeSec,
      owner: single ? 'chain' : 'manual',
      reuse: single,
    }).then(function (played) {
      if (played === false || !from) return played;
      // Le mix n'a jamais été arrêté : la tête de liste suit le morceau demandé
      // et l'enchaînement reprend au suivant.
      var playlistMix = window.PlaylistMix;
      if (handoff && handoff.keepMix && playlistMix && typeof playlistMix.adopt === 'function'
        && playlistMix.adopt(item, deck)) return played;
      if (playlistMix && typeof playlistMix.resumeFrom === 'function') {
        return Promise.resolve(playlistMix.resumeFrom(item, deck)).then(function (status) {
          if (!status) throw new Error('Le mix automatique n’a pas pu reprendre après cette piste.');
          return played;
        });
      }
      return played;
    }).catch(function (err) {
      // Le chargement manuel a échoué : le mix reprend son cours au lieu de
      // rester figé sur une prise de main qui n'aboutira jamais.
      var mixModule = window.PlaylistMix;
      if (mixModule && typeof mixModule.release === 'function') mixModule.release();
      deps.showDeckError(deck, (err && err.message) || 'Impossible de lire cette piste de la playlist.');
      var FL = window.FolderLibrary;
      if (item.src === 'local' && !(FL && typeof FL.hasFolder === 'function' && FL.hasFolder())
        && window.QueuePanel && typeof window.QueuePanel.showFolderAssociation === 'function') {
        window.QueuePanel.showFolderAssociation();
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
    play: play,
    next: next,
    playQueueItem: playQueueItem,
    trackFadeSec: function () { return TRACK_SWITCH_FADE_SEC; },
    loadQueueItemOnDeck: loadQueueItemOnDeck,
    cueTrack: cueTrackOnDeck,
    loadLocalFile: loadLocalFileOnDeck,
    loadLocalUrl: loadLocalUrlOnDeck,
    loadQueuedLocalFile: loadQueuedLocalFileOnDeck,
  };
})();
