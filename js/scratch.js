/* English summary: Implement bidirectional scratching with streaming audio and decoded buffers. */
/* scratch.js — Scratch / platine vinyle DJ (phase 11)
 *
 * Approche C — Hybride (recommandée par piped-enhancement-tasks-list.md §11) :
 *   - Mode normal : MediaElementAudioSourceNode (streaming, économique).
 *   - À l'engage (pointerdown sur la platine) : bascule vers un
 *     AudioBufferSourceNode (PCM en mémoire) → vrai scratch bidirectionnel,
 *     pitch variable. Le buffer est décodé paresseusement au 1er engage
 *     (état « chargement… »), jamais au chargement du morceau.
 *   - Au relâchement (pointerup) : rebascule vers le streaming, remet
 *     audio.currentTime à la position finale du scratch, reprend si en lecture.
 *
 * Pourquoi un AudioBufferSourceNode : seul lui permet une lecture arrière
 * sample-accurate et un playbackRate négatif (vraie platine). L'<audio>
 * HTML5 ne garantit pas playbackRate < 0 (Safari/mobile l'ignore).
 *
 * API (window.Scratch) :
 *   - enable(deck)     : crée la platine DOM + câble les Pointer Events
 *   - disable(deck)    : détache les handlers (mode IFrame)
 *   - engage(deck)     : décode le buffer + bascule vers AudioBufferSourceNode
 *   - disengage(deck)  : rebascule streaming + reprend la lecture
 *   - setRate(deck, r) : playbackRate du scratch (peut être < 0)
 *   - seek(deck, sec)  : recrée le nœud scratch à sec
 *   - isBufferReady(deck)
 *
 * Dépendances : window.AudioEngine (graphe + buffer), window.PipedStreams
 * (URL CORS-safe du flux courant). Les modules sont chargés avant scratch.js.
 *
 * Conventions : IIFE, vanilla JS, camelCase, window.Scratch exposé.
 */

