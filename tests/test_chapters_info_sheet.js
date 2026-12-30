// English summary: Verify the info sheet shows tracks instead of the redundant description and drops duplicated metadata rows.
// tests/test_chapters_info_sheet.js — Fiche morceau : liste de pistes à la
// place de la description, et aucune rubrique qui répète le même texte.
//
// Deux scénarios réels :
//   1. une vidéo dont la description EST la tracklist (`[00:00-05:10] Artiste -
//      Titre`) : la fiche montre les pistes une par ligne et masque la
//      description ; les rubriques « synopsis » / « Full description » qui
//      répètent le même texte disparaissent, « purl » reste ;
//   2. un MP3 local sans frames CHAP mais dont les tags portent l'URL YouTube
//      d'origine : la structure est demandée à cette vidéo et affichée.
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
  <header class="app-header"><div class="header-actions">
    <button id="queue-open-btn" type="button">♫ Playlist<span id="queue-open-count" hidden></span></button>
  </div></header>
  <div class="deck-msg-bar" data-deck="A" hidden><button class="deck-queue-btn" data-deck="A" hidden>♫ File <span class="deck-queue-badge">0</span></button></div>
  <div class="deck-msg-bar" data-deck="B" hidden><button class="deck-queue-btn" data-deck="B" hidden>♫ File <span class="deck-queue-badge">0</span></button></div>
  <div id="queue-modal" class="modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue"></div>
    <div class="modal-content">
      <header class="modal-header"><h2>♫ Playlist</h2>
        <button id="queue-mix-toggle" type="button" aria-pressed="false"><span class="queue-mix-icon">▶</span> <span class="queue-mix-label">Mix</span></button>
        <button id="queue-shuffle" type="button">🔀</button>
        <button id="queue-folder-link" type="button" hidden>📂</button>
        <span id="queue-totals"></span>
        <button id="queue-next" type="button">&gt;&gt;</button>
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
  <div id="queue-info-modal" class="modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue-info"></div>
    <div class="modal-content">
      <header class="modal-header"><h2 id="queue-info-title">Métadonnées</h2>
        <button id="queue-info-close" class="modal-close" data-close-modal="queue-info">✕</button>
      </header>
      <p id="queue-info-subtitle"></p>
      <div class="queue-info-top"><dl id="queue-info-list"></dl><div><img id="queue-info-artwork" alt="" hidden /></div></div>
      <div class="queue-info-bottom">
        <dl id="queue-info-more" hidden></dl>
        <section id="queue-info-description" hidden><h3>Description</h3><div id="queue-info-description-body"></div></section>
        <section id="queue-info-chapters" hidden>
          <h3>Pistes de la compilation</h3>
          <ol id="queue-info-chapters-list"></ol>
        </section>
      </div>
      <div class="queue-info-actions"><button id="queue-info-identify" type="button">Identifier</button></div>
      <section id="identify-song-panel" hidden><ol id="identify-song-process"></ol></section>
    </div>
  </div>`;

const TRACKLIST_DESC = `***Free DOWNLOAD*** https://soundcloud.com/si-vandal-kaotik/vandal-ragga-hardtek-2011
***TRACKLIST***
[00:00-05:10] Vandal - Fatty Fatty
[05:10-08:40] Vandal - Mr Politician
[08:40-11:15] The DSC - Haffi Get Gal`;

const TRACKS = [
  { index: 1, start: 0, end: 310, dur: 310, title: 'Fatty Fatty', artist: 'Vandal', enabled: true },
  { index: 2, start: 310, end: 520, dur: 210, title: 'Mr Politician', artist: 'Vandal', enabled: true },
  { index: 3, start: 520, end: 675, dur: 155, title: 'Haffi Get Gal', artist: 'The DSC', enabled: true },
];

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate, label) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return true;
    await tick();
  }
  ok(false, label + ' (délai dépassé)');
  return false;
}

function makeDom() {
  const dom = new JSDOM('<!doctype html><html><body>' + HTML + '</body></html>', {
    url: 'http://127.0.0.1:5400/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  // Le vrai module fournit `renderRows` (rendu des lignes) ; seuls `inspect` et
  // `format` sont simulés pour fixer les tags du fichier.
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'audio-info.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'deck-runtime.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'js', 'queue-panel.js'), 'utf8'));
  return win;
}

(async function () {
  const win = makeDom();
  const entries = [
    {
      index: 0, id: 'V2MMb6KCHCk', src: 'yt', addedAt: 1, title: 'Vandal (Kaotik) - Ragga Hardtek Mix 2011',
      uploader: 'Kaotik', duration: 2977, cueAt: 0, cueEndAt: 0, thumbnailUrl: '', resolved: true,
      cached: true, ready: true, status: 'cached', progress: null, file: '', included: true,
      chapters: TRACKS,
    },
    {
      index: 1, id: 'Culture/compil.mp3', src: 'local', path: 'Culture/compil.mp3', addedAt: 1,
      title: 'Ragga Hardtek Mix 2011', uploader: '', duration: 2977, cueAt: 0, cueEndAt: 0,
      thumbnailUrl: '', resolved: true, cached: false, ready: true, status: 'local', progress: null,
      file: 'compil.mp3', included: true,      chapters: [],
    },
    {
      // Vidéo trop courte pour la sonde de fond, sans structure au 1er appel.
      index: 2, id: 'ZzzEmpty0001', src: 'yt', addedAt: 1, title: 'Morceau court',
      uploader: '', duration: 120, cueAt: 0, cueEndAt: 0, thumbnailUrl: '', resolved: true,
      cached: true, ready: true, status: 'cached', progress: null, file: '', included: true,
      chapters: [],
    },
  ];
  const calls = { patches: [], resolve: [], libraryChapters: 0, emptyHits: 0 };

  win.fetch = function (url, options) {
    const method = (options && options.method) || 'GET';
    const href = String(url);
    // Résolution serveur : c'est lui qui écrit la structure sur l'entrée.
    if (method === 'POST' && /\/chapters\/resolve$/.test(href)) {
      const index = Number(href.split('/api/queue/')[1].split('/')[0]);
      const entry = entries[index];
      calls.resolve.push(index);
      if (!entry) return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false, code: 'no-such-index' }) });
      // Le MP3 local porte l'URL d'origine : le serveur va la chercher.
      entry.chapters = TRACKS.map((track) => Object.assign({}, track));
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ ok: true, unchanged: false, source: 'yt-chapters', entry }),
      });
    }
    if (method === 'PATCH' && /\/chapters$/.test(href)) {
      const body = JSON.parse(String(options.body || '{}'));
      calls.patches.push({ url: href, chapters: body.chapters });
      const index = Number(href.split('/api/queue/')[1].split('/')[0]);
      if (entries[index]) entries[index].chapters = body.chapters;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
    }
    if (method === 'PATCH') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
    if (method === 'HEAD') return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    if (/\/api\/meta\/V2MMb6KCHCk$/.test(href)) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({
        id: 'V2MMb6KCHCk', title: 'Vandal (Kaotik) - Ragga Hardtek Mix 2011', duration: 2977,
        description: TRACKLIST_DESC, uploader: 'Kaotik',
      }) });
    }
    if (/\/api\/audio-info\//.test(href)) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({
        cached: true, fileName: 'V2MMb6KCHCk.mp3',
        info: { duration: 2977, container: 'MP3', bitrate: 235, tags: { version: 'ID3v2.3', size: 1200 } },
      }) });
    }
    if (/\/api\/chapters\/ZzzEmpty0001/.test(href)) {
      calls.emptyHits += 1;
      // Première réponse vide (structure en cours d'analyse), puis complète.
      const body = calls.emptyHits === 1 ? { ok: true, source: 'none', tracks: [] }
        : { ok: true, source: 'yt-chapters', tracks: TRACKS };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }
    if (/\/api\/chapters\//.test(href)) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, source: 'yt-chapters', tracks: TRACKS }) });
    }
    if (/\/api\/library\/chapters/.test(href)) {
      calls.libraryChapters += 1;
      // MP3 local sans frames CHAP : rien dans le fichier.
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, source: 'none', tracks: [] }) });
    }
    if (/\/api\/queue$/.test(href)) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({
        ok: true, count: entries.length, totals: { durationSec: 5954 },
        items: entries.map((entry) => Object.assign({}, entry, { chapters: (entry.chapters || []).slice() })),
      }) });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
  };
  win.LocalAPI = { available: () => true, fetch: win.fetch };
  win.PlaylistMix = { init() {}, status() { return { running: false }; }, isRunning() { return false; } };
  win.I18n = {
    t: (key, params) => (params && params.track ? key + ':' + params.track : key),
    bindText(node, key) { node.textContent = key; },
    bindAttribute(node, attr, key) { node.setAttribute(attr, key); },
  };
  // Le fichier local porte l'URL YouTube d'origine dans un tag libre « purl ».
  win.AudioInfo = Object.assign({}, win.AudioInfo, {
    inspect: () => Promise.resolve({
      container: 'MP3', duration: 2977,
      tags: {
        version: 'ID3v2.3', size: 1200,
        userText: [
          { description: 'synopsis', text: TRACKLIST_DESC },
          { description: 'purl', text: 'https://www.youtube.com/watch?v=V2MMb6KCHCk' },
          { description: 'Full description', text: TRACKLIST_DESC },
        ],
      },
    }),
    format: () => ({
      brief: 'MP3',
      rows: [
        ['Description', TRACKLIST_DESC],
        ['synopsis', TRACKLIST_DESC],
        ['purl', 'https://www.youtube.com/watch?v=V2MMb6KCHCk'],
        ['Full description', TRACKLIST_DESC],
      ],
    }),
  });

  win.QueuePanel.init({});
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === 3, 'trois lignes de playlist');

  // --- Scénario 1 : vidéo, description = tracklist ------------------------
  win.document.querySelector('.queue-row[data-position="0"] .queue-title').click();
  await waitFor(() => win.document.querySelectorAll('#queue-info-chapters-list li').length === 3,
    'la fiche liste les trois pistes');

  // La fiche se remplit en deux temps (métadonnées puis fiche technique).
  await waitFor(() => Array.from(win.document.querySelectorAll('#queue-info-list dd, #queue-info-more dd'))
    .some((node) => node.textContent.indexOf('youtube.com/watch?v=V2MMb6KCHCk') !== -1), 'la fiche technique est peinte');

  const descriptionBlock = win.document.getElementById('queue-info-description');
  ok(descriptionBlock.hidden === true, 'description masquée : la liste la remplace');

  const firstRow = win.document.querySelector('#queue-info-chapters-list li');
  ok(firstRow.querySelector('.queue-chapter-title').textContent === 'Fatty Fatty', 'titre de piste sans artiste');
  ok(firstRow.querySelector('.queue-chapter-time').textContent === '0:00 · 5:10', 'timing début · durée de la piste');

  const shown = Array.from(win.document.querySelectorAll('#queue-info-list dd, #queue-info-more dd'))
    .map((node) => node.textContent);
  const repeats = shown.filter((text) => text.indexOf('***TRACKLIST***') !== -1);
  ok(repeats.length === 0, 'aucune rubrique ne répète la tracklist (' + repeats.length + ')');
  ok(shown.some((text) => text.indexOf('youtube.com/watch?v=V2MMb6KCHCk') !== -1), 'la ligne purl est conservée');

  // --- Scénario 2 : MP3 local sans CHAP mais avec l'URL YouTube ----------
  win.QueuePanel.close();
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === 3, 'liste réaffichée');
  win.document.querySelector('.queue-row[data-position="1"] .queue-title').click();
  await waitFor(() => win.document.querySelectorAll('#queue-info-chapters-list li').length === 3,
    'la structure de la vidéo d\'origine remonte pour le fichier local');
  ok(entries[1].chapters.length === 3 && calls.resolve.indexOf(1) !== -1,
    'structure demandée au serveur et attachée à l\'entrée locale');
  ok(calls.patches.filter((call) => /\/chapters$/.test(call.url)).length === 0,
    'aucune écriture cliente de `chapters` pour la fiche');

  ok(win.document.getElementById('queue-info-description').hidden === true,
    'description masquée aussi pour le fichier local');

  // --- Scénario 3 : réponse vide non mémorisée -------------------------
  win.document.getElementById('queue-info-close').click();
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === 3, 'trois lignes');
  win.document.querySelector('.queue-row[data-position="2"] .queue-title').click();
  await waitFor(() => calls.emptyHits === 1, 'premier appel vide');
  await tick();
  ok(win.document.getElementById('queue-info-chapters').hidden === true, 'rien à afficher après une réponse vide');
  win.document.getElementById('queue-info-close').click();
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === 3, 'liste réaffichée');
  win.document.querySelector('.queue-row[data-position="2"] .queue-title').click();
  await waitFor(() => calls.emptyHits === 2, 'la fiche redemande la structure');
  await waitFor(() => win.document.querySelectorAll('#queue-info-chapters-list li').length === 3,
    'un résultat vide ne condamne pas la session');

  console.log(failures ? '\n' + failures + ' échec(s).' : '\nFiche : liste à la place de la description, zéro doublon.');
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error('FAIL : ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
