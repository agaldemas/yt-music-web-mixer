/* English summary: Run automatic A/B playlist playback with paused preloading and crossfades. */
/* playlist-mix.js — Mix autonome de la playlist sur les deux voies
 *
 * Enchaîne les entrées de la playlist dans l'ordre en alternant A → B → A,
 * avec un crossfade equal-power de `fadeSec` secondes. La piste suivante est
 * déjà chargée en pause sur l'autre voie pendant que la courante joue : le
 * fondu ne dépend jamais d'une extraction en cours.
 *
 * Décisions (cf. piped-enhancement-tasks-list.md §28) :
 *   - la playlist est un SNAPSHOT au démarrage, rien n'est retiré ;
 *   - la voie A démarre toujours, crossfader ramené à 0 ;
 *   - la fin d'une entrée est `cueEndAt` si défini, sinon la durée du fichier ;
 *   - uniquement en mode DJ (piped) : le mode est basculé avant de démarrer.
 *
 * Le module ne touche pas au DOM : il publie `status()` et QueuePanel l'affiche.
 */
(function () {
  'use strict';

  var OTHER = { A: 'B', B: 'A' };
  var DEFAULTS = { tickMs: 250, leadMs: 150, durationTimeoutMs: 20000 };
  // Cue de fin dépassé (seek au-delà, ou fin de piste détectée alors que la
  // voie joue encore) : on enchaîne tout de suite, avec un fondu très court
  // pour ne pas produire de clic. Voie déjà silencieuse : bascule sèche.
  var FORCED_FADE_SEC = 0.35;

  var state = {
    running: false,
    order: [],
    // Position dans la playlist complète, parallèle à `order` : le mix ne joue
    // que les entrées cochées, l'UI surligne des lignes par leur position.
    positions: [],
    idx: -1,
    deck: 'A',
    fadeSec: 4,
    fading: false,
    skipped: 0,
    ready: { A: false, B: false },
    expected: { A: null, B: null },
    fin: { A: 0, B: 0 },
    retrying: false,
    lastRetryAt: 0,
    timer: null,
    gen: 0,
    hint: '',
    onChange: null,
  };
  var timing = Object.assign({}, DEFAULTS);
  var pending = []; // timeouts du fondu en cours, annulés par stop()

  function cfg() { return window.YT_CONFIG || {}; }
  function app() { return window.YTMixerApp || {}; }
  function mixer() { return window.YTMixer || {}; }
  function engine() { return window.AudioEngine || {}; }

  function player(deck) {
    var s = window.state;
    return s && s.players ? s.players[deck] || null : null;
  }

  function clampFade(n) {
    var v = Math.round(Number(n));
    if (!Number.isFinite(v)) v = cfg().PLAYLIST_MIX_FADE_SEC_DEFAULT || 4;
    var lo = cfg().PLAYLIST_MIX_FADE_SEC_MIN || 1;
    var hi = cfg().PLAYLIST_MIX_FADE_SEC_MAX || 15;
    return Math.max(lo, Math.min(hi, v));
  }

  function loadFadeSec() {
    try {
      var raw = window.localStorage.getItem(cfg().STORAGE_KEYS.PLAYLIST_MIX_FADE_SEC);
      if (raw !== null) return clampFade(raw);
    } catch (_) { /* ignore */ }
    return clampFade(cfg().PLAYLIST_MIX_FADE_SEC_DEFAULT);
  }

  function setFadeSec(n) {
    state.fadeSec = clampFade(n);
    try {
      window.localStorage.setItem(cfg().STORAGE_KEYS.PLAYLIST_MIX_FADE_SEC, String(state.fadeSec));
    } catch (_) { /* ignore */ }
    return state.fadeSec;
  }

  function entryKey(entry) {
    if (!entry) return null;
    return entry.src + ':' + (entry.path || entry.id || entry.url || '');
  }

  function titleOf(entry) {
    if (!entry) return '';
    return entry.title || entry.path || entry.id || '';
  }

  // Une entrée décochée dans la popup reste dans la playlist mais n'est pas
  // lue par le mix.
  function includedOf(rows) {
    return (rows || []).filter(function (row) { return row && row.included !== false; });
  }

  function positionOf(rows, entry) {
    var key = entryKey(entry);
    for (var i = 0; i < rows.length; i++) {
      if (entryKey(rows[i]) === key) return i;
    }
    return -1;
  }

  function endOf(entry, deck) {
    if (!entry) return 0;
    var cueAt = Math.max(0, Number(entry.cueAt) || 0);
    var cueEnd = Number(entry.cueEndAt) || 0;
    // Cue de fin programmé : `0` = aucune borne, donc la fin du morceau.
    if (cueEnd > cueAt) return cueEnd;
    if (state.fin[deck] > 0) return state.fin[deck];
    var p = player(deck);
    var d = p && typeof p.getDuration === 'function' ? Number(p.getDuration()) : 0;
    if (!(d > 0)) d = Number(entry.duration) || 0;
    if (d > 0) state.fin[deck] = d; // mémorisé : un getDuration() à 0 pendant un
                                    // rebuffer ne doit pas bloquer l'enchaînement
    return d > 0 ? d : 0;
  }

  function notify() {
    if (typeof state.onChange === 'function') {
      try { state.onChange(status()); } catch (_) { /* UI seulement */ }
    }
  }

  function status() {
    var FL = window.FolderLibrary;
    var localCount = state.order.filter(function (e) { return e && e.src === 'local'; }).length;
    return {
      running: state.running,
      index: state.idx,
      total: state.order.length,
      deck: state.deck,
      fading: state.fading,
      skipped: state.skipped,
      fadeSec: state.fadeSec,
      title: titleOf(state.order[state.idx]),
      next: titleOf(state.order[state.idx + 1]),
      // Positions dans la playlist complète (les entrées décochées ne sont pas
      // dans `order`, donc `index` et `position` diffèrent).
      position: Number.isInteger(state.positions[state.idx]) ? state.positions[state.idx] : state.idx,
      nextPosition: Number.isInteger(state.positions[state.idx + 1]) ? state.positions[state.idx + 1] : null,
      // MP3 locaux sans source utilisable : la ligne d'état le dit.
      folderMissing: !!(localCount && !(FL && typeof FL.hasFolder === 'function' && FL.hasFolder())
        && !(window.MusicLibrary && typeof window.MusicLibrary.available === 'function' && window.MusicLibrary.available())),
      hint: state.hint || '',
    };
  }

  function later(fn, ms) {
    var gen = state.gen;
    var id = window.setTimeout(function () {
      pending = pending.filter(function (x) { return x !== id; });
      if (!state.running || gen !== state.gen) return;
      fn();
    }, ms);
    pending.push(id);
    return id;
  }

  function clearPending() {
    pending.forEach(function (id) { window.clearTimeout(id); });
    pending = [];
  }

  // ===== Chargement d'une entrée sur une voie (en pause) =====================

  function waitDuration(deck) {
    return new Promise(function (resolve) {
      var started = Date.now();
      (function poll() {
        if (!state.running) return resolve(false);
        var p = player(deck);
        var d = p && typeof p.getDuration === 'function' ? Number(p.getDuration()) : 0;
        if (Number.isFinite(d) && d > 0) return resolve(true);
        if (Date.now() - started >= timing.durationTimeoutMs) return resolve(false);
        window.setTimeout(poll, 300);
      })();
    });
  }

  // Priorité au fichier local, puis YouTube/SoundCloud, puis lien web direct.
  function loadEntry(index, deck) {
    var entry = state.order[index];
    var p = player(deck);
    if (!entry || !p) return Promise.resolve(false);
    var loadGeneration = state.gen;
    var key = entryKey(entry);
    state.ready[deck] = false;
    state.fin[deck] = 0;
    state.expected[deck] = key;

    var cueAt = Math.max(0, Number(entry.cueAt) || 0);
    var FL = window.FolderLibrary;
    var ML = window.MusicLibrary;
    var baseName = String(entry.path || '').split('/').pop();
    var localFile = entry.src === 'local' && FL && FL.hasFolder() ? FL.resolve(entry.path) : Promise.resolve(null);

    return Promise.resolve(localFile)
      .then(function (file) {
        if (file) {
          // loadLocalFile démarre la lecture : on recale en pause au cue.
          return Promise.resolve(app().loadLocalFile(deck, file)).then(function () {
            if (typeof p.pauseVideo === 'function') p.pauseVideo();
            if (cueAt > 0 && typeof p.seekTo === 'function') p.seekTo(cueAt);
            return true;
          });
        }
        // MP3 d'un disque (clé USB…) : le backend local le sert, aucun geste
        // navigateur nécessaire — la playlist enregistrée joue dès ▶.
        if (entry.src === 'local' && ML && ML.available() && typeof app().loadLocalUrl === 'function') {
          return ML.playableUrl(entry.path).then(function (url) {
            return Promise.resolve(app().loadLocalUrl(deck, url, baseName)).then(function () {
              if (typeof p.pauseVideo === 'function') p.pauseVideo();
              if (cueAt > 0 && typeof p.seekTo === 'function') p.seekTo(cueAt);
              return true;
            });
          });
        }
        if (entry.src === 'yt' || entry.src === 'sc') {
          return Promise.resolve(app().cueTrack(deck, {
            provider: entry.src === 'sc' ? 'soundcloud' : 'youtube',
            id: entry.id,
            url: entry.url || '',
            title: entry.title || '',
            duration: Number(entry.duration) || 0,
          }, cueAt)).then(function () { return true; });
        }
        if (entry.url) {
          return Promise.resolve(app().cueTrack(deck, {
            provider: 'youtube', id: entry.url, url: entry.url, title: entry.title || '', duration: 0,
          }, cueAt)).then(function () { return true; });
        }
        return false;
      })
      .then(function (ok) { return ok ? waitDuration(deck) : false; })
      .then(function (ok) {
        if (loadGeneration !== state.gen || !state.running || state.expected[deck] !== key) return false;
        state.ready[deck] = !!ok;
        return !!ok;
      })
      .catch(function () {
        if (loadGeneration === state.gen && state.expected[deck] === key) state.ready[deck] = false;
        return false;
      });
  }

  // ===== Interruption ========================================================

  // Seuls deux signaux arrêtent le mix : un scratch engagé sur la voie qui
  // joue, et un AUTRE morceau chargé dans cette voie. Déplacer la position
  // dans le morceau (seek) n'est pas une interruption : l'enchaînement suit la
  // liste jusqu'au cue de fin programmé, ou jusqu'à la fin du morceau si ce
  // cue vaut 0.
  function interrupted() {
    var deck = state.deck;
    var s = window.state;
    var entry = state.order[state.idx];
    if (!s || !entry) return false;
    if (engine().isScratchEngaged && engine().isScratchEngaged(deck)) return true;
    if (entry.src === 'local') {
      var name = String(entry.path || '').split('/').pop();
      var file = s.localFiles ? s.localFiles[deck] : null;
      return !file || String(file.name || '') !== name;
    }
    if (entry.src === 'yt') return String(s.videoIds ? s.videoIds[deck] : '') !== String(entry.id);
    return false; // SoundCloud : l'identifiant de voie est une URL, pas comparable
  }

  // ===== Transitions ========================================================

  // Relance la voie (état CUED / UNSTARTED) : un play() perdu au démarrage ne
  // doit pas laisser le mix silencieux. Une pause explicite n'est pas combattue.
  function ensurePlaying(deck) {
    var now = Date.now();
    if (now - state.lastRetryAt < 1000) return;
    state.lastRetryAt = now;
    var p = player(deck);
    if (!p) return;
    Promise.resolve(p.playVideo()).catch(function () { /* tick retentera */ });
  }

  // Recharge la piste suivante sur la voie libre et enchaîne dès qu'elle est
  // prête. Un préchargement lent ne doit JAMAIS arrêter le mix : on retente.
  function retryNext(nextIdx, to, force) {
    var now = Date.now();
    if (state.retrying || now - state.lastRetryAt < 1000) return;
    state.lastRetryAt = now;
    state.retrying = true;
    loadEntry(nextIdx, to).then(function (ok) {
      state.retrying = false;
      notify();
      if (!ok || !state.running) return;
      // Prête : on enchaîne. `force` = la voie sortante est déjà finie, donc
      // bascule directe sans fondu dans le vide.
      transition(switchDuration(force));
    });
  }

  function advance(force) {
    var to = OTHER[state.deck];
    var nextIdx = state.idx + 1;
    if (nextIdx >= state.order.length) {
      // Dernière entrée de la liste : on s'arrête seulement quand elle est
      // réellement finie (fin naturelle, seek au-delà du cue, ou fin du fichier).
      if (force) stop();
      return;
    }
    if (!state.ready[to] || !player(to)) { retryNext(nextIdx, to, force); return; }
    transition(switchDuration(force));
  }

  // Durée de la bascule : fondu normal, ou bascule quasi immédiate quand la
  // fin est déjà dépassée (`force`). La voie sortante encore audible reçoit un
  // fondu très court pour éviter le clic.
  function switchDuration(force) {
    if (!force) return state.fadeSec;
    var p = player(state.deck);
    var ps = p && typeof p.getPlayerState === 'function' ? p.getPlayerState() : 0;
    return ps === 1 ? FORCED_FADE_SEC : 0;
  }

  // Bascule vers la voie libre. `dur = 0` : la voie sortante est déjà
  // silencieuse (morceau fini), on ne fait pas de fondu dans le vide.
  function transition(dur) {
    var from = state.deck;
    var to = OTHER[from];
    var nextIdx = state.idx + 1;
    if (nextIdx >= state.order.length) { stop(); return; }
    if (!state.ready[to] || !player(to)) { retryNext(nextIdx, to, dur === 0); return; }

    state.fading = true;
    var target = to === 'B' ? 100 : 0;

    // La voie entrante démarre à gain nul : aucun son ne fuit avant la courbe.
    if (engine().resume) engine().resume();
    Promise.resolve(player(to).playVideo()).catch(function () { /* tick tranchera */ });

    // 150 ms : le buffer de la voie entrante est déjà rempli (preload), ce
    // délai absorbe la latence de play() sans trou audible.
    later(function () {
      if (dur > 0 && engine().rampCrossfade) {
        engine().rampCrossfade(target / 100, dur);
        // Affichage seulement : la courbe est déjà planifiée dans le graphe.
        if (mixer().setCrossfade) mixer().setCrossfade(target, { apply: false });
      } else {
        if (engine().applyCrossfade) engine().applyCrossfade(target / 100);
        if (mixer().setCrossfade) mixer().setCrossfade(target);
      }

      later(function () { finishSwitch(from, to, nextIdx); }, Math.max(0, dur * 1000));
    }, timing.leadMs);
  }

  function finishSwitch(from, to, nextIdx) {
    var pFrom = player(from);
    if (pFrom && typeof pFrom.pauseVideo === 'function') pFrom.pauseVideo();
    if (window.state && window.state.stopAt) window.state.stopAt[from] = null;
    state.idx = nextIdx;
    state.deck = to;
    state.fading = false;
    if (mixer().applyVolumes) mixer().applyVolumes();
    notify();
    // Précharge la piste d'après sur la voie libérée, sans bloquer le tick.
    loadEntry(state.idx + 1, from).then(notify);
  }

  function tick() {
    if (!state.running || state.fading) return;
    var deck = state.deck;
    var p = player(deck);
    var entry = state.order[state.idx];
    if (!p || !entry) return;
    if (interrupted()) { stop(); return; }

    var fin = endOf(entry, deck);
    var t = Number(p.getCurrentTime()) || 0;
    var ps = typeof p.getPlayerState === 'function' ? p.getPlayerState() : 1;
    var isLast = state.idx + 1 >= state.order.length;

    // Durée/cue de fin atteints — y compris quand l'onglet a été throttlé et
    // que le seuil de fondu a été sauté, ou après un seek au-delà du cue.
    if (fin > 0 && t >= fin) {
      if (isLast) stop(); else advance(true);
      return;
    }
    // Le lecteur signale la fin : on enchaîne même si le seuil n'a pas été vu.
    if (ps === 0) {
      if (isLast) stop(); else advance(true);
      return;
    }
    // Seuil de fondu — jamais sur la dernière entrée de la liste : elle finit
    // simplement, sans fondu vers le vide.
    if (!isLast && fin > 0 && t >= fin - state.fadeSec) { advance(false); return; }
    // Voie active prête mais pas lancée (play() perdu) : on relance.
    if (ps === 5 || ps === -1) ensurePlaying(deck);
  }

  // ===== Cycle de vie =======================================================

  function start() {
    if (state.running) return Promise.resolve(status());
    var QP = window.QueuePanel;
    var all = QP && typeof QP.items === 'function' ? QP.items() : [];
    // Seules les entrées cochées sont jouées ; `positions` garde leur place
    // dans la playlist affichée (surlignage des lignes).
    var order = [];
    var positions = [];
    all.forEach(function (row, position) {
      if (!row || row.included === false) return;
      order.push(row);
      positions.push(position);
    });
    if (!all.length) return Promise.resolve(null);
    if (!order.length) {
      state.hint = 'Tous les morceaux sont décochés : cochez au moins une entrée pour lancer le mix.';
      notify();
      return Promise.resolve(null);
    }

    var mode = window.state && window.state.resolvedMode;
    var ready = mode === 'piped'
      ? Promise.resolve(true)
      : Promise.resolve(app().switchResolvedMode ? app().switchResolvedMode('piped', { localOnly: true }) : false);

    // Entrées locales : dossier disque servi par le backend (`/api/library`),
    // sinon handle navigateur déjà associé. Aucun sélecteur, aucun dialogue.
    var ML = window.MusicLibrary;
    var libraryReady = ML && typeof ML.refresh === 'function'
      ? Promise.resolve(ML.refresh()).catch(function () { return false; })
      : Promise.resolve(false);
    var FL = window.FolderLibrary;
    var needsFolder = order.some(function (e) { return e && e.src === 'local'; });
    // Le backend sert les MP3 du dossier : on ne demande la permission du
    // navigateur que si aucune bibliothèque serveur n'est disponible.
    var folderReady = !needsFolder
      ? Promise.resolve(true)
      : Promise.resolve(libraryReady).then(function (serverOk) {
        if (!FL || typeof FL.ensureAccess !== 'function') return false;
        return Promise.resolve(FL.ensureAccess({ allowPrompt: !serverOk })).catch(function () { return false; });
      });
    var localReady = Promise.all([libraryReady, folderReady]).then(function (r) { return !!(r[0] || r[1]); });

    return Promise.all([ready, localReady]).then(function (results) {
      var ok = results[0];
      if (!ok) return null;
      state.order = order.slice();
      state.positions = positions.slice();
      state.idx = -1;
      state.deck = 'A';
      state.fading = false;
      state.skipped = 0;
      state.hint = '';
      state.retrying = false;
      state.lastRetryAt = 0;
      state.fin = { A: 0, B: 0 };
      state.gen += 1;
      var startGeneration = state.gen;
      state.fadeSec = loadFadeSec();
      state.running = true;
      clearPending();
      if (mixer().setCrossfade) mixer().setCrossfade(0); // A audible dès la 1re seconde

      // Première entrée jouable sur A (les entrées cassées sont sautées, mais
      // on abandonne après 5 échecs consécutifs : inutile de parcourir 500
      // entrées locales quand le dossier n'est pas associé).
      var failures = 0;
      function loadFirst(from) {
        if (!state.running || state.gen !== startGeneration || from >= state.order.length || failures >= 5) {
          return Promise.resolve(false);
        }
        return loadEntry(from, 'A').then(function (good) {
          if (!state.running || state.gen !== startGeneration) return false;
          if (good) { state.idx = from; return true; }
          state.skipped += 1;
          failures += 1;
          return loadFirst(from + 1);
        });
      }

      return loadFirst(0).then(function (started) {
        if (!state.running || state.gen !== startGeneration) return null;
        if (!started) {
          // Rien de jouable : on explique pourquoi au lieu de laisser la
          // popup muette (cas typique : MP3 d'un dossier non associé).
          state.hint = status().folderMissing
            ? 'MP3 introuvables : disque non monté ou dossier musique non détecté (MUSIC_ROOT).'
            : 'Aucune piste jouable dans la playlist.';
          stop();
          return null;
        }
        var p = player('A');
        if (p && typeof p.playVideo === 'function') Promise.resolve(p.playVideo()).catch(function () {});
        if (state.timer) window.clearInterval(state.timer);
        state.timer = window.setInterval(tick, timing.tickMs);
        notify();
        // Preload de la suivante pendant que la première joue. On attend sa
        // disponibilité : sans ça un fondu déclenché tout de suite trouverait
        // une voie vide et arrêterait le mix.
        return loadEntry(state.idx + 1, 'B').then(function () {
          if (!state.running || state.gen !== startGeneration) return null;
          notify();
          return status();
        });
      });
    });
  }

  function stop() {
    if (!state.running) return status();
    state.running = false;
    state.fading = false;
    state.gen += 1;
    clearPending();
    if (state.timer) { window.clearInterval(state.timer); state.timer = null; }
    // Les deux voies engagées dans le mix sont arrêtées, y compris la voie
    // entrante d'un fondu en cours (elle joue déjà, gain presque nul).
    ['A', 'B'].forEach(function (deck) {
      if (!state.expected[deck] && !state.ready[deck]) return;
      var p = player(deck);
      if (p && typeof p.pauseVideo === 'function') p.pauseVideo();
    });
    state.expected = { A: null, B: null };
    state.ready = { A: false, B: false };
    notify();
    return status();
  }

  function takeover() {
    if (!state.running) return null;
    var handoff = {
      from: state.deck,
      to: OTHER[state.deck],
      fadeSec: state.fadeSec,
      fading: state.fading,
      resumeAutoMix: true,
    };
    state.running = false;
    state.fading = false;
    state.gen += 1;
    state.retrying = false;
    clearPending();
    if (state.timer) { window.clearInterval(state.timer); state.timer = null; }
    // Leave the audible deck running. The caller replaces the other deck and
    // performs a manual crossfade to it.
    state.expected = { A: null, B: null };
    state.ready = { A: false, B: false };
    notify();
    return handoff;
  }

  function resumeFrom(entry, deck) {
    if (!entry || (deck !== 'A' && deck !== 'B')) return Promise.resolve(null);
    var key = entryKey(entry);
    var QP = window.QueuePanel;
    var currentOrder = QP && typeof QP.items === 'function' ? QP.items() : [];
    var order = currentOrder.length ? currentOrder : state.order;
    function locate(rows) {
      var requested = Number(entry.index);
      if (Number.isInteger(requested) && requested >= 0 && requested < rows.length
        && entryKey(rows[requested]) === key) return requested;
      return rows.findIndex(function (row) { return entryKey(row) === key; });
    }
    var index = locate(order);
    if (index < 0 && order !== state.order) {
      order = state.order;
      index = locate(order);
    }
    if (index < 0) return Promise.resolve(null);

    // Reprise : l'entrée cliquée est jouée même si elle est décochée, puis
    // l'enchaînement reprend sur les entrées cochées qui la suivent.
    var rows = [];
    var positions = [];
    order.forEach(function (row, position) {
      if (!row) return;
      if (row.included === false && position !== index) return;
      rows.push(Object.assign({}, row));
      positions.push(position);
    });
    var resumeIndex = positions.indexOf(index);
    if (resumeIndex < 0) return Promise.resolve(null);

    state.order = rows;
    state.positions = positions;
    state.idx = resumeIndex;
    state.deck = deck;
    state.fading = false;
    state.hint = '';
    state.retrying = false;
    state.lastRetryAt = 0;
    state.fin = { A: 0, B: 0 };
    state.gen += 1;
    var generation = state.gen;
    clearPending();
    if (state.timer) { window.clearInterval(state.timer); state.timer = null; }
    state.expected = { A: null, B: null };
    state.ready = { A: false, B: false };
    state.expected[deck] = entryKey(state.order[resumeIndex]);
    state.ready[deck] = true;
    if (window.state && window.state.stopAt) window.state.stopAt = { A: null, B: null };
    state.running = true;
    if (mixer().setCrossfade) mixer().setCrossfade(deck === 'B' ? 100 : 0);
    state.timer = window.setInterval(tick, timing.tickMs);
    notify();

    var nextIndex = resumeIndex + 1;
    if (nextIndex < state.order.length) {
      loadEntry(nextIndex, OTHER[deck]).then(function () {
        if (generation === state.gen && state.running) notify();
      });
    }
    return Promise.resolve(status());
  }

  function init(options) {
    state.onChange = options && typeof options.onChange === 'function' ? options.onChange : null;
    state.fadeSec = loadFadeSec();
    return state.fadeSec;
  }

  window.PlaylistMix = {
    init: init,
    start: start,
    stop: stop,
    takeover: takeover,
    resumeFrom: resumeFrom,
    tick: tick,           // exposé pour les tests (horloge simulée)
    status: status,
    isRunning: function () { return state.running; },
    setFadeSec: setFadeSec,
    getFadeSec: function () { return state.fadeSec; },
    // Réglages de temporisation, utilisés par les tests uniquement.
    setTiming: function (t) {
      timing = Object.assign({}, DEFAULTS, t || {});
      return timing;
    },
  };
})();