(function () {
  // ===== Constantes =====
  //
  // Mappage vitesse angulaire → playbackRate. SENS multiplie la vitesse
  // angulaire (rad/ms) pour obtenir un rate de scratch perceptif. MAX_RATE
  // borne le rate (avant/arrière) — cohérent avec AudioEngine.SCRATCH_MAX_RATE.
  // SMOOTH : facteur de lissage (low-pass) du rate pour éviter le jitter
  // des Pointer Events (~60-120 Hz vs audio 44.1 kHz). Bas = réactif.
  //
  // Vrai vinyle 33⅓ rpm : 1 tour physique = 1,8 s de audio (SEC_PER_TURN).
  // Le rate naturel = vitesseAngulaire / vitesseAngulaireNominale, donc
  // SENS = SEC_PER_RAD. Sur plusieurs tours, l'avance/recul est proportionnel
  // au nombre de tours (1 tour ≈ 1,8 s), comme une vraie platine.
  var SEC_PER_TURN = 1.8;    // 1 tour de platine = 1,8 s audio (vinyle 33⅓ rpm)
  var SEC_PER_RAD = SEC_PER_TURN / (2 * Math.PI); // ~0,286 s/rad
  var SENS = SEC_PER_RAD;    // rate = angularVelocity(rad/s) × SENS
  var MAX_RATE = 3;
  var SMOOTH = 0.15;          // 0 = pas de lissage, 1 = figé

  // Rotation visuelle : la platine est TOUJOURS pilotée par la position de
  // lecture (fonction rotationForPosition ci-dessous), pendant le scratch
  // comme en streaming, avec LE MÊME facteur angulaire — SEC_PER_RAD
  // (1 tour de platine = SEC_PER_TURN s de audio, le vrai rapport vinyle).
  //  - Pendant le scratch : pos avance de dAngle(rad) × SEC_PER_RAD par move
  //    → rotation = pos / SEC_PER_RAD avance de dAngle → platine COLLÉE au
  //    doigt (1:1), aucune multiplication.
  //  - En streaming : pos avance à 1× → rotation avance à 1/SEC_PER_RAD
  //    = 3,49 rad/s = 33⅓ tours/min (le vrai rpm vinyle).
  //  - Au release : pos = audio.currentTime → rotation identique des deux
  //    côtés → aucun saut visuel. UN seul facteur partout.
  function rotationForPosition(pos) {
    if (!isFinite(pos) || pos < 0) return 0;
    return pos / SEC_PER_RAD;
  }

  // (Ancien DECODE_TIMEOUT_MS supprimé : le Promise.race/timeout cassait
  // l'état — rejetait l'appelant tout en laissant le decode tourner en
  // arrière-plan → "Erreur" puis "tombe en marche". fetch() échoue de lui-même
  // si le réseau est coupé ; on laisse donc le decode courir jusqu'au bout.)

  // Tolérance de mouvement (px) avant de considérer un vrai drag (évite les
  // micro-clics de bouge pas).
  var MOVE_THRESHOLD_PX = 3;

  // ===== Fenêtre scratch (±1 min autour du cue) =====
  // Décoder le morceau entier coûte ~100 Mo de PCM par voie (271 s mesurées :
  // 99,4 Mo). Sur Android le renderer montait à 2,3 Go et le lowmemorykiller
  // le tuait (écran figé). On ne garde donc qu'une tranche : 60 s avant et
  // 60 s après la position, redécoupée quand la tête sort de la marge.
  var WINDOW_BEFORE_S = 60;
  var WINDOW_AFTER_S = 60;
  var WINDOW_MARGIN_S = 10;   // marge avant de re-découper (évite le sur-décodage)
  var BYTE_SIZE_CACHE = {};   // url -> taille totale en octets (sonde Range)

  // États de la platine pour l'affichage (badge + attribut data-scratch-state).
  var STATE_IDLE = 'idle';
  var STATE_LOADING = 'loading';
  var STATE_ENGAGED = 'engaged';
  var STATE_ERROR = 'error';

  // ===== État par voie =====
  var platters = { A: null, B: null };

  function makeState(deck) {
    return {
      deck: deck,
      el: null,            // élément .platter
      marker: null,        // repère angulaire (.platter-marker)
      statusEl: null,      // badge d'état
      active: false,       // vrai pendant un geste de scratch (pointerdown → up)
      bufferReady: false,  // AudioBuffer décodé dispo
      loading: false,      // décodage en cours
      loadPromise: null,   // promesse du décodage en cours (réutilisée, pas recréée)
      loadVideoId: '',     // videoId pour lequel le buffer a été/est décodé
      lastUrl: '',         // URL décodée (évite de re-décoder si identical)
      windowStart: null,   // début (s, temps du morceau) de la tranche en mémoire
      windowEnd: null,     // fin (s) de la tranche en mémoire
      windowVideoId: '',   // morceau auquel la tranche appartient
      precacheStarted: false, // vrai si le préchargement auto a déjà été lancé
      lastAngle: 0,        // dernier angle (rad) du pointeur
      lastTime: 0,         // timestamp du dernier move (ms)
      smoothRate: 0,       // rate lissé (low-pass)
      rotation: 0,         // angle cumulé de la platine (rad, pour le visuel)
      rafId: null,         // boucle de rotation visuelle
    };
  }

  // ===== Helpers =====

  function $(sel, deck) {
    return document.querySelector(sel + '[data-deck="' + deck + '"]');
  }

  // Angle absolu du pointeur par rapport au centre de la platine.
  function angleFromPointer(el, clientX, clientY) {
    var rect = el.getBoundingClientRect();
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + rect.height / 2;
    return Math.atan2(clientY - cy, clientX - cx);
  }

  // Normalise un delta angulaire dans [-π, π] (pour gérer le passage -π/+π).
  function normalizeDelta(d) {
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return d;
  }

  function now() {
    return (typeof performance !== 'undefined' ? performance.now() : Date.now());
  }

  function setState(deck, st, label) {
    var p = platters[deck];
    if (!p || !p.el) return;
    p.el.setAttribute('data-scratch-state', st);
    if (p.statusEl) p.statusEl.textContent = label || st;
  }

  // Boucle de rotation visuelle : tourne la platine selon le rate courant
  // (en scratch) ou la position de lecture (en streaming). Légère (~60 Hz).
  function startRotationLoop(deck) {
    var p = platters[deck];
    if (!p || p.rafId) return;
    var lastT = now();
    function tick() {
      p.rafId = requestAnimationFrame(tick);
      var t = now();
      var dt = (t - lastT) / 1000;
      lastT = t;
      var AE = window.AudioEngine;
      if (!AE) return;
      if (AE.isScratchEngaged(deck)) {
        // En scratch : la rotation est pilotée directement par updateRate()
        // sur la base de la position (rotationForPosition) — même fonction
        // que le streaming, donc aucune discontinuité au release. Le marker
        // est déjà mis à jour dans updateRate(). On ne fait RIEN ici.
      } else {
        // En streaming : rotation liée à la position de lecture
        // (rotationForPosition — même fonction que pendant le scratch).
        var audio = AE.getDeckAudioElement(deck);
        if (audio && audio.duration && isFinite(audio.duration) && audio.duration > 0) {
          var newRot = rotationForPosition(audio.currentTime);
          if (Math.abs(newRot - p.rotation) > 0.05) {
            console.debug('[platter:' + deck + '] rotation streaming: '
              + p.rotation.toFixed(2) + 'rad → ' + newRot.toFixed(2)
              + 'rad (audio.currentTime=' + audio.currentTime.toFixed(2) + 's)');
          }
          p.rotation = newRot;
        }
      }
      if (p.marker) {
        p.marker.style.transform = 'rotate(' + p.rotation + 'rad)';
      }
    }
    p.rafId = requestAnimationFrame(tick);
  }

  function stopRotationLoop(deck) {
    var p = platters[deck];
    if (!p || !p.rafId) return;
    cancelAnimationFrame(p.rafId);
    p.rafId = null;
  }

  // ===== Décodage paresseux du buffer =====
  //
  // Au 1er engage, on doit télécharger le fichier audio complet et le
  // décoder en PCM float32 (decodeAudioData ne supporte pas le streaming).
  // On récupère l'URL CORS-safe du flux courant via PipedStreams. Si le
  // morceau change, le buffer est invalidé (clearDeckBuffer par app.js).

  function getStreamUrlForDeck(deck) {
    var PipedStreams = window.PipedStreams;
    var videoId = window.state && window.state.videoIds ? window.state.videoIds[deck] : '';
    if (window.state?.sourceKind?.[deck] === 'soundcloud' && /^\d{1,20}$/.test(videoId)) {
      return '/api/audio/' + videoId + '?src=sc';
    }
    // Gestion des fichiers locaux : on utilise la source Blob directe de l'élément audio
    if (!videoId || videoId === 'local') {
      var player = window.state && window.state.players ? window.state.players[deck] : null;
      var audioEl = player && typeof player._getAudioElement === 'function' ? player._getAudioElement() : null;
      if (audioEl && audioEl.src) {
        return audioEl.src;
      }
    }
    if (!PipedStreams || !videoId) {
      console.warn('[scratch:' + deck + '] getStreamUrlForDeck: PipedStreams=' + !!PipedStreams
        + '  videoId="' + videoId + '" → URL vide');
      return '';
    }
    var entry = PipedStreams.getCachedStream(videoId);
    if (!entry || !entry.bestAudio) {
      console.warn('[scratch:' + deck + '] getStreamUrlForDeck: pas de cache pour videoId="' + videoId + '"'
        + '  entry=' + !!entry + '  bestAudio=' + (entry && !!entry.bestAudio));
      return '';
    }
    var url = PipedStreams.getCorsSafeUrl(entry, entry.bestAudio.stream);
    console.debug('%c[scratch:' + deck + '] getStreamUrlForDeck: videoId="' + videoId + '"'
      + '  instance="' + (entry.instance || '?') + '"'
      + '  url=' + (url.length > 80 ? url.slice(0, 80) + '…' : url),
      'color:#08e');
    return url;
  }

  // ===== Fenêtre glissante =====

  function currentVideoId(deck) {
    return window.state && window.state.videoIds ? window.state.videoIds[deck] : '';
  }

  /** Position de lecture courante de la voie (s). */
  function deckPosition(deck) {
    var player = window.state && window.state.players ? window.state.players[deck] : null;
    var t = player && typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;
    return isFinite(t) && t > 0 ? t : 0;
  }

  /** Durée du morceau chargé (s), 0 si inconnue. */
  function deckDuration(deck) {
    var AE = window.AudioEngine;
    var audio = AE && typeof AE.getDeckAudioElement === 'function' ? AE.getDeckAudioElement(deck) : null;
    if (audio && isFinite(audio.duration) && audio.duration > 0) return audio.duration;
    var player = window.state && window.state.players ? window.state.players[deck] : null;
    var d = player && typeof player.getDuration === 'function' ? player.getDuration() : 0;
    return isFinite(d) && d > 0 ? d : 0;
  }

  /** Vrai si la tranche en mémoire couvre encore la position de lecture. */
  function windowIsFresh(deck, position) {
    var p = platters[deck];
    if (!p || p.windowStart === null || p.windowEnd === null) return false;
    if (p.windowVideoId !== currentVideoId(deck)) return false;
    return position >= p.windowStart + WINDOW_MARGIN_S && position <= p.windowEnd - WINDOW_MARGIN_S;
  }

  function rememberWindow(deck, sliceStartSec, sliceDurationSec, anchorSec) {
    var p = platters[deck];
    if (!p) return;
    p.windowStart = sliceStartSec;
    p.windowEnd = sliceStartSec + sliceDurationSec;
    p.windowVideoId = currentVideoId(deck);
    console.debug('%c[scratch:' + deck + '] fenêtre ' + p.windowStart.toFixed(0) + 's→'
      + p.windowEnd.toFixed(0) + 's  (anchor=' + (anchorSec || 0).toFixed(1) + 's, '
      + (sliceDurationSec * 2 * 44100 * 4 / 1024 / 1024).toFixed(0) + ' Mo PCM max)',
      'color:#08e');
  }

  // Le flux /api/audio/:id exige X-Local-Token, qu'un `fetch` nu n'envoie pas :
  // sans lui la tranche recevait un 403 JSON, dont le Content-Length (68) servait
  // de taille de morceau → découpage d'un corps d'erreur → décodage impossible →
  // relance en boucle et aucun armement. Tout passe donc par LocalAPI.fetch, qui
  // joint le jeton (et le rafraîchit sur 403).
  function scratchFetch(url, options) {
    var f = (window.LocalAPI && typeof window.LocalAPI.fetch === 'function') ? window.LocalAPI.fetch : fetch;
    return f(url, options);
  }

  /** Taille totale du flux (octets), mémorisée par URL. */
  function totalBytesOf(url) {
    if (BYTE_SIZE_CACHE[url]) return Promise.resolve(BYTE_SIZE_CACHE[url]);
    return scratchFetch(url, { headers: { Range: 'bytes=0-0' } }).then(function (res) {
      // Une réponse d'erreur n'a pas de taille de flux : son Content-Length
      // décrit le message JSON, pas l'audio.
      if (!res.ok && res.status !== 206) return 0;
      var range = res.headers.get('content-range') || '';
      var match = /\/(\d+)$/.exec(range);
      var total = match ? parseInt(match[1], 10) : 0;
      if (!total) {
        var length = res.headers.get('content-length');
        total = length ? parseInt(length, 10) : 0;
      }
      if (total > 0) BYTE_SIZE_CACHE[url] = total;
      return total;
    }).catch(function () { return 0; });
  }

  /** Télécharge une plage d'octets du flux (206 attendu). */
  function fetchByteRange(url, startByte, endByte) {
    return scratchFetch(url, { headers: { Range: 'bytes=' + startByte + '-' + endByte } })
      .then(function (res) {
        if (!res.ok && res.status !== 206) throw new Error('HTTP ' + res.status);
        return res.arrayBuffer();
      });
  }

  // Découpe et décode une tranche de ±WINDOW_* autour de `position`.
  // Renvoie null quand la source ne se prête pas au découpage (le chemin
  // historique — tee complet — reste alors utilisé).
  function loadWindow(deck, position) {
    var AE = window.AudioEngine;
    var p = platters[deck];
    if (!AE || !p || !window.Mp3Slice) return null;
    // Verrou posé après une tranche ratée : le repli complet a la main jusqu'au
    // prochain morceau (invalidateBuffer le lève).
    if (p.windowDisabled) return null;

    var player = window.state && window.state.players ? window.state.players[deck] : null;
    var playerState = player && typeof player._getState === 'function' ? player._getState() : null;
    var duration = deckDuration(deck);

    // --- Fichier local : découpe en mémoire ---
    // Les octets sont déjà là quand la machine peut les tenir ; sinon (gros
    // fichier) on les relit à la demande, au premier geste de scratch, et on
    // les garde pour cette piste — le changement de morceau les libère.
    if (playerState && (playerState.localArrayBuffer || playerState.localFile)) {
      var bytesTask = playerState.localArrayBuffer
        ? Promise.resolve(playerState.localArrayBuffer)
        : playerState.localFile.arrayBuffer().then(function (raw) {
          if (raw) playerState.localArrayBuffer = raw;
          return raw;
        }).catch(function () { return null; });
      return bytesTask.then(function (bytes) {
        // Pas d'octets : on rejette pour laisser le repli historique (tee) faire
        // son travail, plutôt que de rendre une tranche vide.
        if (!bytes) throw new Error('octets locaux indisponibles');
        var totalDur = duration || 180;
        var slice = window.Mp3Slice.sliceMp3Window(
          bytes, totalDur, position,
          WINDOW_BEFORE_S + WINDOW_AFTER_S,
          { beforeSec: WINDOW_BEFORE_S, afterSec: WINDOW_AFTER_S }
        );
        var localStart = now();
        return AE.loadDeckBufferFromBlob(deck, slice.buffer).then(function (decoded) {
          AE.setDeckBufferSliceOffset(deck, slice.sliceStartSec);
          p.bufferReady = true;
          p.loading = false;
          p.loadPromise = null;
          rememberWindow(deck, slice.sliceStartSec, slice.sliceDurationSec, position);
          console.debug('%c[scratch:' + deck + '] tranche locale PRÊTE en '
            + (now() - localStart).toFixed(0) + 'ms (offset=' + slice.sliceStartSec.toFixed(1) + 's)',
            'color:#0a0;font-weight:bold');
          if (!p.active) setState(deck, STATE_IDLE, 'Prêt');
          return decoded;
        });
      });
    }

    // --- Flux du serveur embarqué : plage HTTP bornée ---
    var url = getStreamUrlForDeck(deck);
    // Flux bornables servis par le backend (relais audio, bibliothèque du
    // dossier musique, dossier mobile) : tous acceptent Range, donc tous se
    // découpent. Les fichiers locaux choisis dans le navigateur passent par la
    // branche « octets en mémoire » ci-dessus.
    if (!url || !duration || !/\/api\/(audio|library\/file|mobile-folder\/file)/.test(url)) return null;

    var remoteStart = now();
    return totalBytesOf(url).then(function (totalBytes) {
      if (!totalBytes) return null;
      var bytesPerSec = totalBytes / duration;
      var startSec = Math.max(0, position - WINDOW_BEFORE_S);
      var endSec = Math.min(duration, position + WINDOW_AFTER_S);
      // Pré-roll d'une frame pour ne pas couper au milieu d'un en-tête MPEG.
      var startByte = Math.max(0, Math.floor(startSec * bytesPerSec) - 2048);
      var endByte = Math.min(totalBytes - 1, Math.floor(endSec * bytesPerSec));
      return fetchByteRange(url, startByte, endByte).then(function (raw) {
        var alignOffset = 0;
        if (typeof window.Mp3Slice.findFrameStart === 'function') {
          var idx = window.Mp3Slice.findFrameStart(new Uint8Array(raw), 0);
          if (idx > 0) alignOffset = idx;
        }
        var sliced = alignOffset > 0 ? raw.slice(alignOffset) : raw;
        var sliceStartSec = (startByte + alignOffset) / bytesPerSec;
        return AE.loadDeckBufferFromBlob(deck, sliced).then(function (decoded) {
          AE.setDeckBufferSliceOffset(deck, sliceStartSec);
          p.bufferReady = true;
          p.loading = false;
          p.loadPromise = null;
          rememberWindow(deck, sliceStartSec, (decoded && decoded.duration) || (endSec - startSec), position);
          console.debug('%c[scratch:' + deck + '] tranche réseau PRÊTE en '
            + (now() - remoteStart).toFixed(0) + 'ms (offset=' + sliceStartSec.toFixed(1) + 's, '
            + (sliced.byteLength / 1024).toFixed(0) + ' Ko)',
            'color:#0a0;font-weight:bold');
          if (!p.active) setState(deck, STATE_IDLE, 'Prêt');
          return decoded;
        });
      });
    });
  }

  // Lance le décodage du buffer scratch s'il n'est pas déjà prêt ou en cours.
  // RÉUTILISE la promesse en cours (p.loadPromise) : si le préchargement a déjà
  // démarré au premier 'playing', l'engage au clic attend la même promesse au
  // lieu de relancer un 2e fetch+decode. Une seule tentative par videoId/URL.
function ensureBuffer(deck) {
    var AE = window.AudioEngine;
    var p = platters[deck];
    if (!AE || !p) return Promise.reject(new Error('AudioEngine absent'));

    // === Chemins de réutilisation (instantanés) ===
    var position = deckPosition(deck);
    if (p.bufferReady && AE.getDeckBuffer(deck)) {
      if (windowIsFresh(deck, position)) {
        console.debug('%c[scratch:' + deck + '] ensureBuffer: ✓ DÉJÀ PRÊT (instantané)', 'color:#0a0;font-weight:bold');
        return Promise.resolve();
      }
      // La tête est sortie de la fenêtre (ou le morceau a changé) : on libère
      // l'ancienne tranche avant d'en décoder une nouvelle.
      console.debug('[scratch:' + deck + '] ensureBuffer: tête hors fenêtre → libération du buffer');
      if (typeof AE.clearDeckBuffer === 'function') {
        try { AE.clearDeckBuffer(deck); } catch (e) { /* ignore */ }
      }
      p.bufferReady = false;
    }
    if (p.loadPromise) {
      console.debug('%c[scratch:' + deck + '] ensureBuffer: ⟳ réutilise le décodage EN COURS'
        + '  (loading=' + p.loading + '  active=' + p.active + ')', 'color:#e80');
      return p.loadPromise;
    }

    // === Fenêtre glissante ±60 s autour de la position ===
    // Prioritaire sur le tee complet : c'est elle qui borne la mémoire.
    var windowLoad = loadWindow(deck, position);
    if (windowLoad) {
      p.loading = true;
      if (p.active) setState(deck, STATE_LOADING, 'Découpage…');
      p.loadPromise = windowLoad.then(function (decoded) {
        // Tranche impossible (taille de flux inconnue : 403, en-têtes absents) :
        // la promesse se résout SANS buffer. Sans ce repli, la platine restait
        // sans buffer et ne s'armait jamais.
        if (!decoded) {
          p.loading = false;
          p.loadPromise = null;
          p.windowStart = null;
          p.windowEnd = null;
          p.windowDisabled = true;
          console.warn('[scratch:' + deck + '] tranche sans buffer → décodage complet de secours');
          return ensureBuffer(deck);
        }
        return decoded;
      }, function (err) {
        p.loading = false;
        p.loadPromise = null;
        p.windowStart = null;
        p.windowEnd = null;
        // Une seule tentative de découpage par piste : sans ce verrou, un échec
        // de tranche relançait ensureBuffer → loadWindow → même échec, en
        // boucle, et la platine restait sur « Découpage… » sans jamais s'armer.
        p.windowDisabled = true;
        console.warn('[scratch:' + deck + '] tranche échouée → décodage complet de secours:', err && err.message);
        return ensureBuffer(deck);
      });
      return p.loadPromise;
    }

    // === Tee : réutilise le buffer déjà décodé par audio-player.js ===
    // audio-player.js fetch() une seule fois le flux → partage les octets avec
    // AudioEngine.loadDeckBufferFromBlob. Si le décodage tee est en vol (ou
    // déjà fini), on l'attend SANS relancer de 2e fetch/XHR (le throttle CDN).
    var teeBuffer = AE.getDeckBuffer(deck);
    if (teeBuffer) {
      p.bufferReady = true;
      p.loading = false;
      console.debug('%c[scratch:' + deck + '] ensureBuffer: ✓ TEE buffer récupéré (pas de re-fetch)', 'color:#0a0;font-weight:bold');
      return Promise.resolve();
    }
    var teePromise = (typeof AE.getDeckBufferLoadPromise === 'function') ? AE.getDeckBufferLoadPromise(deck) : null;
    if (teePromise) {
      p.loading = true;
      if (p.active) setState(deck, STATE_LOADING, 'Décodage…');
      console.debug('%c[scratch:' + deck + '] ensureBuffer: ⟳ TEE décodage EN COURS → on attend le tee (pas de re-fetch)'
        + '  (active=' + p.active + ')', 'color:#08e;font-weight:bold');
      p.loadPromise = teePromise.then(function (decoded) {
        // decoded=null : AudioEngine indisponible au moment du fetch → le tee
        // n'a pas décodé. On retombe sur le chemin XHR secours ci-dessous.
        if (!decoded) {
          p.loading = false;
          p.loadPromise = null;
          console.warn('[scratch:' + deck + '] ensureBuffer: tee résolu sans buffer → fallback XHR');
          return ensureBuffer(deck);
        }
        // audio-player.js libère le PCM complet après le tracé : si le tee
        // arrive sans buffer stocké, on repart sur le décodage de secours.
        if (!AE.getDeckBuffer(deck)) {
          p.loading = false;
          p.loadPromise = null;
          return ensureBuffer(deck);
        }
        p.bufferReady = true;
        p.loading = false;
        p.loadPromise = null;
        console.debug('%c[scratch:' + deck + '] ensureBuffer: ✓ TEE buffer PRÊT'
          + '  (duration=' + decoded.duration.toFixed(1) + 's'
          + '  active=' + p.active + ')',
          'color:#0a0;font-weight:bold');
        if (!p.active) setState(deck, STATE_IDLE, 'Prêt');
        return decoded;
      }, function (err) {
        p.loading = false;
        p.loadPromise = null;
        console.warn('[scratch:' + deck + '] ensureBuffer: tee décodage échoué → fallback XHR:', err && err.message);
        // On retombe sur le chemin XHR classique ci-dessous en relançant ensureBuffer.
        return ensureBuffer(deck);
      });
      return p.loadPromise;
    }

    var url = getStreamUrlForDeck(deck);
    if (!url) {
      console.error('[scratch:' + deck + '] ensureBuffer: ✗ URL vide → rejet immédiat');
      return Promise.reject(new Error('Aucun flux audio disponible pour le scratch.'));
    }
    var player = window.state && window.state.players ? window.state.players[deck] : null;
    var currentTime = (player && typeof player.getCurrentTime === 'function') ? player.getCurrentTime() : 0;
    var playerState = player && typeof player._getState === 'function' ? player._getState() : null;

    var scratchUrl = url;
    // Le shell Android n'expose pas `/api/scratch/:id` (la tranche de 3 min est
    // rejouée par ffmpeg côté desktop) : la route répond 501 avec un corps JSON,
    // que `decodeAudioData` ne sait pas décoder — après une tranche glissante
    // ratée, la platine restait donc en erreur au lieu de se rabattre. Sur
    // mobile on décode le flux lui-même, borné par `Range` dans
    // `decodeDeckBuffer`. `ReactNativeWebView` est injecté par le shell (même
    // marqueur que `queue-panel.js` / `folder-library.js`).
    if (!window.ReactNativeWebView && /\/api\/audio\//.test(url)) {
      var target = new URL(url.replace('/api/audio/', '/api/scratch/'), window.location.href);
      target.searchParams.set('t', Math.round(currentTime));
      scratchUrl = target.href;
    }

    if (p.bufferReady && p.lastUrl === scratchUrl && AE.getDeckBuffer(deck)) {
      console.debug('%c[scratch:' + deck + '] ensureBuffer: ✓ même URL déjà décodée (instantané)', 'color:#0a0');
      return Promise.resolve();
    }

    // === NOUVEAU décodage (XHR + decodeAudioData) ===
    console.debug('%c[scratch:' + deck + '] ensureBuffer: ⏳ NOUVEAU décodage démarré'
      + '  active=' + p.active
      + '  url=' + (scratchUrl.length > 70 ? scratchUrl.slice(0, 70) + '…' : scratchUrl),
      'color:#e80;font-weight:bold');
    p.loading = true;
    p.lastUrl = scratchUrl;
    if (p.active) setState(deck, STATE_LOADING, 'Chargement…');

    function onProgress(fraction) {
      if (p.active) {
        setState(deck, STATE_LOADING, '↓ ' + Math.round(fraction * 100) + '%');
      }
    }

    var t0 = now();
    var decode = AE.decodeDeckBuffer(deck, scratchUrl, onProgress).then(function (decoded) {
      p.bufferReady = true;
      p.loading = false;
      p.loadPromise = null;
      var totalMs = (now() - t0).toFixed(0);
      console.debug('%c[scratch:' + deck + '] ensureBuffer: ✓ buffer PRÊT en ' + totalMs + 'ms'
        + '  (duration=' + decoded.duration.toFixed(1) + 's'
        + '  active=' + p.active + ')',
        'color:#0a0;font-weight:bold');
      if (!p.active) setState(deck, STATE_IDLE, 'Prêt');
      return decoded;
    });

    p.loadPromise = decode.then(null, function (err) {
      p.loading = false;
      p.loadPromise = null;
      var totalMs = (now() - t0).toFixed(0);
      console.error('[scratch:' + deck + '] ensureBuffer: ✗ décodage ÉCHOUÉ après ' + totalMs + 'ms : '
        + (err && err.message || err));
      if (p.active) setState(deck, STATE_ERROR, 'Erreur');
      throw err;
    });

    return p.loadPromise;
  }

  // Préchargement silencieux : décode le buffer en arrière-plan dès le premier
  // lancement du son (événement 'playing' du deck). Objectif : au moment où
  // l'utilisateur clique la platine, le buffer est déjà en mémoire → engage
  // instantané, plus de 'Chargement…' bloquant. Idempotent : ne fait rien si
  // déjà prêt ou en cours. Appelé par app.js (hook sur 'playing').
function precache(deck) {
    var p = platters[deck];
    if (!p) return;
    var videoId = window.state && window.state.videoIds ? window.state.videoIds[deck] : '';
    // Si le morceau a changé sans invalidation explicite, on réinvalide.
    if (p.loadVideoId && p.loadVideoId !== videoId) {
      console.debug('[scratch:' + deck + '] precache: morceau changé → invalidateBuffer');
      invalidateBuffer(deck);
    }
    p.loadVideoId = videoId;
    if (p.bufferReady || p.loading || p.loadPromise) {
      return;
    }
    var isLocal = (window.state && window.state.sourceKind && window.state.sourceKind[deck] === 'local') || videoId === 'local';
    if (!videoId && !isLocal) {
      console.warn('[scratch:' + deck + '] precache: pas de videoId → skip');
      return;
    }
    // Fichier local dont les octets n'ont pas été gardés (gros fichier) : le
    // préchargement relirait tout le fichier pour rien. On le laisse au clic
    // platine, qui les relit à la demande.
    if (isLocal) {
      var player = window.state && window.state.players ? window.state.players[deck] : null;
      var playerState = player && typeof player._getState === 'function' ? player._getState() : null;
      if (playerState && playerState.localFile && !playerState.localArrayBuffer) {
        console.debug('[scratch:' + deck + '] precache: octets non gardés (gros fichier) → pas de préchargement');
        return;
      }
    }
    console.debug('%c[scratch:' + deck + '] precache: lance le décodage en arrière-plan…', 'color:#08e');
    // Lance le décodage en arrière-plan (silencieux : showLoading=false).
    ensureBuffer(deck).catch(function (err) {
      // Erreur de préchargement — silencieuse. L'engage la remontera si besoin.
      if (window.console && console.debug) {
        console.debug('[scratch] precache ' + deck + ' échoué:', err && err.message);
      }
    });
  }

  // ===== Engage / Disengage =====

function engage(deck) {
    var AE = window.AudioEngine;
    var p = platters[deck];
    if (!AE || !p || p.active) return;
    console.log('%c[scratch:' + deck + '] engage() — clic platine'
      + '  bufferReady=' + p.bufferReady
      + '  loading=' + p.loading
      + '  hasLoadPromise=' + !!p.loadPromise,
      'color:#e80;font-weight:bold');
    p.active = true;
    AE.resume().then(function () {
      if (!p.bufferReady) setState(deck, STATE_LOADING, 'Chargement…');
      return ensureBuffer(deck);
    }).then(function () {
      // ⚠️ Race fix : si l'utilisateur a relâché la platine (pointerup) avant
      // que le buffer soit prêt, on n'engage PAS le scratch — sinon le scratch
      // s'active tout seul sans que l'utilisateur tienne la platine.
      if (!p.active) {
        console.debug('%c[scratch:' + deck + '] engage: user déjà relâché → ABORT (pas de engageScratch)', 'color:#e80');
        return null;
      }
      console.log('%c[scratch:' + deck + '] engage: buffer prêt → AE.engageScratch()', 'color:#0a0');
      return AE.engageScratch(deck);
    }).then(function (res) {
      if (!res) return; // abort (user relâché avant la fin du chargement)
      p.wasPlaying = res && res.wasPlaying;
      p.smoothRate = 0;
      setState(deck, STATE_ENGAGED, 'Scratch');
      console.log('%c[scratch:' + deck + '] engage: ✓ SCRATCH ACTIF'
        + '  offset=' + (res && typeof res.offset === 'number' ? res.offset.toFixed(2) : '?') + 's'
        + '  wasPlaying=' + p.wasPlaying,
        'color:#0a0;font-weight:bold');
    }).catch(function (err) {
      p.active = false;
      setState(deck, STATE_ERROR, 'Erreur');
      console.error('[scratch:' + deck + '] engage: ✗ ÉCHEC:', err && err.message);
      flashStatus(deck, 'Scratch indisponible : ' + (err && err.message || 'erreur'));
    });
  }

function disengage(deck) {
    var AE = window.AudioEngine;
    var p = platters[deck];
    if (!AE || !p || !p.active) return;
    console.log('%c[scratch:' + deck + '] disengage() — relâchement platine', 'color:#e80');
    p.active = false;
    // ⚠️ Si le scratch n'a JAMAIS été engagé (buffer pas prêt au moment du
    // clic), on ne fait rien côté AudioEngine — on remet juste l'UI à 'Prêt'.
    // Inutile d'appeler disengageScratch qui ferait un duckDown/swap pour rien.
    if (AE.isScratchEngaged(deck)) {
      var pos = AE.getScratchPosition(deck);
      var audio = AE.getDeckAudioElement(deck);
      console.log('[scratch:' + deck + '] disengage: pos finale=' + pos.toFixed(2)
        + 's  wasPlaying=' + p.wasPlaying);
      // === LOG PRÉCIS RELEASE ===
      // p.rotation est déjà pilotée par rotationForPosition (pos/SEC_PER_RAD)
      // pendant TOUT le scratch → elle vaut déjà rotationForPosition(audio
      // .currentTime) au release. Aucun gel nécessaire : le streaming rAF
      // reprend le calcul sur la MÊME position (audio.currentTime = pos) et
      // trouve la même valeur → pas de saut visuel.
      console.debug('[platter:' + deck + '] release rotation='
        + p.rotation.toFixed(2) + 'rad  rotationFromPos='
        + rotationForPosition(pos).toFixed(2)
        + 'rad  pos=' + pos.toFixed(2) + 's  audio.currentTime='
        + (audio ? audio.currentTime.toFixed(2) : '?') + 's');
      AE.disengageScratch(deck, pos, p.wasPlaying);
    } else {
      console.debug('[scratch:' + deck + '] disengage: scratch pas engagé (buffer pas prêt) → juste UI reset');
    }
    p.smoothRate = 0;
    setState(deck, STATE_IDLE, 'Prêt');
  }

  // ===== Mise à jour du rate pendant le geste =====
  //
  // À chaque pointermove, on calcule le delta angulaire + le delta temps →
  // vitesse angulaire → rate. Low-pass pour lisser le jitter des Pointer
  // Events.

  function updateRate(deck, clientX, clientY) {
    var p = platters[deck];
    if (!p || !p.active) return;
    var AE = window.AudioEngine;
    if (!AE || !AE.isScratchEngaged(deck)) return;

    var angle = angleFromPointer(p.el, clientX, clientY);
    var t = now();
    var dt = t - p.lastTime;
    if (dt <= 0) dt = 1;
    var dAngle = normalizeDelta(angle - p.lastAngle);
    p.lastAngle = angle;
    p.lastTime = t;

    // === ROTATION CALCULÉE EN CONTINU (KISS) ===
    // La platine suit la position RÉELLE du scratch (getScratchPosition) via
    // rotationForPosition = pos / SEC_PER_RAD. Comme pos avance de
    // dAngle × SEC_PER_RAD à chaque move (rate = angularVel × SENS), la
    // rotation avance de dAngle → platine COLLÉE au doigt (1:1), le même
    // facteur que le streaming. Au release, pos = audio.currentTime →
    // p.rotation est déjà la bonne valeur → aucun saut visuel.
    var pos = AE.getScratchPosition(deck);
    var newRot = rotationForPosition(pos);
    if (Math.abs(newRot - p.rotation) > 0.05) {
      console.debug('[platter:' + deck + '] rotation scratch: '
        + p.rotation.toFixed(2) + 'rad → ' + newRot.toFixed(2)
        + 'rad (pos=' + pos.toFixed(2) + 's  dAngle=' + dAngle.toFixed(3) + 'rad)');
    }
    p.rotation = newRot;
    if (p.marker) p.marker.style.transform = 'rotate(' + p.rotation + 'rad)';

    // Vitesse angulaire (rad/ms).
    var vel = dAngle / dt;
    // Rate brut : borne pour la sécurité.
    var raw = vel * SENS * 1000; // rad/ms → rad/s * SENS
    raw = Math.max(-MAX_RATE, Math.min(MAX_RATE, raw));

    // Low-pass : smoothRate = smoothRate + (raw - smoothRate) * (1 - SMOOTH)
    p.smoothRate = p.smoothRate + (raw - p.smoothRate) * (1 - SMOOTH);

    AE.setScratchRate(deck, p.smoothRate);
  }

  // ===== Re-seek scratch (saut de position) =====
  //
  // Si l'utilisateur bouge très vite (dépasse le seuil de continuité), on
  // recrée le nœud à une nouvelle position plutôt que de forcer un rate
  // énorme. Détecté via un delta angulaire trop grand en un seul move.

  function maybeSeek(deck, clientX, clientY) {
    var p = platters[deck];
    if (!p || !p.active) return false;
    var AE = window.AudioEngine;
    if (!AE || !AE.isScratchEngaged(deck)) return false;

    var angle = angleFromPointer(p.el, clientX, clientY);
    var dAngle = normalizeDelta(angle - p.lastAngle);
    // Si on a fait plus d'1/4 de tour en un seul move → c'est un saut, pas
    // un scratch continu. On re-seek proportionnellement.
    if (Math.abs(dAngle) > Math.PI / 2) {
      var buffer = AE.getDeckBuffer(deck);
      if (!buffer) return false;
      var cur = AE.getScratchPosition(deck);
      // 1 tour complet = toute la durée du morceau (rendu intuitif).
      var ratio = dAngle / (2 * Math.PI);
      var next = cur + ratio * buffer.duration;
      next = Math.max(0, Math.min(next, buffer.duration));
      AE.seekScratch(deck, next);
      p.lastAngle = angle;
      p.lastTime = now();
      return true;
    }
    return false;
  }

  // ===== Câblage Pointer Events =====

  function wirePointerEvents(deck) {
    var p = platters[deck];
    if (!p || !p.el) return;
    var el = p.el;

    // touch-action: none → le navigateur ne scroll pas pendant le scratch.
    el.style.touchAction = 'none';

    function onDown(e) {
      // Ignore si bouton droit / middle.
      if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      p.lastAngle = angleFromPointer(el, e.clientX, e.clientY);
      p.lastTime = now();
      p._startX = e.clientX;
      p._startY = e.clientY;
      p._moved = false;
      engage(deck);
    }

    function onMove(e) {
      if (!p.active && p._startX != null) {
        // Seuil de mouvement avant de considérer un vrai drag.
        var dx = e.clientX - p._startX;
        var dy = e.clientY - p._startY;
        if (Math.sqrt(dx * dx + dy * dy) < MOVE_THRESHOLD_PX) return;
      }
      // Scratch continu purement basé sur le rate (accumulation de position
      // dans AudioEngine.setScratchRate). Pas de saut de position : les
      // multi-tours avancent/reculent proportionnellement au nombre de tours,
      // comme une vraie platine (1 tour ≈ SEC_PER_TURN s de audio).
      updateRate(deck, e.clientX, e.clientY);
    }

    function onUp(e) {
      if (el.hasPointerCapture && el.hasPointerCapture(e.pointerId)) {
        el.releasePointerCapture(e.pointerId);
      }
      p._startX = null;
      disengage(deck);
    }

    function onCancel(e) {
      onUp(e);
    }

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
    el.addEventListener('lostpointercapture', onCancel);

    // Stocke les handlers pour pouvoir les retirer (disable).
    p._handlers = { down: onDown, move: onMove, up: onUp, cancel: onCancel };
  }

  // ===== Construction de la platine DOM =====
  //
  // La structure HTML attendue dans index.html :
  //   <div class="deck-scratch" data-deck="A">
  //     <div class="platter" data-deck="A">
  //       <div class="platter-marker"></div>
  //     </div>
  //     <span class="platter-status">—</span>
  //   </div>
  // Si la platine n'existe pas, on la crée ici (robustesse).

  function ensurePlatterDOM(deck) {
    var root = $('.deck-scratch', deck);
    if (!root) return null;
    var platter = root.querySelector('.platter');
    if (!platter) {
      platter = document.createElement('div');
      platter.className = 'platter';
      platter.setAttribute('data-deck', deck);
      root.insertBefore(platter, root.firstChild);
    }
    var marker = platter.querySelector('.platter-marker');
    if (!marker) {
      marker = document.createElement('div');
      marker.className = 'platter-marker';
      platter.appendChild(marker);
    }
    var status = root.querySelector('.platter-status');
    if (!status) {
      status = document.createElement('span');
      status.className = 'platter-status';
      status.textContent = '—';
      root.appendChild(status);
    }
    return { root: root, platter: platter, marker: marker, status: status };
  }

  function enable(deck) {
    var dom = ensurePlatterDOM(deck);
    if (!dom) return false;
    if (!platters[deck]) platters[deck] = makeState(deck);
    var p = platters[deck];
    p.el = dom.platter;
    p.marker = dom.marker;
    p.statusEl = dom.status;
    wirePointerEvents(deck);
    setState(deck, STATE_IDLE, 'Prêt');
    startRotationLoop(deck);
    return true;
  }

  function disable(deck) {
    var p = platters[deck];
    if (!p) return;
    stopRotationLoop(deck);
    // Désengage proprement si un scratch était actif.
    if (p.active) {
      try { disengage(deck); } catch (e) {}
    }
    if (p._handlers && p.el) {
      var h = p._handlers;
      p.el.removeEventListener('pointerdown', h.down);
      p.el.removeEventListener('pointermove', h.move);
      p.el.removeEventListener('pointerup', h.up);
      p.el.removeEventListener('pointercancel', h.cancel);
      p.el.removeEventListener('lostpointercapture', h.cancel);
    }
    p.el = null;
    p._handlers = null;
  }

  // ===== Divers =====

  // Réutilise la zone de statut sync (comme cue/loop) pour flasher un
  // message d'erreur scratch.
  function flashStatus(deck, msg) {
    var statusEl = document.getElementById('sync-status');
    if (statusEl) {
      statusEl.textContent = msg;
      statusEl.hidden = false;
      clearTimeout(statusEl._t);
      statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
    }
  }

  function setRate(deck, rate) { window.AudioEngine && window.AudioEngine.setScratchRate(deck, rate); }
  function seek(deck, sec) { window.AudioEngine && window.AudioEngine.seekScratch(deck, sec); }
  function isBufferReady(deck) { return !!(platters[deck] && platters[deck].bufferReady); }

  // Invalide le buffer (changement de morceau). Appelé par app.js.
  function invalidateBuffer(deck) {
    var p = platters[deck];
    if (!p) return;
    p.bufferReady = false;
    p.loading = false;
    p.loadPromise = null;
    p.lastUrl = '';
    p.precacheStarted = false;
    p.windowStart = null;
    p.windowEnd = null;
    p.windowVideoId = '';
    p.windowDisabled = false;
    BYTE_SIZE_CACHE = {};
    if (window.AudioEngine && typeof window.AudioEngine.clearDeckBuffer === 'function') {
      try { window.AudioEngine.clearDeckBuffer(deck); } catch (e) {}
    }
    setState(deck, STATE_IDLE, 'Prêt');
  }

  // ===== API publique =====
  window.Scratch = {
    enable: enable,
    disable: disable,
    engage: engage,
    disengage: disengage,
    setRate: setRate,
    seek: seek,
    isBufferReady: isBufferReady,
    invalidateBuffer: invalidateBuffer,
    precache: precache,
    STATE: { IDLE: STATE_IDLE, LOADING: STATE_LOADING, ENGAGED: STATE_ENGAGED, ERROR: STATE_ERROR },
  };
})();
