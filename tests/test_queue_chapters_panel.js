// English summary: Verify playlist compilation expansion, chapter playback and the info sheet list.
// tests/test_queue_chapters_panel.js — Compilations dans la popup (js/queue-panel.js).
//
// Ce que ce fichier épingle :
//   - la sonde de fond attache la structure d'une compilation longue ;
//   - le déploiement produit des `.queue-chapter-row`, jamais des `.queue-row`
//     (l'inclusion globale, le shuffle et le compteur restent intacts) ;
//   - chaque piste affiche son titre COMPLET puis « début · durée » ;
//   - ▶ sur une piste passe par cueAt/cueEndAt, sans nouvel état de lecture ;
//   - décocher une piste écrit la structure, sans retirer la ligne ;
//   - la fiche morceau liste les mêmes pistes.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('OK   : ' + label); return; }
  failures += 1;
  console.log('FAIL : ' + label);
}

const HTML = `
  <header class="app-header">
    <div class="header-actions">
      <button id="queue-open-btn" class="header-btn" type="button" aria-haspopup="dialog">♫ Playlist<span id="queue-open-count" hidden></span></button>
    </div>
  </header>
  <div class="deck-msg-bar" data-deck="A" hidden><button class="deck-queue-btn" data-deck="A" hidden>♫ File <span class="deck-queue-badge">0</span></button></div>
  <div class="deck-msg-bar" data-deck="B" hidden><button class="deck-queue-btn" data-deck="B" hidden>♫ File <span class="deck-queue-badge">0</span></button></div>
  <div id="queue-modal" class="modal queue-modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue"></div>
    <div class="modal-content">
      <header class="modal-header">
        <h2 id="queue-title">♫ Playlist</h2>
        <button id="queue-mix-toggle" class="queue-file-btn" aria-pressed="false"><span class="queue-mix-icon">▶</span> <span class="queue-mix-label">Lancer le mix</span></button>
        <button id="queue-shuffle" class="queue-file-btn"><span>🔀</span></button>
        <button id="queue-folder-link" class="queue-file-btn" hidden><span>📂</span></button>
        <span id="queue-totals"></span>
        <button id="queue-next" class="queue-file-btn"><span>&gt;&gt;</span></button>
        <button id="queue-close" class="modal-close" data-close-modal="queue">✕</button>
      </header>
      <p id="queue-notice" hidden></p>
      <div class="queue-search-row">
        <label><input id="queue-include-visible" type="checkbox" /><span>Morceaux affichés</span></label>
        <input id="queue-search-input" type="search" />
        <button id="queue-search-clear" hidden>✕</button>
        <span id="queue-search-count"></span>
      </div>
      <div id="queue-mix-status"></div>
      <div id="queue-body" class="queue-body"></div>
    </div>
  </div>
  <div id="queue-info-modal" class="modal queue-info-modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue-info"></div>
    <div class="modal-content">
      <header class="modal-header">
        <h2 id="queue-info-title">Métadonnées</h2>
        <button id="queue-info-close" class="modal-close" data-close-modal="queue-info">✕</button>
      </header>
      <p id="queue-info-subtitle"></p>
      <div class="queue-info-top">
        <dl id="queue-info-list"></dl>
        <div class="queue-info-artwork"><img id="queue-info-artwork" alt="" hidden /></div>
      </div>
      <div class="queue-info-bottom">
        <dl id="queue-info-more" hidden></dl>
        <section id="queue-info-description" hidden><h3>Description</h3><div id="queue-info-description-body"></div></section>
        <section id="queue-info-chapters" hidden>
          <h3 id="queue-info-chapters-heading">Pistes de la compilation</h3>
          <ol id="queue-info-chapters-list"></ol>
        </section>
      </div>
      <div class="queue-info-actions"><button id="queue-info-identify" type="button">Identifier</button></div>
      <section id="identify-song-panel" hidden><ol id="identify-song-process"></ol></section>
    </div>
  </div>`;

const LONG_TITLE = 'Get Ready To Ride The Lion To Zion';

// La structure telle que la route la renvoie : `dur` est calculée côté serveur.
const TRACKS = [
  { index: 1, start: 0, end: 242, dur: 242, title: 'Love Shine Bright', artist: '', enabled: true },
  { index: 2, start: 242, end: 548, dur: 306, title: LONG_TITLE, artist: '', enabled: true },
];

