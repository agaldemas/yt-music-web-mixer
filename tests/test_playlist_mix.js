/* English summary: Verify automatic A/B playlist alternation, preloading, and crossfade timing. */
// tests/test_playlist_mix.js — Mix autonome de la playlist (js/playlist-mix.js).
//
// Vérifie la machine à états sans navigateur ni audio réel : snapshot figé,
// alternance A → B → A, fondu déclenché à `fin − fadeSec`, préchargement de la
// piste suivante, entrée cassée sautée, interruption par changement de piste,
// arrêt qui annule la courbe.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('OK   : ' + label); return; }
  failures += 1;
  console.log('FAIL : ' + label);
}

const realSetTimeout = setTimeout;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));

function makePlayer() {
  return {
    cur: 0,
    dur: 0,
    status: 0,
    playVideo() { this.status = 1; return Promise.resolve(); },
    pauseVideo() { this.status = 2; },
    getCurrentTime() { return this.cur; },
    getDuration() { return this.dur; },
    getPlayerState() { return this.status; },
    seekTo(t) { this.cur = t; },
  };
}

function setup(order) {
  // Filtre de recherche : remis à zéro à chaque scénario (les blocs le posent).
  setup.filter = null;
  setup.filterQuery = '';
  const win = {
    console: console,
    YT_CONFIG: {
      STORAGE_KEYS: { PLAYLIST_MIX_FADE_SEC: 'playlistMixFadeSec' },
      PLAYLIST_MIX_FADE_SEC_DEFAULT: 4,
      PLAYLIST_MIX_FADE_SEC_MIN: 1,
      PLAYLIST_MIX_FADE_SEC_MAX: 15,
    },
    localStorage: {
      store: {},
      getItem(k) { return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null; },
      setItem(k, v) { this.store[k] = String(v); },
    },
  };
  const players = { A: makePlayer(), B: makePlayer() };
  const durations = {};
  const calls = { ramp: [], crossfade: [], applied: 0, cue: [], local: [], localUrl: [], paused: [], setCues: [], measure: [] };

  win.state = {
    players: players,
    resolvedMode: 'piped',
    sourceKind: { A: 'youtube', B: 'youtube' },
    videoIds: { A: '', B: '' },
    localFiles: { A: null, B: null },
    localQueuePaths: { A: '', B: '' },
    stopAt: { A: null, B: null },
  };

  // L'application enregistre la clé de la voie à chaque chargement
  // (`updateNowPlaying` → `DeckRuntime`). Les faux chargeurs ci-dessous font de
  // même : le mix ne tient plus sa propre détection.
  function markDeck(deck, key) {
    if (win.DeckRuntime && typeof win.DeckRuntime.set === 'function') win.DeckRuntime.set(deck, { key: key });
  }

  win.QueuePanel = {
    // Contrat d'identité de la popup : le mix n'en entretient plus de copie,
    // ce faux hôte doit donc le fournir, comme la vraie page.
    entryKey(item) {
      if (!item) return '';
      if (item.src === 'local') return item.path ? 'local:' + item.path : '';
      if (!item.id) return '';
      return (item.src === 'sc' ? 'sc:' : 'yt:') + item.id;
    },
    items: () => order.map((e) => Object.assign({}, e)),
    // Filtre de recherche de la popup : périmètre du mix ('' = tout).
    matchesQuery: (item) => (typeof setup.filter === 'function' ? !!setup.filter(item) : true),
    query: () => (setup.filterQuery || ''),
    setCues(position, cues) {
      calls.setCues.push(Object.assign({ position }, cues));
      return Promise.resolve(true);
    },
  };

  // Mesure du silence (§28.12) : seulement quand le scénario la demande.
  if (setup.silence) {
    win.TrackSilence = {
      clear() {},
      setPeaks() {},
      keepBuffer() { return true; },
      measure(opts) {
        calls.measure.push(opts);
        const result = typeof setup.silence === 'function' ? setup.silence(opts) : setup.silence;
        return Promise.resolve(result ? Object.assign({}, result) : null);
      },
    };
  }

  win.YTMixerApp = {
    switchResolvedMode() { return Promise.resolve(true); },
    cueTrack(deck, track, cueAt) {
      calls.cue.push({ deck, id: track.id, cueAt });
      win.state.sourceKind[deck] = 'youtube';
      win.state.videoIds[deck] = track.id;
      win.state.localFiles[deck] = null;
      markDeck(deck, (track.provider === 'soundcloud' ? 'sc:' : 'yt:') + track.id);
      const p = players[deck];
      p.status = 2;
      p.cur = Number(cueAt) || 0;
      p.dur = durations[track.id] === undefined ? 200 : durations[track.id];
      return Promise.resolve(true);
    },
    // Porte UNIQUE des sources locales : le mix ne connaît que `loadLocal`, et
    // le faux lecteur honore `pause` / `cueAt` comme le vrai chargeur.
    loadLocal(deck, source) {
      const src = source || {};
      if (src.url !== undefined) {
        calls.localUrl.push({ deck, url: src.url, name: src.name, cueAt: src.cueAt || 0, pause: src.pause === true });
        win.state.localFiles[deck] = { name: src.name };
        // Piste servie par URL : le chemin relatif est dans l'URL (`?path=`).
        var decoded = '';
        try {
          var m = /[?&]path=([^&]+)/.exec(String(src.url));
          decoded = m ? decodeURIComponent(m[1]) : '';
        } catch (_) { decoded = ''; }
        markDeck(deck, 'local:' + (decoded || String(src.name || '')));
      } else {
        calls.local.push({ deck, name: src.file && src.file.name });
        win.state.localFiles[deck] = src.file;
        markDeck(deck, 'local:' + String((src.file && src.file.name) || ''));
      }
      win.state.sourceKind[deck] = 'local';
      win.state.videoIds[deck] = '';
      const p = players[deck];
      p.status = src.pause ? 2 : 1;
      p.cur = Number(src.cueAt) || 0;
      p.dur = 120;
      return Promise.resolve(true);
    },
  };

  win.AudioEngine = {
    resume() {},
    isScratchEngaged() { return setup.scratchEngaged || false; },
    rampCrossfade(to, sec) { calls.ramp.push({ to, sec }); return to; },
  };
  win.YTMixer = {
    setCrossfade(p) { calls.crossfade.push(p); return p; },
    applyVolumes() { calls.applied += 1; },
  };
  win.FolderLibrary = {
    hasFolder: () => !!setup.folder,
    isReachable: () => setup.reachable !== false,
    resolve: (p) => Promise.resolve(!setup.folder ? null : setup.folderUrl
      ? '/api/mobile-folder/file?path=' + encodeURIComponent(p)
      : { name: String(p).split('/').pop(), size: 10 }),
  };
  win.window = win;
  // Les délais du fondu sont écrasés : 1 s devient ~5 ms dans les tests.
  win.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms, 5));
  win.clearTimeout = (id) => clearTimeout(id);
  win.setInterval = () => 0;
  win.clearInterval = () => {};

  const sandbox = {
    window: win, console: console, Promise: Promise, Object: Object, Number: Number,
    String: String, Array: Array, Date: Date, Math: Math, JSON: JSON, isNaN: isNaN,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/deck-runtime.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/playlist-mix.js'), 'utf8'), sandbox);

  return {
    win,
    players,
    calls,
    durations,
    Mix: win.PlaylistMix,
    // Une piste déjà en lecture : l'app l'a enregistrée sur la voie.
    mark(deck, key) { markDeck(deck, key); },
    pause(decks) { (decks || []).forEach((d) => players[d].pauseVideo()); },
  };
}

