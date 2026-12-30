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
    // Rang dans la playlist (espace des PATCH) de chaque entrée de `order` :
    // le mix ne joue que les entrées cochées, l'UI surligne des lignes par
    // leur rang. `orderIndex` est le seul rang que le mix connaisse.
    orderPositions: [],
    orderIndex: -1,
    deck: 'A',
    fadeSec: 4,
    fading: false,
    // Fondu en vol ({from, to, nextIdx}) : une pause doit le terminer.
    pendingSwitch: null,
    skipped: 0,
    ready: { A: false, B: false },
    expected: { A: null, B: null },
    fin: { A: 0, B: 0 },
    // Mesure du silence (§28.12) : point de départ réellement audible et fin
    // audible par voie. `start` porte le cue demandé et le point de départ.
    start: { A: null, B: null },
    measure: { A: null, B: null },
    // Bascule déjà programmée pour la voie (rendez-vous `later()`).
    scheduled: { A: false, B: false },
    // Début du silence observé au niveau live, par voie.
    silentSince: { A: 0, B: 0 },
    // Entrées dont les bornes ont déjà été réécrites dans cette exécution.
    written: Object.create(null),
    retrying: false,
    lastRetryAt: 0,
    // Lecture forcée en cours (§28.14) : le mix reste armé mais le tick est
    // suspendu le temps que le morceau demandé soit chargé puis adopté.
    manual: false,
    // Pause demandée (touche du casque, bouton d'arrêt) : le mix reste armé
    // mais son horloge est gelée — aucun fondu ne doit partir pendant que
    // l'utilisateur a demandé le silence.
    paused: false,
    // Échéance de la courbe de fondu en cours (ms epoch), pour savoir combien
    // de temps il reste avant que la voie sortante soit réellement silencieuse.
    fadeEndsAt: 0,
    timer: null,
    gen: 0,
    hint: '',
    // Filtre de recherche appliqué au démarrage (périmètre du mix) : figé pour
    // la session de mix, l'utilisateur peut retaper dans la popup sans que le
    // snapshot change sous ses pieds.
    filterQuery: '',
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

  // Identité d'une entrée : celle de la popup, jamais une copie locale — deux
  // fonctions d'identité finissaient par ne plus désigner la même entrée.
  function entryKey(entry) {
    var panel = window.QueuePanel;
    if (!entry || !panel || typeof panel.entryKey !== 'function') return '';
    return panel.entryKey(entry);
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

  // ===== Mesure du silence autour des bornes (§28.12) ======================
  //
  // Le mix n'enchaîne plus sur des bornes théoriques : il mesure le silence de
  // tête à partir du cue et la fin réellement musicale (spectre), puis place le
  // départ de la piste entrante et le fondu sur des passages audibles.
  // Tolérance : on supprime les blancs, pas l'imprécision — 1 s perdue est OK.

  function silence() { return window.TrackSilence || null; }

  function num(name, fallback) {
    var value = Number(cfg()[name]);
    return Number.isFinite(value) ? value : fallback;
  }

  // Point de départ réellement audible d'une entrée chargée sur une voie.
  function startOf(deck) {
    var info = state.start[deck];
    return info && Number.isFinite(info.startAt) ? info.startAt : 0;
  }

  // Fin audible : la fin théorique, ramenée à la dernière trame musicale
  // mesurée. Jamais moins d'une seconde de musique.
  function audibleEnd(entry, deck) {
    var fin = endOf(entry, deck);
    var measured = state.measure[deck];
    if (!measured || !(measured.audibleEnd > 0)) return fin;
    var floor = startOf(deck) + 1;
    return Math.max(floor, Math.min(fin, measured.audibleEnd));
  }

  // Le crossfader est-il du côté de cette voie ? L'analyseur de voie est placé
  // APRÈS le gain de crossfade : un fader au centre rendrait toute mesure live
  // fausse. La valeur du slider est la seule source fiable (l'utilisateur peut
  // la déplacer pendant le mix).
  function deckIsAudible(deck) {
    var slider = window.document && window.document.getElementById('crossfade');
    var value = slider ? Number(slider.value) : (deck === 'A' ? 0 : 100);
    if (!Number.isFinite(value)) value = deck === 'A' ? 0 : 100;
    return deck === 'A' ? value <= 20 : value >= 80;
  }

  var levelBuffer = null;

  // Niveau live : filet pour une piste non mesurée (ou un silence inattendu en
  // fin de morceau). Ne remplace jamais la mesure hors-ligne.
  function levelLooksSilent(deck) {
    var AE = engine();
    if (!AE || typeof AE.getAnalyser !== 'function') return false;
    var analyser = AE.getAnalyser(deck);
    if (!analyser || typeof analyser.getByteTimeDomainData !== 'function') return false;
    if (!levelBuffer || levelBuffer.length !== analyser.fftSize) {
      levelBuffer = new Uint8Array(analyser.fftSize);
    }
    analyser.getByteTimeDomainData(levelBuffer);
    var sum = 0;
    for (var i = 0; i < levelBuffer.length; i++) {
      var v = (levelBuffer[i] - 128) / 128;
      sum += v * v;
    }
    var rms = Math.sqrt(sum / levelBuffer.length);
    var db = rms > 0 ? 20 * Math.log(rms) / Math.LN10 : -140;
    return db < num('MIX_SILENCE_DB', -45);
  }

  // Silence observé en continu : on enchaîne sans attendre un fondu dans le vide.
  function trackSilenceLevel(deck, isPlaying) {
    if (!isPlaying || !deckIsAudible(deck)) {
      state.silentSince[deck] = 0;
      return false;
    }
    if (!levelLooksSilent(deck)) {
      state.silentSince[deck] = 0;
      return false;
    }
    var now = Date.now();
    if (!state.silentSince[deck]) {
      state.silentSince[deck] = now;
      return false;
    }
    return now - state.silentSince[deck] >= Math.max(400, num('MIX_SILENCE_MIN_SEC', 0.25) * 1000 + 250);
  }

  // Applique la mesure à une entrée qui vient d'être chargée : point de départ
  // audible, fin audible mémorisée, et bornes réécrites dans la playlist.
  function applySilenceFit(entry, orderIndex, deck, cueAt) {
    var p = player(deck);
    var duration = p && typeof p.getDuration === 'function' ? Number(p.getDuration()) || 0 : 0;
    if (!(duration > 0)) duration = Number(entry.duration) || 0;
    var cueEnd = Number(entry.cueEndAt) || 0;
    var endAt = cueEnd > cueAt ? cueEnd : duration;

    state.start[deck] = { cueAt: cueAt, startAt: cueAt };
    state.measure[deck] = { headSilence: 0, audibleEnd: cueEnd > cueAt ? cueEnd : 0, measured: 'none' };

    // Borne déjà ajustée par un passage précédent : on la rejoue telle quelle,
    // sans mesure (sinon le silence de tête serait sauté deux fois).
    if (entry.cueFit === true) {
      state.measure[deck] = { headSilence: 0, audibleEnd: cueEnd > cueAt ? cueEnd : 0, measured: 'stored' };
      return Promise.resolve(state.measure[deck]);
    }

    var TS = silence();
    if (!TS || typeof TS.measure !== 'function') return Promise.resolve(state.measure[deck]);

    return Promise.resolve(TS.measure({
      key: entryKey(entry),
      cueAt: cueAt,
      endAt: endAt,
      duration: duration,
      deck: deck,
    })).then(function (result) {
      if (!result) return state.measure[deck];
      var startAt = cueAt;
      if (result.headSilence > 0) {
        var limit = (result.audibleEnd > 0 ? result.audibleEnd : endAt) - 2;
        startAt = limit > cueAt ? Math.min(cueAt + result.headSilence, limit) : cueAt;
      }
      state.start[deck] = { cueAt: cueAt, startAt: startAt };
      state.measure[deck] = {
        headSilence: Number(result.headSilence) || 0,
        audibleEnd: result.audibleEnd > 0 ? result.audibleEnd : 0,
        measured: result.measured || 'none',
      };
      if (startAt > cueAt + 0.05 && typeof p.seekTo === 'function') p.seekTo(startAt);
      writeCues(entry, orderIndex, deck, startAt, endAt);
      return state.measure[deck];
    }).catch(function () { return state.measure[deck]; });
  }

  // Ce que la mesure a trouvé devient la borne de l'entrée (une seule fois par
  // morceau et par exécution). Sous le seuil d'écart, on n'écrit rien.
  function writeCues(entry, orderIndex, deck, startAt, base) {
    var measured = state.measure[deck];
    var QP = window.QueuePanel;
    if (!measured || measured.measured === 'none' || entry.cueFit === true) return;
    if (!QP || typeof QP.setCues !== 'function') return;
    var key = entryKey(entry);
    if (state.written[key]) return;

    var minDelta = num('MIX_CUE_WRITE_MIN_DELTA_SEC', 1);
    var cueAt = Math.max(0, Number(entry.cueAt) || 0);
    var cueEnd = Number(entry.cueEndAt) || 0;
    var nextCueAt = Math.abs(startAt - cueAt) >= minDelta ? startAt : cueAt;
    var nextCueEnd = cueEnd;
    if (measured.audibleEnd > 0 && base > 0) {
      // Fin mesurée proche de la fin réelle : « jusqu'à la fin » (0) est plus
      // juste qu'une borne explicite.
      nextCueEnd = base - measured.audibleEnd >= minDelta ? measured.audibleEnd : 0;
    }
    if (nextCueAt === cueAt && nextCueEnd === cueEnd) return;

    var position = Number.isInteger(state.orderPositions[orderIndex]) ? state.orderPositions[orderIndex] : orderIndex;
    state.written[key] = true;
    // L'entrée du snapshot suit : un rejeu immédiat ne remesure pas.
    entry.cueAt = nextCueAt;
    entry.cueEndAt = nextCueEnd;
    entry.cueFit = true;
    Promise.resolve(QP.setCues(position, {
      cueAt: nextCueAt, cueEndAt: nextCueEnd, cueFit: true,
    })).catch(function () { /* l'écriture ne bloque jamais le mix */ });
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
      orderIndex: state.orderIndex,
      total: state.order.length,
      deck: state.deck,
      fading: state.fading,
      paused: state.paused,
      skipped: state.skipped,
      fadeSec: state.fadeSec,
      title: titleOf(state.order[state.orderIndex]),
      // La liste tourne : après la dernière entrée, la suivante est la première.
      next: titleOf(state.order[nextIndex(state.orderIndex)]),
      // Filtre de recherche qui a défini le périmètre du mix ('' = playlist
      // entière) : la popup l'affiche pour que « 3/49 » ne surprenne personne.
      query: state.filterQuery || '',
      // Positions dans la playlist complète (les entrées décochées ne sont pas
      // dans `order`, donc `orderIndex` et `position` diffèrent). La liste tournant,
      // la ligne « à suivre » de la dernière entrée est la première.
      position: Number.isInteger(state.orderPositions[state.orderIndex]) ? state.orderPositions[state.orderIndex] : state.orderIndex,
      nextPosition: Number.isInteger(state.orderPositions[nextIndex(state.orderIndex)]) ? state.orderPositions[nextIndex(state.orderIndex)] : null,
      // MP3 locaux sans source utilisable : la ligne d'état le dit. Un dossier
      // associé mais injoignable (clé USB démontée par le système) compte
      // comme absent : sinon la popup n'offrait aucun moyen de comprendre.
      folderMissing: !!(localCount && (!(FL && typeof FL.hasFolder === 'function' && FL.hasFolder())
        || (FL && typeof FL.isReachable === 'function' && !FL.isReachable()))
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
  function loadEntry(orderIndex, deck) {
    var entry = state.order[orderIndex];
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
          // Android SAF resolves local entries to a same-origin streaming URL;
          // keep its filename identity so the mix interruption guard can match it.
          var loadLocal = typeof file === 'string' && typeof app().loadLocalUrl === 'function'
            ? app().loadLocalUrl(deck, file, baseName)
            : app().loadLocalFile(deck, file);
          return Promise.resolve(loadLocal).then(function () {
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
        if (!ok) {
          state.ready[deck] = false;
          return false;
        }
        // Mesure du silence de tête / fin et recalage du point de départ avant
        // de déclarer la voie prête : le fondu démarre sur un passage audible.
        return applySilenceFit(entry, orderIndex, deck, cueAt).then(function () {
          if (loadGeneration !== state.gen || !state.running || state.expected[deck] !== key) return false;
          state.ready[deck] = true;
          return true;
        });
      })
      .catch(function () {
        if (loadGeneration === state.gen && state.expected[deck] === key) state.ready[deck] = false;
        return false;
      });
  }

  // ===== Interruption ========================================================

  // Seuls deux signaux arrêtent le mix : un scratch engagé sur la voie qui
  // joue, et un morceau qui n'appartient PAS à la liste. Déplacer la position
  // dans le morceau (seek) n'est pas une interruption : l'enchaînement suit la
  // liste jusqu'au cue de fin programmé, ou jusqu'à la fin du morceau si ce
  // cue vaut 0. Un AUTRE morceau de la liste est adopté comme nouvelle tête
  // (§28.14) : le mix n'est pas désarmé.
  function interrupted() {
    var entry = state.order[state.orderIndex];
    if (!entry) return false;
    if (engine().isScratchEngaged && engine().isScratchEngaged(state.deck)) return true;
    return !deckHas(state.deck, entry);
  }

  // La voie porte-t-elle bien cette entrée ? Même identification que
  // `QueuePanel.setNowPlaying` : chemin relatif pour un MP3, identifiant pour
  // une référence distante.
  //
  // Le chemin relatif exact est la SEULE identité fiable d'un fichier local.
  // Une piste servie par URL — playlist d'un dossier, clé USB, route mobile
  // `/api/mobile-folder/file` — ne laisse ni objet `File` ni `localQueuePaths`
  // au chargement manuel : `loadQueuedLocalFile` reçoit la chaîne de l'URL,
  // `localFiles[deck]` la conserve, et seule `player.lastLocalPath` garde le
  // chemin. Comparée au seul nom, cette voie ne correspondait à aucune ligne :
  // « Lancer le mix » ne trouvait pas de tête et repartait du haut de la liste.
  function deckHas(deck, entry) {
    var s = window.state;
    if (!s || !entry) return false;
    if (entry.src === 'local') {
      var rel = String(entry.path || '');
      if (!rel) return false;
      var queued = String((s.localQueuePaths && s.localQueuePaths[deck]) || '');
      if (queued && queued === rel) return true;
      var holder = player(deck);
      var last = holder && holder.lastLocalPath ? String(holder.lastLocalPath) : '';
      if (last && last === rel) return true;
      var file = s.localFiles ? s.localFiles[deck] : null;
      var name = rel.split('/').pop();
      // Fichier choisi au sélecteur : `localFiles` porte son nom. Une piste
      // servie par URL y laisse une chaîne, qui n'a pas de `.name`.
      return !!name && String((file && file.name) || '') === name;
    }
    if (entry.src === 'yt') return String(s.videoIds ? s.videoIds[deck] : '') === String(entry.id);
    if (entry.src === 'sc') {
      var url = String(s.videoIds ? s.videoIds[deck] : '');
      return !!entry.url && !!url && url.indexOf(String(entry.url)) !== -1;
    }
    return false;
  }

  // Entrée de la liste (autre que la tête courante) que porte cette voie, ou
  // null. C'est ce que l'utilisateur vient de charger à la main.
  function entryOnDeck(deck) {
    var order = state.order || [];
    for (var i = 0; i < order.length; i += 1) {
      if (i === state.orderIndex || !order[i]) continue;
      if (deckHas(deck, order[i])) return { entry: order[i], orderIndex: i };
    }
    return null;
  }

  // Index de l'entrée cochée qu'une voie joue déjà : le mix démarre sur le
  // morceau choisi dans la playlist, sinon sur le premier rang.
  function startIndex(order) {
    var decks = ['A', 'B'];
    for (var d = 0; d < decks.length; d += 1) {
      var p = player(decks[d]);
      if (!p || Number(p.getPlayerState()) !== 1) continue;
      for (var i = 0; i < order.length; i += 1) {
        if (order[i] && deckHas(decks[d], order[i])) return i;
      }
    }
    return 0;
  }

  // Rang d'une entrée dans le snapshot du mix. `entry.index` (rang dans la
  // playlist, seul espace valable pour un PATCH) est préféré à la recherche par
  // clé : deux entrées identiques de la liste désignent la ligne cliquée.
  function locateEntry(entry) {
    var key = entryKey(entry);
    var order = state.order || [];
    var requested = Number(entry && entry.index);
    if (Number.isInteger(requested) && requested >= 0 && requested < order.length
      && entryKey(order[requested]) === key) return requested;
    for (var i = 0; i < order.length; i += 1) {
      if (entryKey(order[i]) === key) return i;
    }
    return -1;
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

  // Entrée qui suit `orderIndex` dans le mix. La playlist TOURNE : après la dernière
  // entrée on revient à la première, indéfiniment — une liste d'un seul morceau
  // se rejoue donc en boucle, A → B → A.
  function nextIndex(orderIndex) {
    var total = state.order.length;
    if (!total) return -1;
    return orderIndex + 1 < total ? orderIndex + 1 : 0;
  }

  function advance(force) {
    var to = OTHER[state.deck];
    var nextIdx = nextIndex(state.orderIndex);
    if (nextIdx < 0) { stop(); return; }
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
    var nextIdx = nextIndex(state.orderIndex);
    if (nextIdx < 0) { stop(); return; }
    if (!state.ready[to] || !player(to)) { retryNext(nextIdx, to, dur === 0); return; }

    state.fading = true;
    // Bascule en vol : une pause peut tomber entre le démarrage de la voie
    // entrante et la fin du fondu. `pause()` la termine d'un coup (voir plus bas).
    state.pendingSwitch = { from: from, to: to, nextIdx: nextIdx };
    state.fadeEndsAt = Date.now() + Math.max(0, Number(dur) || 0) * 1000;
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
    // Rendez-vous et silence observé appartiennent à la piste sortante.
    state.scheduled[from] = false;
    state.scheduled[to] = false;
    state.silentSince[from] = 0;
    state.silentSince[to] = 0;
    state.pendingSwitch = null;
    state.orderIndex = nextIdx;
    state.deck = to;
    state.fading = false;
    if (mixer().applyVolumes) mixer().applyVolumes();
    notify();
    // Précharge la piste d'après sur la voie libérée, sans bloquer le tick.
    // Après la dernière entrée, c'est la première de la liste (boucle).
    loadEntry(nextIndex(state.orderIndex), from).then(notify);
  }

  function tick() {
    // En pause, l'horloge du mix est gelée : sans ça le rendez-vous de fondu
    // déjà armé partait pendant la pause et lançait la piste suivante alors
    // que l'utilisateur venait de couper le son.
    if (!state.running || state.fading || state.manual || state.paused) return;
    var deck = state.deck;
    var p = player(deck);
    var entry = state.order[state.orderIndex];
    if (!p || !entry) return;
    if (interrupted()) {
      // Un autre morceau de la liste vient d'être chargé dans la voie qui joue :
      // il devient la tête du mix et l'enchaînement continue au suivant. Un
      // morceau étranger à la liste, lui, n'a pas de suite : on arrête.
      var taken = entryOnDeck(deck);
      if (!taken || !adopt(taken.entry, deck, { orderIndex: taken.orderIndex })) { stop(); return; }
      return;
    }
    // Le préchargement de la voie libre a été écrasé par un chargement manuel :
    // on l'oublie, l'enchaînement rechargera la bonne entrée au moment du fondu.
    var spare = OTHER[deck];
    if (state.ready[spare] && state.expected[spare] && !deckHas(spare, state.order[nextIndex(state.orderIndex)])) {
      state.ready[spare] = false;
      state.expected[spare] = null;
    }

    var fin = endOf(entry, deck);
    var end = audibleEnd(entry, deck);
    var t = Number(p.getCurrentTime()) || 0;
    var ps = typeof p.getPlayerState === 'function' ? p.getPlayerState() : 1;
    // Un fondu ne dure jamais plus que l'extrait audible lui-même.
    var fade = Math.min(state.fadeSec, Math.max(0.5, end - startOf(deck)));

    // Durée réelle ou fin de piste signalée par le lecteur — y compris quand
    // l'onglet a été throttlé et que le seuil de fondu a été sauté, ou après un
    // seek au-delà du cue. La liste tourne : la dernière entrée enchaîne elle
    // aussi sur la première, jamais sur un arrêt du mix.
    if (fin > 0 && t >= fin) { advance(true); return; }
    if (ps === 0) { advance(true); return; }
    // Plus de son : la fin mesurée est atteinte alors que le fichier continue
    // (silence de fin). On enchaîne tout de suite, sans fondu dans le vide.
    if (end > 0 && end < fin && t >= end) { advance(true); return; }
    // Filet pour une piste non mesurée : le niveau live est muet alors que la
    // voie joue encore.
    if (trackSilenceLevel(deck, ps === 1)) { advance(true); return; }

    // Seuil de fondu sur la fin AUDIBLE, jamais sur la fin du fichier — la
    // dernière entrée de la liste fond vers la première.
    if (end > 0) {
      var threshold = Math.max(startOf(deck) + 0.5, end - fade);
      if (t >= threshold) { advance(false); return; }
      // Rendez-vous : la bascule part à l'échéance au lieu d'attendre le tick
      // suivant. Le tick reste le filet (onglet throttlé, seek).
      var lookahead = Math.max(0.5, num('MIX_LOOKAHEAD_SEC', 1.5));
      if (!state.scheduled[deck] && t >= threshold - lookahead) {
        state.scheduled[deck] = true;
        var from = deck;
        later(function () {
          if (state.fading || !state.running || state.deck !== from) return;
          advance(false);
        }, Math.max(0, (threshold - t) * 1000));
      }
    }
    // Voie active prête mais pas lancée (play() perdu) : on relance.
    if (ps === 5 || ps === -1) ensurePlaying(deck);
  }

  // ===== Pause / reprise ====================================================

  /**
   * Gèle le mix sans le désarmer : la voie en cours est mise en pause par
   * l'appelant (`MediaButtons`), les rendez-vous de fondu déjà programmés sont
   * annulés et le tick se tait. Reprendre repart de la même entrée, au même
   * point, avec la bascule réarmée au tick suivant.
   */
  function pause() {
    if (!state.running || state.paused) return false;
    // Un fondu déjà en vol a lancé la voie entrante à pleine puissance alors
    // que le crossfader est encore sur l'ancienne : geler maintenant laisserait
    // deux morceaux audibles. On termine la bascule, puis on gèle.
    if (state.fading && state.pendingSwitch) {
      var sw = state.pendingSwitch;
      state.pendingSwitch = null;
      clearPending();
      var target = sw.to === 'B' ? 100 : 0;
      if (engine().applyCrossfade) engine().applyCrossfade(target / 100);
      if (mixer().setCrossfade) mixer().setCrossfade(target);
      finishSwitch(sw.from, sw.to, sw.nextIdx);
    }
    state.paused = true;
    clearPending();
    state.scheduled.A = false;
    state.scheduled.B = false;
    state.silentSince.A = 0;
    state.silentSince.B = 0;
    state.lastRetryAt = 0;
    notify();
    return true;
  }

  /** Reprise après `pause()` : relance la voie du mix et réarme son horloge. */
  function resume() {
    if (!state.running || !state.paused) return false;
    state.paused = false;
    var p = player(state.deck);
    if (p) {
      if (engine().resume) engine().resume();
      Promise.resolve(p.playVideo()).catch(function () { /* tick retentera */ });
    }
    notify();
    return true;
  }

  // ===== Cycle de vie =======================================================

  // Périmètre de lecture : entrées cochées ET retenues par le filtre de
  // recherche de la popup. Fonction pure (aucun état, aucun chargement, aucune
  // écriture) : `start()`, les tests unitaires et la vérification end-to-end
  // lisent exactement le même calcul. `matches` absent (vieux stub) = tout.
  function plan(rows, matches, query) {
    var inScope = typeof matches === 'function' ? matches : function () { return true; };
    var positions = [];
    (rows || []).forEach(function (row, position) {
      if (!row || row.included === false || !inScope(row)) return;
      positions.push(position);
    });
    // Ordre aléatoire de la popup (🔀) : le mix lit les positions dans le même
    // ordre que « >> » et les bandeaux, sinon il repartirait toujours de la
    // première ligne affichée. `orderPositions` absent (vieux stub) = liste.
    var QP = window.QueuePanel;
    var ordered = QP && typeof QP.orderPositions === 'function'
      ? QP.orderPositions(positions, rows)
      : positions;
    return {
      order: ordered.map(function (position) { return rows[position]; }),
      orderPositions: ordered,
      query: String(query === undefined || query === null ? '' : query),
    };
  }

  function start() {
    if (state.running) return Promise.resolve(status());
    // Un morceau de la playlist est déjà en train de jouer : il devient la tête
    // du mix et CONTINUE de jouer — il n'est ni rechargé ni coupé. La piste
    // suivante est préparée sur l'autre voie (`resumeFrom` fait exactement ça
    // pour une ligne cliquée).
    var head = playingEntry();
    if (head) {
      return Promise.resolve(resumeFrom(head.entry, head.deck)).then(function (st) {
        return st || startFromTop();
      });
    }
    return startFromTop();
  }

  // Entrée de la playlist qu'une voie joue en ce moment. Les deux voies peuvent
  // jouer pendant un fondu : le crossfader tranche, c'est la voie audible qui
  // est « le morceau en cours ». `null` quand aucune voie ne joue une entrée de
  // la liste (rien, ou un morceau venu de la recherche).
  function playingEntry() {
    var rows = window.QueuePanel && typeof window.QueuePanel.items === 'function'
      ? window.QueuePanel.items()
      : [];
    if (!rows.length) return null;
    var decks = ['A', 'B'];
    var slider = window.document && window.document.getElementById
      ? window.document.getElementById('crossfade')
      : null;
    var value = slider ? Number(slider.value) : NaN;
    if (Number.isFinite(value) && value >= 50) decks = ['B', 'A'];
    for (var d = 0; d < decks.length; d += 1) {
      var deck = decks[d];
      var p = player(deck);
      if (!p || typeof p.getPlayerState !== 'function') continue;
      var ps = Number(p.getPlayerState());
      // 1 = PLAYING uniquement : un élément en pause peut signaler BUFFERING
      // sur un simple `stalled` (préchargement), et cette voie-là n'est pas
      // « le morceau en cours ».
      if (ps !== 1) continue;
      for (var i = 0; i < rows.length; i += 1) {
        if (rows[i] && deckHas(deck, rows[i])) return { entry: rows[i], deck: deck };
      }
    }
    return null;
  }

  function startFromTop() {
    if (state.running) return Promise.resolve(status());
    var QP = window.QueuePanel;
    var all = QP && typeof QP.items === 'function' ? QP.items() : [];
    // Périmètre : le filtre de recherche de la popup est un périmètre, pas un
    // simple masquage. « Lancer le mix » ne joue que les morceaux affichés,
    // sinon 1 281 entrées repartiraient quand 49 sont à l'écran.
    // `orderPositions` garde la place des entrées retenues dans la playlist
    // affichée (surlignage des lignes).
    var scope = plan(all, QP && QP.matchesQuery, QP && typeof QP.query === 'function' ? QP.query() : '');
    var order = scope.order;
    var positions = scope.orderPositions;
    var query = scope.query;
    if (!all.length) return Promise.resolve(null);
    if (!order.length) {
      state.hint = all.some(QP && typeof QP.matchesQuery === 'function' ? QP.matchesQuery : function () { return true; })
        ? 'Tous les morceaux affichés sont décochés : cochez au moins une entrée pour lancer le mix.'
        : 'Aucun morceau ne correspond au filtre « ' + query + ' » : effacez la recherche pour mixer toute la playlist.';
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
      state.orderPositions = positions.slice();
      state.filterQuery = query;
      state.orderIndex = -1;
      state.manual = false;
      state.deck = 'A';
      state.fading = false;
      state.skipped = 0;
      state.hint = '';
      state.retrying = false;
      state.lastRetryAt = 0;
      state.fin = { A: 0, B: 0 };
      state.start = { A: null, B: null };
      state.measure = { A: null, B: null };
      state.scheduled = { A: false, B: false };
      state.silentSince = { A: 0, B: 0 };
      state.written = Object.create(null);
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
          if (good) { state.orderIndex = from; return true; }
          state.skipped += 1;
          failures += 1;
          return loadFirst(from + 1);
        });
      }

      return loadFirst(startIndex(order)).then(function (started) {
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
        // une voie vide et arrêterait le mix. Liste d'un seul morceau : c'est
        // lui-même qui est préchargé sur l'autre voie (boucle).
        return loadEntry(nextIndex(state.orderIndex), 'B').then(function () {
          if (!state.running || state.gen !== startGeneration) return null;
          notify();
          return status();
        });
      });
    });
  }

  // `opts.keepPlaying` : désarmer le mix sans couper la lecture en cours — c'est
  // ce qu'attend une modification de la playlist (vider, importer, retirer une
  // ligne). La voie qui joue continue jusqu'à sa fin naturelle ; une bascule en
  // vol est menée à son terme, la voie sortante n'étant coupée qu'une fois la
  // courbe de fondu déjà programmée arrivée à zéro (sinon deux morceaux
  // resteraient audibles).
  function stop(opts) {
    if (!state.running) return status();
    var keepPlaying = !!(opts && opts.keepPlaying);
    var inFlight = keepPlaying ? state.pendingSwitch : null;
    state.running = false;
    state.fading = false;
    state.pendingSwitch = null;
    state.manual = false;
    state.paused = false;
    state.gen += 1;
    clearPending();
    if (state.timer) { window.clearInterval(state.timer); state.timer = null; }
    if (inFlight) {
      releaseAfterFade(inFlight);
    } else if (!keepPlaying) {
      // Les deux voies engagées dans le mix sont arrêtées, y compris la voie
      // entrante d'un fondu en cours (elle joue déjà, gain presque nul).
      ['A', 'B'].forEach(function (deck) {
        if (!state.expected[deck] && !state.ready[deck]) return;
        var p = player(deck);
        if (p && typeof p.pauseVideo === 'function') p.pauseVideo();
      });
    }
    state.fadeEndsAt = 0;
    state.expected = { A: null, B: null };
    state.ready = { A: false, B: false };
    notify();
    return status();
  }

  // Fin de la courbe de fondu écrite dans le graphe : la voie sortante est mise
  // en pause, la voie entrante reste audible et devient la lecture courante
  // (hors mix). Le minuteur ne dépend pas de la génération du mix, qui vient
  // d'être invalidée.
  function releaseAfterFade(sw) {
    var remaining = Number.isFinite(state.fadeEndsAt) && state.fadeEndsAt > 0
      ? state.fadeEndsAt - Date.now()
      : 0;
    window.setTimeout(function () {
      var p = player(sw.from);
      if (p && typeof p.pauseVideo === 'function') p.pauseVideo();
    }, Math.max(0, remaining) + 60);
  }

  // Prise de main SANS désarmer le mix (§28.14). La voie libre est renvoyée :
  // l'appelant y charge le morceau demandé, fait son fondu, puis `adopt()` fait
  // suivre la tête de liste. Le tick est suspendu (`manual`) entre-temps pour ne
  // pas déclencher un enchaînement pendant le chargement.
  function handoff() {
    if (!state.running) return null;
    var from = state.deck;
    var to = OTHER[from];
    if (state.fading) {
      // Pendant un fondu, la voie entrante est déjà audible : c'est elle qui
      // sort, et l'ancienne redevient libre.
      from = to;
      to = state.deck;
    }
    state.manual = true;
    state.fading = false;
    state.gen += 1;
    state.retrying = false;
    clearPending();
    notify();
    return { from: from, to: to, fadeSec: state.fadeSec, fading: false, keepMix: true };
  }

  // Le morceau demandé est chargé et audible sur `deck` : il devient la tête de
  // liste, le mix reste armé et l'entrée suivante est préchargée sur l'autre
  // voie. Retourne `status()`, ou `null` si l'entrée n'est pas dans la liste en
  // cours (le mix n'a alors plus de tête à suivre : l'appelant décide).
  function adopt(entry, deck, options) {
    if (!state.running || !entry || (deck !== 'A' && deck !== 'B')) return null;
    var opts = options || {};
    var orderIndex = Number.isInteger(opts.orderIndex) ? opts.orderIndex : locateEntry(entry);
    if (!Number.isInteger(orderIndex) || orderIndex < 0 || orderIndex >= state.order.length) return null;
    var other = OTHER[deck];

    state.gen += 1;                       // invalide chargements et mesures en vol
    clearPending();
    state.fading = false;
    state.manual = false;
    state.retrying = false;
    state.lastRetryAt = 0;
    state.orderIndex = orderIndex;
    state.deck = deck;
    state.expected = { A: null, B: null };
    state.ready = { A: false, B: false };
    state.expected[deck] = entryKey(state.order[orderIndex]);
    state.ready[deck] = true;
    // Bornes et mesure propres à l'ancienne tête : recalculées pour celle-ci.
    state.fin[deck] = 0;
    state.start[deck] = null;
    state.measure[deck] = null;
    state.scheduled = { A: false, B: false };
    state.silentSince = { A: 0, B: 0 };
    state.hint = '';
    if (window.state && window.state.stopAt) window.state.stopAt[other] = null;
    var generation = state.gen;
    if (state.timer) window.clearInterval(state.timer);
    state.timer = window.setInterval(tick, timing.tickMs);
    notify();
    loadEntry(orderIndex + 1, other).then(function () {
      if (generation === state.gen && state.running) notify();
    });
    return status();
  }

  // Le chargement manuel a échoué : le mix reprend son cours normal sur la tête
  // qu'il suivait déjà. Il n'est jamais désarmé pour un échec de chargement.
  function release() {
    if (!state.running) return status();
    state.manual = false;
    notify();
    return status();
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
    // `entryIndex` = rang dans la playlist ; `resumeIndex` = rang dans le mix.
    var entryIndex = locate(order);
    if (entryIndex < 0 && order !== state.order) {
      order = state.order;
      entryIndex = locate(order);
    }
    if (entryIndex < 0) return Promise.resolve(null);

    // Reprise : l'entrée cliquée est jouée même si elle est décochée, puis
    // l'enchaînement reprend sur les entrées cochées qui la suivent — et,
    // comme pour `start()`, dans le périmètre du filtre de recherche.
    var inScope = QP && typeof QP.matchesQuery === 'function'
      ? QP.matchesQuery
      : function () { return true; };
    var rows = [];
    var positions = [];
    order.forEach(function (row, position) {
      if (!row) return;
      if (position !== entryIndex && (row.included === false || !inScope(row))) return;
      positions.push(position);
    });
    // Ordre aléatoire (🔀) : la suite reprend dans le tirage, mais l'entrée
    // cliquée garde la tête — le mix reprend sur elle, jamais ailleurs. À
    // l'ordre normal, les entrées qui la précèdent restent devant elle.
    var shuffled = !!(QP && typeof QP.isShuffled === 'function' && QP.isShuffled());
    var orderedPositions = shuffled && typeof QP.orderPositions === 'function'
      ? QP.orderPositions(positions, order)
      : positions;
    var head = shuffled ? orderedPositions.indexOf(entryIndex) : -1;
    if (head > 0) {
      orderedPositions.splice(head, 1);
      orderedPositions.unshift(entryIndex);
    }
    positions = orderedPositions;
    positions.forEach(function (position) { rows.push(Object.assign({}, order[position])); });
    var resumeIndex = positions.indexOf(entryIndex);
    if (resumeIndex < 0) return Promise.resolve(null);

    state.order = rows;
    state.orderPositions = positions;
    state.paused = false;
    state.filterQuery = QP && typeof QP.query === 'function' ? String(QP.query() || '') : '';
    state.orderIndex = resumeIndex;
    state.deck = deck;
    state.fading = false;
    state.manual = false;
    state.hint = '';
    state.retrying = false;
    state.lastRetryAt = 0;
    state.fin = { A: 0, B: 0 };
    state.start = { A: null, B: null };
    state.measure = { A: null, B: null };
    state.scheduled = { A: false, B: false };
    state.silentSince = { A: 0, B: 0 };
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

    // Préchargement de la suite sur l'autre voie — après la dernière entrée du
    // périmètre, c'est la première (la liste tourne).
    loadEntry(nextIndex(resumeIndex), OTHER[deck]).then(function () {
      if (generation === state.gen && state.running) notify();
    });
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
    handoff: handoff,
    adopt: adopt,
    release: release,
    resumeFrom: resumeFrom,
    tick: tick,           // exposé pour les tests (horloge simulée)
    plan: plan,           // périmètre du mix (pur : playlist + filtre → ordre)
    status: status,
    pause: pause,
    resume: resume,
    isRunning: function () { return state.running; },
    isPaused: function () { return !!(state.running && state.paused); },
    setFadeSec: setFadeSec,
    getFadeSec: function () { return state.fadeSec; },
    // Réglages de temporisation, utilisés par les tests uniquement.
    setTiming: function (t) {
      timing = Object.assign({}, DEFAULTS, t || {});
      return timing;
    },
  };
})();