function makeEntry(index, over) {
  return Object.assign({
    index: index,
    id: 'compil' + String(index).padStart(5, '0'),
    src: 'yt',
    addedAt: 1700000000000,
    title: 'Entrée ' + index,
    uploader: 'Robert Keizers',
    duration: 4699,
    cueAt: 0,
    cueEndAt: 0,
    thumbnailUrl: '',
    resolved: true,
    cached: false,
    ready: false,
    status: 'queued',
    progress: null,
    file: '',
    included: true,
    chapters: [],
  }, over || {});
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate, label) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return true;
    await tick();
  }
  ok(false, label + ' (délai dépassé)');
  return false;
}

(async function () {
  const entries = [
    makeEntry(0, { title: 'CULTURE (Roots Reggae)', duration: 4699 }),
    makeEntry(1, { id: 'single000001', title: 'Morceau simple', duration: 210 }),
    // MP3 du dossier musique : sa structure est dans ses frames CHAP, que le
    // serveur lit et écrit sur l'entrée. Durée inconnue (0) : la demande doit
    // quand même avoir lieu, c'est le cas normal d'une compilation importée.
    makeEntry(2, { src: 'local', id: 'Culture/compil.mp3', path: 'Culture/compil.mp3', title: 'Culture', duration: 0 }),
  ];
  const calls = { chapters: [], patches: [], chapterFetch: [], resolve: [] };

  const dom = new JSDOM('<!doctype html><html><body>' + HTML + '</body></html>', {
    url: 'http://127.0.0.1:5400/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'deck-runtime.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'queue-panel.js'), 'utf8'));

  win.fetch = function (url, options) {
    const method = (options && options.method) || 'GET';
    const href = String(url);
    if (method === 'PATCH' && /\/chapters$/.test(href)) {
      const body = JSON.parse(String(options.body || '{}'));
      calls.patches.push({ url: href, chapters: body.chapters });
      // Le serveur est la source de vérité : la structure écrite doit être
      // relue au prochain GET, sinon le poll suivant l'effacerait.
      const index = Number(href.split('/api/queue/')[1].split('/')[0]);
      if (entries[index]) entries[index].chapters = body.chapters;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, chapters: body.chapters }) });
    }
    if (method === 'PATCH') {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
    }
    if (method === 'HEAD') return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    if (/\/api\/chapters\//.test(href)) {
      calls.chapterFetch.push(href);
      // Un morceau simple n'a aucune structure : le serveur répond une liste vide.
      const tracks = /single000001/.test(href) ? [] : TRACKS;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, tracks }) });
    }
    if (/\/api\/library\/chapters/.test(href)) {
      calls.chapterFetch.push(href);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, source: 'file', tracks: TRACKS }) });
    }
    if (method === 'POST' && /\/chapters\/resolve$/.test(href)) {
      // Contrat du serveur : il décide de la structure et l'écrit sur l'entrée.
      // Une entrée déjà structurée répond `unchanged`, un morceau simple aussi.
      const index = Number(href.split('/api/queue/')[1].split('/')[0]);
      const entry = entries[index];
      calls.resolve.push({ url: href, index: index, id: entry ? entry.id : '' });
      if (!entry) {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false, code: 'no-such-index' }) });
      }
      if ((entry.chapters || []).length > 1) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, unchanged: true, source: 'entry', entry }) });
      }
      const tracks = /single/.test(entry.id) ? [] : TRACKS;
      if (tracks.length > 1) entry.chapters = tracks.map((track) => Object.assign({}, track));
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          ok: true, unchanged: tracks.length < 2, source: tracks.length > 1 ? 'yt-chapters' : 'none', entry,
        }),
      });
    }
    if (method === 'POST' && /\/api\/queue(\?|$)/.test(href)) {
      // Ajout : le serveur crée l'entrée SANS structure (elle arrive par la
      // sonde ou par le PATCH /chapters).
      const body = JSON.parse(String(options.body || '{}'));
      const added = (body.items || []).map((item) => {
        // `addedAt` neuf, comme `queue-store.pickFields` : c'est lui qui
        // distingue une entrée remise d'une entrée déjà vue.
        const entry = makeEntry(entries.length, { id: item.id, src: item.src || 'yt', chapters: [], addedAt: Date.now() });
        entries.push(entry);
        return entry;
      });
      return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ ok: true, added: added.length, items: added }) });
    }
    if (/\/api\/queue$/.test(href)) {
      // Corps sérialisé à la lecture : un vrai serveur répond avec l'état du
      // moment, pas celui de l'instant où la requête a été lancée.
      return Promise.resolve({
        ok: true, status: 200,
        json: () => {
          const snapshot = entries.map((entry) => Object.assign({}, entry, { chapters: (entry.chapters || []).slice() }));
          return Promise.resolve({ ok: true, count: snapshot.length, totals: { durationSec: 4909 }, items: snapshot });
        },
      });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
  };
  win.LocalAPI = { available: () => true, fetch: win.fetch };
  win.PlaylistMix = { init() {}, status() { return { running: false }; }, isRunning() { return false; } };
  win.I18n = { t: (key) => key, bindText(node, key) { node.textContent = key; }, bindAttribute(node, attr, key) { node.setAttribute(attr, key); } };

  const played = [];
  win.QueuePanel.init({
    onPlayItem(item) { played.push(item); return Promise.resolve(true); },
    onCountChange() {},
  });
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === entries.length,
    entries.length + ' lignes de playlist');

  // --- Demande de résolution : le serveur est le seul auteur -------------
  await waitFor(() => calls.resolve.length >= 1, 'une demande de résolution part pour la compilation');
  const asked = calls.resolve.map((call) => call.index);
  ok(new Set(asked).size === asked.length, 'aucune source demandée deux fois (' + JSON.stringify(asked) + ')');
  ok(calls.resolve[0] && /^\/api\/queue\/0\/chapters\/resolve$/.test(calls.resolve[0].url),
    'la demande porte l\'index de l\'entrée (' + (calls.resolve[0] && calls.resolve[0].url) + ')');
  ok(calls.patches.filter((call) => /\/chapters$/.test(call.url)).length === 0,
    'aucune écriture cliente de `chapters` : la structure vient du serveur');
  await waitFor(() => entries[0].chapters.length === 2, 'le serveur a structuré la compilation');

  await waitFor(() => win.document.querySelector('.queue-row[data-position="0"] .queue-expand'),
    'la compilation vidéo est déployable');
  const expand = win.document.querySelector('.queue-row[data-position="0"] .queue-expand');
  ok(expand && expand.getAttribute('aria-expanded') === 'true', 'compilation déployée d\'emblée');
  const children = win.document.querySelectorAll('.queue-chapter-row[data-position="0"]');
  ok(children.length === 2, 'deux lignes de piste visibles sans clic (' + children.length + ')');
  ok(win.document.querySelectorAll('.queue-row').length === entries.length,
    'les pistes ne deviennent jamais des lignes .queue-row');
  ok(win.QueuePanel.count() === entries.length, 'le compteur de playlist ne bouge pas');
  ok(expand.getAttribute('aria-expanded') === 'true', 'bouton marqué déployé');

  const titles = Array.from(children).map((row) => row.querySelector('.queue-chapter-title').textContent);
  ok(titles[0] === 'Love Shine Bright', 'titre de la première piste');
  ok(titles[1] === LONG_TITLE, 'titre long rendu en entier, sans troncature JS');
  const times = Array.from(children).map((row) => row.querySelector('.queue-chapter-time').textContent);
  ok(times[0] === '0:00 · 4:02', 'début et durée de la première piste (' + times[0] + ')');
  ok(times[1] === '4:02 · 5:06', 'début et durée de la seconde piste (' + times[1] + ')');
  ok(/^\d/.test(titles[0]) === false, 'aucune numérotation « 1. » dans le libellé');

  // --- Lecture d'une piste : mêmes bornes que le mix ---------------------
  children[1].querySelector('.queue-chapter-play').click();
  ok(played.length === 1, 'un clic sur ▶ joue la piste');
  ok(played[0] && played[0].cueAt === 242 && played[0].cueEndAt === 548,
    'bornes de la piste posées en cueAt/cueEndAt (' + (played[0] && played[0].cueAt) + '→' + (played[0] && played[0].cueEndAt) + ')');
  ok(played[0] && played[0].id === entries[0].id, 'la piste garde l\'entrée parente comme source');
  ok(played[0] && played[0].track === true,
    'la piste est marquée `track` : la lecture se fera seule, sans reprise du mix');

  // --- Décocher une piste ------------------------------------------------
  const include = children[0].querySelector('.queue-chapter-include');
  include.checked = false;
  include.dispatchEvent(new win.Event('change', { bubbles: true }));
  await waitFor(() => calls.patches.some((call) => /\/api\/queue\/0\/chapters$/.test(call.url)
    && call.chapters.some((track) => track.enabled === false)), 'décocher une piste écrit la structure');
  const patch = calls.patches.filter((call) => /\/api\/queue\/0\/chapters$/.test(call.url)).pop() || { chapters: [] };
  ok(patch.chapters.length === 2, 'la structure garde ses deux pistes');
  ok(patch.chapters[0].enabled === false, 'la piste décochée est marquée enabled:false');
  ok(win.document.querySelectorAll('.queue-chapter-row[data-position="0"]').length === 2,
    'une piste décochée reste affichée');

  // --- Replier -----------------------------------------------------------
  expand.click();
  ok(win.document.querySelectorAll('.queue-chapter-row[data-position="0"]').length === 0,
    'replier retire les lignes de piste');
  ok(win.document.querySelectorAll('.queue-row').length === entries.length, 'la playlist reste intacte après repli');

  // --- Rouvrir la playlist : les pistes sont de retour --------------------
  // Le repli ne survit pas à la fermeture de la fenêtre : sinon un `▾` cliqué
  // une fois faisait disparaître les morceaux pour de bon.
  win.QueuePanel.close();
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-chapter-row[data-position="0"]').length === 2,
    'rouvrir la playlist réaffiche les morceaux de la compilation');
  const reopened = win.document.querySelector('.queue-row[data-position="0"] .queue-expand');
  ok(reopened && reopened.getAttribute('aria-expanded') === 'true',
    'la compilation se rouvre dépliée (aria-expanded=' + (reopened && reopened.getAttribute('aria-expanded')) + ')');
  ok(win.document.querySelectorAll('.queue-row').length === entries.length,
    'les lignes de playlist restent seules comptées après réouverture');

  // --- Fiche morceau : la même liste ------------------------------------
  win.document.querySelector('.queue-row[data-position="0"] .queue-title').click();
  await waitFor(() => win.document.querySelectorAll('#queue-info-chapters-list li').length === 2,
    'la fiche liste les deux pistes');
  const section = win.document.getElementById('queue-info-chapters');
  ok(section && section.hidden === false, 'la section Pistes est visible');
  const sheetTimes = Array.from(win.document.querySelectorAll('#queue-info-chapters-list .queue-chapter-time'))
    .map((node) => node.textContent);
  ok(sheetTimes[1] === '4:02 · 5:06', 'même format début · durée dans la fiche (' + sheetTimes[1] + ')');
  ok(win.document.querySelectorAll('#queue-info-chapters-list .queue-chapter-play').length === 0,
    'aucun bouton de lecture dans la fiche : la lecture se fait dans la playlist');
  ok(win.document.querySelectorAll('#queue-info-chapters-list li .queue-chapter-title').length === 2,
    'la fiche ne montre que le titre et le timing');

  // --- Une entrée simple n'affiche aucune section Pistes ----------------
  win.QueuePanel.close();
  win.document.querySelector('.queue-row[data-position="1"] .queue-title').click();
  await tick();
  await tick();
  ok(win.document.getElementById('queue-info-chapters').hidden === true, 'aucune section Pistes sur un morceau simple');

  // --- MP3 local : la structure vient du fichier ---------------------------
  await waitFor(() => win.document.querySelector('.queue-row[data-position="2"] .queue-expand'),
    'un MP3 local porteur de chapitres est déployable');
  ok(calls.resolve.some((call) => call.index === 2),
    'le MP3 local a sa demande de résolution (index observés : '
    + JSON.stringify(calls.resolve.map((call) => call.index)) + ')');
  const localRow = win.document.querySelector('.queue-row[data-position="2"]');
  ok(!!localRow.querySelector('.queue-expand'), 'dépliant présent sur la ligne locale');
  const localChildren = win.document.querySelectorAll('.queue-chapter-row[data-position="2"]');
  ok(localChildren.length === 2, 'les pistes du fichier local sont déployées (' + localChildren.length + ')');
  ok(localChildren[1].querySelector('.queue-chapter-title').textContent === LONG_TITLE,
    'titre de la piste lu dans les frames CHAP');
  localChildren[1].querySelector('.queue-chapter-play').click();
  const lastPlay = played[played.length - 1];
  ok(lastPlay && lastPlay.src === 'local' && lastPlay.cueAt === 242 && lastPlay.cueEndAt === 548,
    '▶ d\'une piste locale pose les mêmes bornes (' + (lastPlay && lastPlay.src) + ' ' + (lastPlay && lastPlay.cueAt) + '→' + (lastPlay && lastPlay.cueEndAt) + ')');

  // --- Vider la playlist puis remettre la compilation ---------------------
  // Le cas signalé : après avoir vidé la playlist, remettre la même
  // compilation laissait une entrée sans pistes — la structure était en cache
  // de session, ce qui bloquait la sonde sans jamais l'écrire sur l'entrée.
  entries.length = 0;
  // Fenêtre rouverte : c'est là que l'utilisateur regarde sa playlist.
  win.QueuePanel.open();
  await win.QueuePanel.refresh();
  await tick();
  ok(win.document.querySelectorAll('.queue-row').length === 0, 'playlist vidée : plus aucune ligne');
  await win.QueuePanel.add({ id: 'compil00000', src: 'yt' });
  await waitFor(() => win.document.querySelectorAll('.queue-chapter-row').length === 2,
    'compilation remise dans une playlist vidée : ses morceaux apparaissent');
  ok(win.document.querySelector('.queue-row[data-position="0"] .queue-expand'),
    'la compilation remise est déployable');
  ok(calls.resolve.filter((call) => call.index === 0).length >= 2,
    'la nouvelle entrée redemande sa structure au serveur ('
    + calls.resolve.filter((call) => call.index === 0).length + ' demandes)');

  // --- Piste en cours de lecture : la ligne fille est mise en avant ------
  // Le cas signalé : seule la compilation parente était teintée.
  win.state = win.state || {};
  win.state.players = {
    A: { getCurrentTime: function () { return 300; }, getPlayerState: function () { return 1; } },
    B: { getCurrentTime: function () { return 0; }, getPlayerState: function () { return 0; } },
  };
  win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'compil00000' }) });
  const marked = win.document.querySelectorAll('.queue-chapter-row.is-playing');
  ok(marked.length === 1, 'une seule piste marquée en cours (' + marked.length + ')');
  ok(marked[0] && marked[0].dataset.chapter === '1',
    'la piste marquée est celle qui contient la position (300 s → 2e)');
  ok(marked[0] && marked[0].querySelector('.queue-chapter-title').textContent === LONG_TITLE,
    'titre de la piste en cours mis en avant');
  ok(marked[0] && marked[0].getAttribute('aria-current') === 'true', 'piste en cours annoncée aux lecteurs d\'écran');
  ok(win.document.querySelectorAll('.queue-chapter-row:not(.is-playing)').length === 1,
    'les autres pistes ne sont pas marquées');
  // Position hors des plages : plus rien de marqué.
  win.state.players.A.getCurrentTime = function () { return 2000; };
  win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'compil00000' }) });
  ok(win.document.querySelectorAll('.queue-chapter-row.is-playing').length === 0,
    'une position hors compilation ne marque aucune piste');

  // --- Enchaînement : déplacé dans tests/test_deck_runtime.js --------------
  // La suite d'une piste n'est plus un état de l'application (`trackChain`) mais
  // une propriété de la voie (`DeckRuntime.next`) consommée par
  // `DeckPlayback.next`. Ce que la popup doit garantir ici est le pointeur :
  // il saute les pistes décochées et vaut `null` après la dernière.
  const step = win.QueuePanel.chapterStep({ position: 0, chapterIndex: 0 });
  ok(step && step.entry && step.entry.track === true, 'chapterStep() rend une plage jouable');
  ok(step.next && step.next.chapterIndex === 1, 'chapterStep() pointe la piste suivante');
  ok(step.entry.trackNext && step.entry.trackNext.chapterIndex === 1,
    'la piste emporte sa suite : la lecture n’a aucun état à tenir');
  const last = win.QueuePanel.chapterStep({ position: 0, chapterIndex: TRACKS.length - 1 });
  ok(last && last.next === null, 'dernière piste : aucune suite (arrêt normal)');
  ok(win.QueuePanel.chapterStep({ position: 0, chapterIndex: 9 }) === null,
    'pointeur hors structure : rien à jouer');
  // Le pointeur a été calculé AVANT que la piste ne soit décochée : on enjambe
  // vers la suivante cochée, on ne s'arrête pas.
  const liveItem = win.QueuePanel.items()[0];
  liveItem.chapters[0].enabled = false;
  const skipped = win.QueuePanel.chapterStep({ position: 0, chapterIndex: 0 });
  ok(skipped && skipped.entry.cueAt === 242 && skipped.entry.trackIndex === 1,
    'piste décochée entre-temps : la suivante cochée est jouée, sans arrêt');
  ok(skipped && skipped.next === null, 'et sa suite pointe la fin de la compilation');
  liveItem.chapters[0].enabled = true;
  ok(typeof win.QueuePanel.advanceTrackChain === 'undefined',
    'plus d’advanceTrackChain : la coordination est dans la lecture');

  console.log(failures ? '\n' + failures + ' échec(s).' : '\nCompilations : popup et fiche conformes.');
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error('FAIL : ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