function ytEntry(id, extra) {
  return Object.assign({
    id: id, src: 'yt', path: '', url: '', title: 'Piste ' + id,
    duration: 200, cueAt: 0, cueEndAt: 0,
  }, extra || {});
}

(async function () {
  // --- Démarrage : A joue, B préchargée en pause -------------------------
  {
    const order = [ytEntry('AAAAAAAAAAA'), ytEntry('BBBBBBBBBBB'), ytEntry('CCCCCCCCCCC')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);

    const st = await t.Mix.start();
    ok(st && st.running === true, 'start() lance le mix');
    ok(st.total === 3 && st.orderIndex === 0 && st.deck === 'A', 'première piste sur A');
    ok(t.players.A.status === 1, 'A joue');
    ok(t.calls.crossfade[0] === 0, 'crossfader ramené à 0 (A audible)');
    ok(t.calls.ramp.length === 0, 'aucun fondu au démarrage');
    ok(t.players.B.status === 2 && t.calls.cue.some((c) => c.deck === 'B' && c.id === 'BBBBBBBBBBB'),
      'piste suivante préchargée en pause sur B');
    ok(t.calls.cue[0].cueAt === 0, 'préchargement au cue');

    // --- Fondu A → B -----------------------------------------------------
    t.players.A.cur = 199.5; // fin - fadeSec
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === 1 && t.calls.ramp[0].to === 1 && t.calls.ramp[0].sec === 1,
      'rampCrossfade(1, 1 s) au bon moment');
    ok(t.players.B.status === 1, 'B démarre pendant le fondu');
    ok(t.calls.crossfade.indexOf(100) !== -1, 'slider crossfade à 100 (B)');
    ok(t.players.A.status === 2, 'A mise en pause après le fondu');
    const after = t.Mix.status();
    ok(after.orderIndex === 1 && after.deck === 'B', 'le mix bascule sur B');
    ok(t.calls.cue.some((c) => c.deck === 'A' && c.id === 'CCCCCCCCCCC'), 'piste d’après préchargée sur A');

    // --- Un seul fondu par transition -----------------------------------
    const ramps = t.calls.ramp.length;
    t.players.B.cur = 199.9;
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === ramps + 1, 'fondu suivant déclenché');
    ok(t.Mix.status().deck === 'A', 'alternance B → A');

    // --- Fin de playlist : retour au début, le mix continue -----------------
    const rampsLoop = t.calls.ramp.length;
    t.players.A.cur = 200; // fin réelle de la dernière entrée
    t.Mix.tick();
    await sleep(40);
    const looped = t.Mix.status();
    ok(t.Mix.isRunning() === true && looped.orderIndex === 0 && looped.deck === 'B',
      'dernière piste : le mix repart au début de la playlist (index 0, voie B)');
    ok(t.calls.ramp.length === rampsLoop + 1, 'la boucle passe par un fondu, pas par un arrêt');
    ok(t.calls.cue.some((c) => c.deck === 'B' && c.id === 'AAAAAAAAAAA'),
      'la première entrée était préchargée pour la boucle');
  }

  // --- Une seule entrée : la playlist tourne sur elle-même, sans fin ------
  {
    const t = setup([ytEntry('SOLOAAAAAAA')]);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);
    const st = await t.Mix.start();
    ok(st && st.running === true && st.total === 1, 'une entrée : le mix démarre quand même');
    ok(t.calls.cue.some((c) => c.deck === 'B' && c.id === 'SOLOAAAAAAA'),
      'une entrée : elle-même est préchargée sur l’autre voie');
    ok(st.next === 'Piste SOLOAAAAAAA', 'une entrée : le statut annonce la même piste ensuite');

    t.players.A.cur = 199.5;
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === 1 && t.calls.ramp[0].to === 1, 'une entrée : fondu vers l’autre voie');
    ok(t.Mix.isRunning() === true && t.Mix.status().deck === 'B' && t.Mix.status().orderIndex === 0,
      'une entrée : la piste repart sur la voie libre, le mix continue');
    ok(t.calls.cue.filter((c) => c.deck === 'A').length >= 2, 'une entrée : la voie libérée est réarmée');

    t.players.B.cur = 199.5;
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === 2 && t.Mix.status().deck === 'A' && t.Mix.isRunning() === true,
      'une entrée : la boucle ne s’arrête jamais (2e tour)');
    t.Mix.stop();
  }

  // --- Le mix démarre sur le morceau déjà en lecture ----------------------
  {
    const order = [
      ytEntry('DDDDDDDDDDD'), ytEntry('EEEEEEEEEEE'),
      ytEntry('FFFFFFFFFFF'), ytEntry('GGGGGGGGGGG'),
    ];
    // La 3e entrée joue dans la voie A : c'est elle la tête du mix.
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);
    await t.win.YTMixerApp.cueTrack('A', { id: 'FFFFFFFFFFF' }, 0);
    t.players.A.status = 1;
    t.players.A.cur = 42;

    const cuesBefore = t.calls.cue.length;
    const st = await t.Mix.start();
    ok(st && st.running === true, 'mix armé');
    ok(st.orderIndex === 2 && st.deck === 'A', 'le mix démarre sur l’entrée en cours (index 2)');
    ok(t.calls.cue.length === cuesBefore + 1
      && t.calls.cue.some((c) => c.deck === 'B' && c.id === 'GGGGGGGGGGG'),
      'la tête en lecture n’est pas rechargée, l’entrée suivante est préchargée sur B');
    ok(t.players.A.cur === 42, 'la position du morceau en cours est conservée');
    t.Mix.stop();

    // Voie B en lecture : le morceau y reste — même tête, même voie.
    const t2 = setup(order);
    t2.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t2.Mix.setFadeSec(1);
    await t2.win.YTMixerApp.cueTrack('B', { id: 'EEEEEEEEEEE' }, 0);
    t2.players.B.status = 1;
    const st2 = await t2.Mix.start();
    ok(st2.orderIndex === 1 && st2.deck === 'B', 'une lecture sur B devient la tête (index 1), sur sa voie');
    ok(!t2.calls.cue.some((c) => c.deck === 'A' && c.id === 'EEEEEEEEEEE'),
      'la tête n’est pas rechargée sur A : le morceau en cours continue');
    ok(t2.calls.cue.some((c) => c.deck === 'A' && c.id === 'FFFFFFFFFFF'),
      'l’entrée suivante est préparée sur A');
    t2.Mix.stop();

    // Morceau chargé mais en pause : ce n'est pas une écoute en cours.
    const t3 = setup(order);
    t3.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t3.Mix.setFadeSec(1);
    await t3.win.YTMixerApp.cueTrack('A', { id: 'FFFFFFFFFFF' }, 0);
    const st3 = await t3.Mix.start();
    ok(st3.orderIndex === 0, 'voie en pause : le mix repart du premier rang');
    t3.Mix.stop();

    // Morceau hors playlist en lecture : le mix ne s'y accroche pas.
    const t4 = setup(order);
    t4.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t4.Mix.setFadeSec(1);
    await t4.win.YTMixerApp.cueTrack('A', { id: 'ZZZZZZZZZZZ' }, 0);
    t4.players.A.status = 1;
    const st4 = await t4.Mix.start();
    ok(st4.orderIndex === 0 && t4.calls.cue.some((c) => c.deck === 'A' && c.id === 'DDDDDDDDDDD'),
      'morceau étranger à la liste : le mix démarre sur le premier rang');
    t4.Mix.stop();
  }

  // --- Lecture forcée d'une autre entrée : le mix reste armé (§28.14) -----
  {
    const t = setup([ytEntry('MMMMMMMMMMM'), ytEntry('NNNNNNNNNNN'), ytEntry('OOOOOOOOOOO')]);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(2);
    await t.Mix.start();
    ok(t.Mix.isRunning() && t.players.A.status === 1,
      'la prise de main ne désarme pas le mix et ne coupe pas la voie active');

    // Le morceau demandé est chargé sur l'autre voie (`owner: 'manual'`), puis le
    // mix le reprend : `follow` le déclare tête de liste, sans gel ni état
    // intermédiaire (`handoff`/`adopt` n'existent plus).
    await t.win.YTMixerApp.cueTrack('B', { id: 'NNNNNNNNNNN' }, 0);
    t.players.B.status = 1;
    const followed = t.Mix.follow(Object.assign(ytEntry('NNNNNNNNNNN'), { index: 1 }), 'B');
    ok(followed && followed.running && followed.orderIndex === 1 && followed.deck === 'B',
      'follow fait du morceau demandé la nouvelle tête de liste, mix toujours armé');
    await sleep(30);
    ok(t.calls.cue.some((c) => c.deck === 'A' && c.id === 'OOOOOOOOOOO'),
      'l’entrée suivante est préchargée sur la voie libérée');
    t.players.B.cur = 199;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.status().orderIndex === 2 && t.Mix.status().deck === 'A',
      'l’enchaînement continue au morceau suivant celui qui a été choisi');
  }

  // --- Chargement manuel dans la voie qui joue : adopté, pas d'arrêt ------
  {
    const t = setup([ytEntry('RRRRRRRRRRR'), ytEntry('SSSSSSSSSSS'), ytEntry('TTTTTTTTTTT')]);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    // L'utilisateur charge la troisième entrée à la main dans la voie active.
    await t.win.YTMixerApp.cueTrack('A', { id: 'TTTTTTTTTTT' }, 0);
    t.players.A.status = 1;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.isRunning() && t.Mix.status().orderIndex === 2 && t.Mix.status().deck === 'A',
      'un autre morceau de la liste devient la tête du mix sans l’arrêter');
    ok(!t.calls.cue.some((c) => !c.id), 'aucun préchargement hors bornes de la liste');
  }

  // --- Morceau étranger à la liste : le mix s'arrête (plus de tête) -------
  {
    const t = setup([ytEntry('UUUUUUUUUUU'), ytEntry('VVVVVVVVVVV')]);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    await t.win.YTMixerApp.cueTrack('A', { id: 'ZZZZZZZZZZZ' }, 0);
    t.players.A.status = 1;
    t.Mix.tick();
    ok(t.Mix.isRunning() === false, 'un morceau hors playlist arrête le mix');
  }

  // --- « Lancer le mix » reprend sur le morceau déjà en lecture ----------
  {
    const order = [ytEntry('AAAAAAAAAAA'), ytEntry('BBBBBBBBBBB'), ytEntry('CCCCCCCCCCC')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    // L'utilisateur a lancé la 2e ligne de la playlist : elle joue sur A.
    t.win.state.videoIds.A = 'BBBBBBBBBBB';
    t.mark('A', 'yt:BBBBBBBBBBB');
    t.players.A.status = 1;
    t.players.A.cur = 42;
    t.players.A.dur = 200;
    const st = await t.Mix.start();
    ok(st && st.running === true && st.orderIndex === 1 && st.deck === 'A',
      'start() met le morceau en lecture en tête du mix');
    ok(t.players.A.cur === 42 && t.players.A.status === 1,
      'le morceau en cours n’est ni rechargé ni rembobiné');
    ok(t.calls.cue.filter((c) => c.deck === 'A').length === 0,
      'aucun chargement sur la voie qui joue');
    ok(t.calls.cue.some((c) => c.deck === 'B' && c.id === 'CCCCCCCCCCC'),
      'la piste suivante est préparée sur l’autre voie');
    ok(t.calls.crossfade[0] === 0, 'crossfader ramené côté de la voie qui joue');
    t.Mix.stop();
  }

  // --- Reprise sur la voie B et morceau hors playlist --------------------
  {
    const order = [ytEntry('DDDDDDDDDDD'), ytEntry('EEEEEEEEEEE')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.win.state.videoIds.B = 'EEEEEEEEEEE';
    t.mark('B', 'yt:EEEEEEEEEEE');
    t.players.B.status = 1;
    t.players.B.cur = 12;
    const st = await t.Mix.start();
    ok(st && st.orderIndex === 1 && st.deck === 'B', 'start() reprend sur la voie qui joue (B)');
    ok(t.players.B.cur === 12 && t.players.B.status === 1, 'voie B intacte');
    ok(t.calls.crossfade[0] === 100, 'crossfader sur la voie qui joue');
    t.Mix.stop();

    const t2 = setup([ytEntry('FFFFFFFFFAA'), ytEntry('FFFFFFFFFBB')]);
    t2.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t2.win.state.videoIds.A = 'ZZZZZZZZZZZ'; // morceau venu de la recherche
    t2.mark('A', 'yt:ZZZZZZZZZZZ');
    t2.players.A.status = 1;
    const st2 = await t2.Mix.start();
    ok(st2 && st2.orderIndex === 0 && st2.deck === 'A',
      'un morceau hors playlist ne déplace pas le départ du mix');
    ok(t2.calls.cue.some((c) => c.deck === 'A' && c.id === 'FFFFFFFFFAA'),
      'le mix démarre sur la première entrée');
    t2.Mix.stop();
  }

  // --- Préchargement écrasé par un chargement manuel ---------------------
  {
    const t = setup([ytEntry('DDDDDDDDDDD'), ytEntry('EEEEEEEEEEE'), ytEntry('FFFFFFFFFFFF'.slice(0, 11))]);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    // La voie libre (B) précharge la 2e entrée, puis l'utilisateur y charge autre chose.
    await t.win.YTMixerApp.cueTrack('B', { id: 'ZZZZZZZZZZZ' }, 0);
    t.players.B.status = 1;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.isRunning() && t.Mix.status().deck === 'A',
      'la tête du mix ne change pas quand c’est la voie libre qui est modifiée');
    ok(t.calls.cue.filter((c) => c.deck === 'B' && c.id === 'EEEEEEEEEEE').length >= 1,
      'l’entrée suivante est reprogrammée au lieu de fondre vers un morceau étranger');
  }

  // --- Prise de main pendant un fondu ------------------------------------
  {
    const t = setup([ytEntry('PPPPPPPPPPP'), ytEntry('QQQQQQQQQQQ')]);
    t.Mix.setTiming({ tickMs: 5, leadMs: 50, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(2);
    await t.Mix.start();
    t.players.A.cur = 198;
    t.Mix.tick();
    // Pendant un fondu, les deux voies jouent : c'est `status()` qui le dit, et
    // c'est de là que la lecture manuelle déduit quelle voie sort (voir
    // `test_queue_row_play`). Aucun état de prise de main à geler ici.
    const st = t.Mix.status();
    ok(st.fading === true && st.deck === 'A',
      'pendant un fondu, le mix annonce sa voie sortante et son fondu en cours');
    ok(t.Mix.isRunning() && t.players.A.status === 1 && t.players.B.status === 1,
      'prise de main pendant un fondu laisse les deux lecteurs et le mix en place');
    const followed = t.Mix.follow(Object.assign(ytEntry('QQQQQQQQQQQ'), { index: 1 }), 'B');
    ok(followed && followed.fading === false && followed.orderIndex === 1 && followed.deck === 'B',
      'follow reprend la main sur la voie entendue, sans laisser un fondu armé');
  }

  // --- Entrée cassée sautée ---------------------------------------------
  {
    const order = [ytEntry('DDDDDDDDDDD'), ytEntry('EEEEEEEEEEE')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 10 });
    // La première entrée ne charge jamais de durée : elle doit être sautée.
    t.win.YTMixerApp.cueTrack = function (deck, track, cueAt) {
      t.win.state.videoIds[deck] = track.id;
      t.players[deck].status = 2;
      t.players[deck].dur = track.id === 'DDDDDDDDDDD' ? 0 : 150;
      t.players[deck].cur = Number(cueAt) || 0;
      return Promise.resolve(true);
    };
    const st = await t.Mix.start();
    ok(st && st.running === true && st.orderIndex === 1, 'entrée sans durée sautée');
    ok(st.skipped === 1, 'compteur d’entrées ignorées');
  }

  // --- Interruption par changement de piste ------------------------------
  {
    const order = [ytEntry('FFFFFFFFFAA'), ytEntry('FFFFFFFFFBB')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    t.win.state.videoIds.A = 'ZZZZZZZZZZZ'; // l'utilisateur charge autre chose
    t.mark('A', 'yt:ZZZZZZZZZZZ');
    t.Mix.tick();
    ok(t.Mix.isRunning() === false, 'changement de piste sur la voie active arrête le mix');
    ok(t.players.A.status === 2, 'voie active mise en pause');
  }

  // --- Arrêt manuel ------------------------------------------------------
  {
    const order = [ytEntry('GGGGGGGGGGG'), ytEntry('HHHHHHHHHHH')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    t.players.A.cur = 199.9;
    t.Mix.tick();
    const st = t.Mix.stop();
    await sleep(30);
    ok(st.running === false && t.Mix.isRunning() === false, 'stop() arrête le mix');
    ok(t.players.B.status !== 1, 'aucune voie ne continue après l’arrêt');
  }

  // --- Vider la playlist ne coupe pas la lecture en cours -----------------
  {
    const order = [ytEntry('VVVVVVVVVVV'), ytEntry('WWWWWWWWWWW')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    ok(t.players.A.status === 1, 'le mix joue sur A avant l’édition de la playlist');
    const st = t.Mix.stop({ keepPlaying: true });
    ok(st.running === false && t.Mix.isRunning() === false,
      'vider la playlist désarme le mix (keepPlaying)');
    ok(t.players.A.status === 1, 'le morceau en cours continue de jouer');
    ok(t.players.B.status !== 1, 'la voie de préchargement reste silencieuse');
  }

  // --- Vider la playlist pendant un fondu ---------------------------------
  {
    const order = [ytEntry('XXXXXXXXXXXXXXXX'), ytEntry('YYYYYYYYYYY')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(2);
    await t.Mix.start();
    t.players.A.cur = 199; // seuil de fondu : la bascule vers B démarre
    t.Mix.tick();
    ok(t.players.B.status === 1 && t.Mix.status().fading === true, 'fondu A → B engagé');
    t.Mix.stop({ keepPlaying: true });
    ok(t.players.A.status === 1 && t.players.B.status === 1,
      'pendant un fondu, vider la playlist ne coupe aucune des deux voies à l’instant du clic');
    await sleep(40);
    ok(t.players.B.status === 1, 'la voie entrante continue après la courbe');
    ok(t.players.A.status === 2, 'la voie sortante est coupée à la fin de la courbe déjà programmée');
  }

  // --- Fichier local prioritaire ----------------------------------------
  {
    const order = [
      { id: 'Sub/01.mp3', src: 'local', path: 'Sub/01.mp3', title: 'Local 1', duration: 0, cueAt: 0, cueEndAt: 0 },
      { id: 'IIIIIIIIIII', src: 'yt', path: '', title: 'Distant', duration: 100, cueAt: 0, cueEndAt: 0 },
    ];
    setup.folder = true;
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    ok(t.calls.local.length >= 1 && t.calls.local[0].name === '01.mp3', 'MP3 du dossier joué en priorité');
    ok(t.players.A.dur === 120, 'durée lue depuis le fichier local');
    // Après adoption, la voie attend le nom du fichier pour la garde d'interruption.
    t.Mix.tick();
    ok(t.Mix.isRunning() === true, 'le mix continue avec un fichier local');
    setup.folder = false;
  }

  // --- MP3 servis par SAF (URL) : le mix conserve l'identité de piste --------
  {
    const order = Array.from({ length: 1586 }, (_, index) => {
      const name = 'Track-' + String(index).padStart(4, '0') + '.mp3';
      return { id: name, src: 'local', path: name, title: name, duration: 0, cueAt: 0, cueEndAt: 0 };
    });
    setup.folder = true;
    setup.folderUrl = true;
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    const started = await t.Mix.start();
    ok(started && started.running && started.total === 1586,
      'playlist SAF de 1586 pistes s’arme au lieu d’être arrêtée immédiatement');
    ok(t.calls.localUrl[0] && t.calls.localUrl[0].url === '/api/mobile-folder/file?path=Track-0000.mp3',
      'un chemin URL SAF passe au chargement local en streaming');
    t.Mix.tick();
    ok(t.Mix.isRunning() && t.Mix.status().orderIndex === 0,
      'le tick reconnaît la piste SAF chargée et garde le mix armé');
    t.Mix.stop();
    setup.folder = false;
    setup.folderUrl = false;
  }

  // --- Mobile : morceau lancé à la main (URL du dossier) puis « Lancer le mix »
  {
    const order = [0, 1, 2].map((index) => {
      const name = 'Piste-' + index + '.mp3';
      return { id: name, src: 'local', path: name, title: name, duration: 0, cueAt: 0, cueEndAt: 0 };
    });
    setup.folder = true;
    setup.folderUrl = true;
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    // ▶ de la 2e ligne, tel que `loadQueuedLocalFile` le fait sur mobile : le
    // résolveur rend une URL de flux, donc `localFiles` porte la CHAÎNE de
    // l'URL (pas un `File`), et le chemin relatif ne vit que dans le lecteur.
    t.win.state.sourceKind.A = 'local';
    t.win.state.videoIds.A = '';
    t.win.state.localFiles.A = '/api/mobile-folder/file?path=Piste-1.mp3';
    t.win.state.localQueuePaths.A = 'Piste-1.mp3';
    t.mark('A', 'local:Piste-1.mp3');
    t.players.A.lastLocalPath = 'Piste-1.mp3';
    t.players.A.status = 1;
    t.players.A.cur = 30;
    t.players.A.dur = 120;

    const st = await t.Mix.start();
    ok(st && st.running === true && st.orderIndex === 1 && st.deck === 'A',
      'mobile : le morceau lancé à la main devient la tête (index 1), le mix ne repart pas du haut');
    ok(t.players.A.cur === 30 && t.players.A.status === 1,
      'mobile : le morceau en cours n’est ni rechargé ni rembobiné');
    ok(t.calls.localUrl.every((c) => c.deck !== 'A'),
      'mobile : aucun rechargement sur la voie qui joue');
    ok(t.calls.localUrl.some((c) => c.deck === 'B' && /Piste-2\.mp3/.test(c.url)),
      'mobile : le morceau suivant de la liste est préparé sur l’autre voie');

    // Le relevé suivant reconnaît la tête : sans le chemin relatif, la voie ne
    // « portait » plus l'entrée et le mix s'arrêtait au premier tick.
    t.Mix.tick();
    ok(t.Mix.isRunning() === true && t.Mix.status().orderIndex === 1,
      'mobile : le mix tient sa tête au tick suivant');

    // ▶ d'une autre ligne du dossier pendant le mix : `playQueueItem` prête la
    // voie libre puis appelle `adopt()`. La nouvelle tête reste suivie.
    t.win.state.sourceKind.B = 'local';
    t.win.state.localFiles.B = '/api/mobile-folder/file?path=Piste-2.mp3';
    t.win.state.localQueuePaths.B = 'Piste-2.mp3';
    t.mark('B', 'local:Piste-2.mp3');
    t.players.B.lastLocalPath = 'Piste-2.mp3';
    t.players.B.status = 1;
    t.players.B.cur = 1;
    t.players.B.dur = 120;
    t.Mix.follow(order[2], 'B');
    t.Mix.tick();
    ok(t.Mix.isRunning() === true && t.Mix.status().orderIndex === 2 && t.Mix.status().deck === 'B',
      'mobile : un autre morceau du dossier chargé à la main devient la tête sans arrêter le mix');
    t.Mix.stop();
    setup.folder = false;
    setup.folderUrl = false;
  }

  // --- Snapshot : la playlist peut changer sans casser le mix -----------
  {
    const order = [ytEntry('JJJJJJJJJJJ'), ytEntry('KKKKKKKKKKK')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    order.length = 0; // la popup se vide
    t.players.A.cur = 199.9;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.status().total === 2, 'snapshot conservé malgré une playlist vidée');
    ok(t.players.B.status === 1, 'la piste suivante joue quand même');
  }

  // --- Cue de fin : bornes, seek et enchaînement immédiat ----------------
  {
    // Entrée bornée : 200 s de fichier, mais cue de fin à 60 s.
    const order = [
      ytEntry('LLLLLLLLLLL', { cueAt: 10, cueEndAt: 60 }),
      ytEntry('MMMMMMMMMMM'),
    ];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(4);
    await t.Mix.start();
    ok(t.Mix.status().running === true, 'entrée bornée : le mix démarre');

    // Seek en arrière : le mix ne doit pas s'arrêter et ne doit rien déclencher.
    t.players.A.cur = 20;
    t.Mix.tick();
    ok(t.Mix.isRunning() === true && t.calls.ramp.length === 0,
      'seek en arrière : le mix continue, aucun fondu');

    // Seuil normal : cue de fin 60 s, fondu de 4 s → déclenchement à 56 s.
    t.players.A.cur = 57;
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === 1 && t.calls.ramp[0].sec === 4,
      'fondu déclenché à cueEnd − fadeSec, pas à la fin du fichier');
    ok(t.Mix.status().deck === 'B', 'enchaînement sur l’autre voie');
  }

  {
    // Seek au-delà du cue de fin : enchaînement immédiat, sans attendre la fin.
    const order = [
      ytEntry('NNNNNNNNNNN', { cueAt: 0, cueEndAt: 40 }),
      ytEntry('OOOOOOOOOOO'),
    ];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(4);
    await t.Mix.start();
    t.players.A.cur = 120; // bien après le cue de fin
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === 1, 'cue dépassé : bascule immédiate');
    ok(t.calls.ramp[0].sec > 0 && t.calls.ramp[0].sec <= 0.5,
      'bascule immédiate mais avec un micro-fondu (pas de clic)');
    ok(t.Mix.status().deck === 'B' && t.Mix.isRunning() === true,
      'la suite de la liste continue');
  }

  {
    // Fin de piste détectée par le lecteur (state 0) sans que le seuil n'ait
    // été vu (onglet throttlé) : on enchaîne quand même.
    const order = [ytEntry('PPPPPPPPPPP'), ytEntry('QQQQQQQQQQQ')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    await t.Mix.start();
    t.players.A.cur = 199;
    t.players.A.status = 0; // ENDED
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.status().deck === 'B' && t.Mix.isRunning() === true,
      'piste terminée sans seuil vu : enchaînement automatique');
  }

  {
    // Préchargement lent : le mix ne s'arrête plus, il retente puis enchaîne.
    const order = [ytEntry('RRRRRRRRRRR'), ytEntry('SSSSSSSSSSS')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 10 });
    let failPreload = true;
    const orig = t.win.YTMixerApp.cueTrack;
    t.win.YTMixerApp.cueTrack = function (deck, track, cueAt) {
      const ok = orig.call(t.win.YTMixerApp, deck, track, cueAt);
      if (failPreload && deck === 'B') { t.players.B.dur = 0; failPreload = false; }
      return ok;
    };
    await t.Mix.start();
    ok(t.Mix.status().running === true && t.players.A.status === 1, 'démarrage malgré une suivante indisponible');
    // Au seuil de fondu, la voie entrante n'est pas prête : on ne s'arrête pas.
    t.players.A.cur = 199.9;
    t.Mix.tick();
    ok(t.Mix.isRunning() === true, 'suivante non prête : le mix ne s’arrête pas');
    // Le rechargement de la voie libre aboutit : l’enchaînement reprend.
    await sleep(60);
    t.Mix.tick();
    await sleep(80);
    ok(t.Mix.isRunning() === true, 'le mix reste vivant après la relance');
    ok(t.players.B.status === 1 || t.Mix.status().deck === 'B',
      'enchaînement réalisé dès que la suivante est prête');
  }

  // --- Entrées décochées : ignorées par le mix ---------------------------
  {
    const order = [
      ytEntry('DDDDDDDDDDA'),
      ytEntry('EEEEEEEEEEB', { included: false }),
      ytEntry('FFFFFFFFFFC'),
    ];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);
    const st = await t.Mix.start();
    ok(st && st.total === 2, 'les entrées décochées ne comptent pas dans le mix');
    ok(st.position === 0, 'position de la piste en cours dans la playlist complète');
    ok(!t.calls.cue.some((c) => c.id === 'EEEEEEEEEEB'), 'une entrée décochée n’est jamais préchargée');
    t.players.A.cur = 199.5;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.status().orderIndex === 1 && t.Mix.status().position === 2,
      'l’enchaînement saute la décochée et joue la suivante cochée');
    ok(t.Mix.status().nextPosition === 0,
      'après la dernière cochée, la suite boucle sur la première ligne');
    t.Mix.stop();
  }

  // --- Tout décoché : refus explicite, aucun démarrage --------------------
  {
    const t = setup([ytEntry('GGGGGGGGGGA', { included: false })]);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    const st = await t.Mix.start();
    ok(st === null && t.Mix.isRunning() === false, 'aucun démarrage quand tout est décoché');
    ok(/décoch/i.test(t.Mix.status().hint || ''), 'message d’aide quand tous les morceaux sont décochés');
  }

  // --- Silence de tête sauté et bornes réécrites (§28.12) ----------------
  {
    setup.silence = (opts) => ({
      headSilence: 2.4,
      audibleEnd: (Number(opts.endAt) || 0) - 5,
      tailSilence: 5,
      measured: 'exact',
    });
    const order = [ytEntry('SSSSSSSSSSA'), ytEntry('SSSSSSSSSSB')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(4);
    await t.Mix.start();

    ok(t.players.A.cur === 2.4, 'départ de la 1re piste au cue + silence de tête');
    ok(t.players.B.cur === 2.4, 'préchargement de la suivante au même point audible');
    ok(t.calls.measure.length >= 2 && t.calls.measure[0].cueAt === 0 && t.calls.measure[0].endAt === 200,
      'mesure demandée sur les bornes de l’entrée (cue, fin)');
    ok(t.calls.measure[0].deck === 'A' && t.calls.measure.some((m) => m.deck === 'B'),
      'une mesure par voie, sur sa propre source');

    const write = t.calls.setCues[0];
    ok(!!write && write.cueFit === true && Math.abs(write.cueAt - 2.4) < 0.01,
      'bornes réécrites avec le drapeau cueFit');
    ok(!!write && write.cueEndAt === 195, 'fin mesurée écrite dans l’entrée');
    ok(t.calls.setCues.length === 2 && t.calls.setCues[1].position === 1,
      'une écriture par entrée, à sa position dans la playlist');

    // Le fondu se place sur la fin AUDIBLE, pas sur la fin du fichier.
    t.calls.ramp.length = 0;
    t.players.A.cur = 192;
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === 1 && t.calls.ramp[0].sec === 4,
      'fondu lancé à audibleEnd − fadeSec (192 s), pas à 196 s');
    ok(t.Mix.status().deck === 'B', 'enchaînement après le fondu');
    t.Mix.stop();
    setup.silence = null;
  }

  // --- Entrée déjà ajustée : aucune mesure, aucun double décalage ---------
  {
    const order = [
      ytEntry('TTTTTTTTTTA', { cueAt: 12, cueEndAt: 180, cueFit: true }),
      ytEntry('TTTTTTTTTTB', { cueAt: 5, cueEndAt: 150, cueFit: true }),
    ];
    const t = setup(order); // aucun TrackSilence : rien ne doit être mesuré
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(4);
    await t.Mix.start();
    ok(t.calls.measure.length === 0, 'entrée ajustée : aucune mesure déclenchée');
    ok(t.players.A.cur === 12, 'départ exactement au cue enregistré (pas de second décalage)');
    ok(t.players.B.cur === 5, 'suivante ajustée jouée à son cue enregistré');
    ok(t.calls.setCues.length === 0, 'aucune réécriture des bornes');
    ok(t.players.B.dur === 200 && t.Mix.isRunning() === true, 'le mix reste nominal');
    t.Mix.stop();
  }

  // --- Sortante déjà muette et dernière entrée ---------------------------
  {
    setup.silence = { headSilence: 0, audibleEnd: 150, tailSilence: 50, measured: 'exact' };
    const order = [ytEntry('UUUUUUUUUUA'), ytEntry('UUUUUUUUUUB')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(4);
    await t.Mix.start();
    ok(t.calls.ramp.length === 0, 'aucun fondu avant le seuil');

    // La fin mesurée est atteinte : on enchaîne sans attendre la fin du fichier
    // ni le seuil de fondu (150 < 196).
    t.players.A.cur = 151;
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === 1 && t.calls.ramp[0].sec <= 0.5,
      'sortante déjà muette : bascule immédiate avec micro-fondu');
    ok(t.Mix.status().deck === 'B', 'la piste suivante prend la main');

    // Dernière entrée : elle enchaîne elle aussi — sur la première.
    t.players.B.cur = 151;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.isRunning() === true && t.Mix.status().orderIndex === 0,
      'dernière entrée : retour à la première, le mix continue');
    setup.silence = null;
  }

  // --- Filtre de recherche : le mix ne sort pas des lignes affichées ------
  {
    // 5 entrées, 2 retenues par le filtre « salif » ; l'entrée décochée du
    // filtre reste exclue.
    const order = [
      ytEntry('SALIFAAAAA1'),
      ytEntry('AUTREBBBBB2'),
      ytEntry('SALIFCCCCC3', { included: false }),
      ytEntry('AUTREDDDDD4'),
      ytEntry('SALIFEEEEE5'),
    ];
    const t = setup(order);
    setup.filter = (row) => /^SALIF/.test(row.id);
    setup.filterQuery = 'salif';
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);

    const st = await t.Mix.start();
    ok(st && st.running === true, 'filtre : le mix démarre');
    ok(st.total === 2, 'filtre : seules les entrées affichées et cochées comptent (2/5)');
    ok(st.query === 'salif', 'filtre : le statut rappelle le filtre appliqué');
    ok(t.calls.cue.some((c) => c.deck === 'A' && c.id === 'SALIFAAAAA1'),
      'filtre : la tête est la 1re entrée affichée');
    ok(t.calls.cue.some((c) => c.deck === 'B' && c.id === 'SALIFEEEEE5'),
      'filtre : la suivante saute les entrées hors filtre');
    ok(t.calls.cue.every((c) => !/^AUTRE/.test(c.id)), 'filtre : aucun morceau hors filtre chargé');

    // Le calcul est exposé pur (aucun état, aucun chargement) : la vérification
    // end-to-end dans le navigateur s'appuie sur la même fonction.
    const p = t.Mix.plan(order, setup.filter, 'salif');
    ok(p.order.length === 2 && p.orderPositions.join(',') === '0,4',
      'plan() : ordre filtré et positions dans la playlist complète');
    ok(p.query === 'salif', 'plan() : la requête accompagne le périmètre');
    const plain = t.Mix.plan(order.map((e) => Object.assign({}, e, { included: true })), null, '');
    ok(plain.order.length === 5 && plain.query === '', 'plan() sans filtre : toute la playlist');

    // Fin du périmètre : la boucle revient sur la 1re entrée retenue, jamais
    // sur les morceaux hors filtre.
    t.players.A.cur = 199.5;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.status().orderIndex === 1 && t.Mix.status().deck === 'B', 'filtre : enchaînement sur la 2e');
    const ramps = t.calls.ramp.length;
    t.players.B.cur = 199.5;
    t.Mix.tick();
    await sleep(40);
    ok(t.calls.ramp.length === ramps + 1 && t.Mix.status().orderIndex === 0
      && t.Mix.status().deck === 'A',
      'filtre : la boucle repart sur la 1re entrée du périmètre');
    ok(t.calls.cue.every((c) => !/^AUTRE/.test(c.id)), 'filtre : la boucle ne sort jamais du périmètre');
    ok(t.Mix.isRunning() === true, 'filtre : le mix continue indéfiniment dans son périmètre');
    t.Mix.stop();
    setup.filter = null;
    setup.filterQuery = '';
  }

  // --- Filtre sans résultat : message explicite, mix non armé -------------
  {
    const order = [ytEntry('SALIFAAAAA1'), ytEntry('SALIFBBBBB2')];
    const t = setup(order);
    setup.filter = () => false;
    setup.filterQuery = 'salif keita';
    const st = await t.Mix.start();
    ok(st === null && t.Mix.isRunning() === false, 'filtre vide : le mix ne démarre pas');
    ok(t.Mix.status().hint.indexOf('salif keita') !== -1,
      'filtre vide : le message nomme le filtre à effacer');
    setup.filter = null;
    setup.filterQuery = '';
  }

  // --- Ordre aléatoire (🔀) : le mix suit le tirage de la popup -----------
  {
    const order = [ytEntry('SHUFAAAAAA1'), ytEntry('SHUFBBBBBB2'), ytEntry('SHUFCCCCCC3'), ytEntry('SHUFDDDDDD4')];
    const t = setup(order);
    // Tirage figé de la popup : 3e ligne, 1re, 4e, 2e. Le stub imite le contrat
    // réel (`orderPositions(positions, items)` → positions réordonnées).
    const drawn = [2, 0, 3, 1];
    t.win.QueuePanel.isShuffled = () => true;
    t.win.QueuePanel.orderPositions = (positions) => drawn.filter((p) => (positions || []).indexOf(p) !== -1);

    const p = t.Mix.plan(order, null, '');
    ok(p.orderPositions.join(',') === '2,0,3,1', 'aléatoire : plan() suit l’ordre tiré par la popup');
    ok(p.order.map((e) => e.id).join(',') === 'SHUFCCCCCC3,SHUFAAAAAA1,SHUFDDDDDD4,SHUFBBBBBB2',
      'aléatoire : le contenu du plan suit les positions tirées');

    const st = await t.Mix.start();
    ok(st && st.running === true, 'aléatoire : le mix démarre');
    ok(st.orderIndex === 0 && st.total === 4, 'aléatoire : la tête est la 1re du tirage (0/4)');
    const head = t.calls.cue.find((c) => c.deck === 'A');
    ok(head && head.id === 'SHUFCCCCCC3', 'aléatoire : la voie A démarre sur la tête du tirage');
    const preload = t.calls.cue.filter((c) => c.deck === 'B').pop();
    ok(preload && preload.id === 'SHUFAAAAAA1',
      'aléatoire : la voie B précharge la suivante du tirage, pas la ligne suivante');
    ok(st.next === 'Piste SHUFAAAAAA1', 'aléatoire : le statut annonce la suite du tirage');
    t.Mix.stop();
    delete t.win.QueuePanel.isShuffled;
    delete t.win.QueuePanel.orderPositions;
  }

  // --- Pause depuis un casque : le mix gèle, puis repart au même point -----
  {
    const order = [ytEntry('PAUSEAAAAA1'), ytEntry('PAUSEBBBBB2'), ytEntry('PAUSECCCCC3')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);

    const st = await t.Mix.start();
    ok(t.Mix.isPaused() === false, 'pause : le mix démarre actif');
    ok(st.paused === false, 'pause : le statut expose paused = false');

    // Un appui sur le casque : le mix gèle, la voie est mise en pause.
    t.players.A.cur = 100;
    const frozen = t.Mix.pause();
    ok(frozen === true, 'pause : pause() gèle le mix');
    ok(t.Mix.isPaused() === true, 'pause : isPaused() le confirme');
    t.pause(['A']);
    ok(t.players.A.status === 2, 'pause : la voie en cours est en pause');
    ok(t.players.B.status === 2, 'pause : la voie préchargée reste en pause');

    // Le tick est gelé : même la fin de piste ne fait pas avancer le mix.
    t.players.A.cur = 250;
    t.Mix.tick();
    await sleep(40);
    ok(t.Mix.status().orderIndex === 0 && t.Mix.status().deck === 'A',
      'pause : le tick ne fait pas avancer le mix');
    ok(t.calls.ramp.length === 0, 'pause : aucun fondu ne part pendant la pause');
    ok(t.players.B.status === 2, 'pause : la voie libre n’est pas lancée');

    // Second appui : reprise au même point, la bascule repart ensuite.
    const resumed = t.Mix.resume();
    ok(resumed === true && t.Mix.isPaused() === false, 'reprise : resume() réactive le mix');
    ok(t.players.A.status === 1, 'reprise : la voie du mix rejoue');

    t.players.A.cur = 199.5;
    t.Mix.tick();
    await sleep(60);
    ok(t.calls.ramp.length === 1 && t.calls.ramp[0].to === 1,
      'reprise : la bascule repart une fois la lecture rendue [ramps=' + JSON.stringify(t.calls.ramp) + ']');
    await sleep(60);
    ok(t.Mix.status().orderIndex === 1 && t.Mix.status().deck === 'B',
      'reprise : le fondu interrompu se termine normalement');
    t.Mix.stop();
    ok(t.Mix.isPaused() === false, 'arrêt : la pause est oubliée');
  }

  // --- Pause en plein fondu : la bascule se termine, puis le mix gèle -------
  {
    const order = [ytEntry('FADEA000001'), ytEntry('FADEB000002'), ytEntry('FADEC000003')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);

    await t.Mix.start();
    // Seuil de fondu franchi : la voie entrante B démarre, le fondu est en vol.
    t.players.A.cur = 199.6;
    t.Mix.tick();
    ok(t.players.B.status === 1 && t.calls.ramp.length === 0, 'fondu en vol : B démarre, courbe pas encore partie');

    // Pause au milieu du fondu : les deux voies ne doivent pas rester audibles.
    t.Mix.pause();
    ok(t.Mix.status().orderIndex === 1 && t.Mix.status().deck === 'B',
      'fondu en vol : la bascule est terminée avant le gel');
    ok(t.calls.crossfade.indexOf(100) !== -1, 'fondu en vol : crossfader sur B, plus deux morceaux');
    ok(t.players.A.status === 2, 'fondu en vol : l’ancienne voie est arrêtée');
    ok(t.Mix.isPaused() === true, 'fondu en vol : le mix est gelé');
    await sleep(40);
    ok(t.calls.ramp.length === 0, 'fondu en vol : aucune courbe ne part après le gel');
  }

  // --- Dossier associé mais clé USB démontée -----------------------------
  {
    const order = [
      { id: 'USB/01.mp3', src: 'local', path: 'USB/01.mp3', title: 'USB 1', duration: 0, cueAt: 0, cueEndAt: 0 },
    ];
    setup.folder = true;
    setup.reachable = false;
    const t = setup(order);
    // La popup lit `folderMissing` pour proposer « 📁 Depuis dossier » : un
    // dossier associé mais injoignable (volume démonté par le système) doit y
    // figurer, sinon l'écran n'explique rien et accuse le fichier.
    await t.Mix.start();
    ok(t.Mix.status().folderMissing === true,
      'un dossier associé mais injoignable est signalé dans l’état du mix');
    setup.reachable = undefined;
    ok(t.Mix.status().folderMissing === false,
      'un dossier joignable n’est pas signalé manquant');
    t.Mix.stop({ keepPlaying: false });
    setup.folder = false;
  }

  // --- Compilation : chaque piste cochée EST une lecture du mix -----------
  {
    const comp = ytEntry('COMPILATION1', {
      duration: 300,
      chapters: [
        { start: 0, end: 100, title: 'Une', enabled: true },
        { start: 100, end: 200, title: 'Deux', enabled: false },
        { start: 200, end: 300, title: 'Trois', enabled: true },
      ],
    });
    const t = setup([comp, ytEntry('APRESAAAAAA')]);
    const computed = t.Mix.plan([comp, ytEntry('APRESAAAAAA')], null, '');
    ok(computed.order.length === 3, 'plan() : compilation dépliée (2 pistes cochées + 1 entrée)');
    ok(computed.order[0].track === true && computed.order[0].cueAt === 0 && computed.order[0].cueEndAt === 100,
      'plan() : la première piste porte ses bornes');
    ok(computed.order[1].cueAt === 200 && computed.order[1].trackIndex === 2,
      'plan() : la piste décochée est absente, la suivante prend sa place');
    ok(computed.orderPositions.join(',') === '0,0,1',
      'plan() : positions de playlist conservées (surlignage des deux pistes)');
    ok(computed.order[2].track === undefined, 'plan() : une entrée simple reste entière');
  }

  // --- Une piste décochée PENDANT le mix n’est pas jouée -------------------
  {
    const chapters = [
      { start: 0, end: 50, title: 'Une', enabled: true },
      { start: 50, end: 100, title: 'Deux', enabled: true },
      { start: 100, end: 150, title: 'Trois', enabled: true },
    ];
    const order = [ytEntry('COMPILMIDAAA', { duration: 150, chapters }), ytEntry('APRESMIXAAA')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);

    const st = await t.Mix.start();
    ok(st.total === 4, 'compilation : trois pistes + une entrée dans le mix');
    ok(t.calls.cue[0].cueAt === 0, 'la première piste démarre à son début');

    // L’utilisateur décoche la piste suivante alors qu’elle est préchargée sur B.
    order[0].chapters[1].enabled = false;
    t.players.A.cur = 50; // fin de la première piste
    t.Mix.tick();
    await sleep(60);
    ok(t.calls.cue.some((c) => c.deck === 'B' && c.cueAt === 100),
      'la piste décochée n’est pas jouée : la troisième est chargée à sa place');
    ok(t.players.B.cur === 100, 'la voie B est bien positionnée sur la piste suivante cochée');
    ok(t.Mix.status().orderIndex === 2, 'le mix saute le rang décoché');

    // Décocher TOUT le reste : le mix s’arrête au lieu de rejouer une piste décochée.
    order[0].chapters.forEach((c) => { c.enabled = false; });
    order[1].included = false;
    t.players.B.cur = 150;
    t.Mix.tick();
    await sleep(60);
    ok(t.Mix.isRunning() === false, 'plus rien de sélectionné : le mix se désarme');
    ok(t.players.B.status === 1, 'la piste en cours finit sa lecture (pas de coupure sèche)');
    ok(/décoch/i.test(t.Mix.status().hint), 'le mix explique pourquoi il s’est arrêté');
  }

  // --- Entrée simple décochée PENDANT le mix : enjambée --------------------
  {
    const order = [ytEntry('PREMIEREAAA'), ytEntry('DEUXIEMEAAA'), ytEntry('TROISIEMEAA')];
    const t = setup(order);
    t.Mix.setTiming({ tickMs: 5, leadMs: 1, durationTimeoutMs: 30 });
    t.Mix.setFadeSec(1);

    await t.Mix.start();
    ok(t.calls.cue.some((c) => c.deck === 'B' && c.id === 'DEUXIEMEAAA'), 'B précharge la deuxième entrée');

    // Décocher la deuxième après son préchargement.
    order[1].included = false;
    t.players.A.cur = 200;
    t.Mix.tick();
    await sleep(60);
    ok(t.calls.cue.some((c) => c.deck === 'B' && c.id === 'TROISIEMEAA'),
      'la deuxième, décochée, est sautée : la troisième est chargée sur B');
    ok(t.Mix.status().orderIndex === 2 && t.players.B.status === 1,
      'le mix enchaîne sur la troisième entrée');
  }

  if (failures) { console.error(failures + ' assertion(s) en échec.'); process.exit(1); }
  console.log('Mix de playlist : toutes les assertions passent.');
})().catch((err) => { console.error(err); process.exit(1); });