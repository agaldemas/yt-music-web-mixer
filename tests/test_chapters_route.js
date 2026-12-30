// English summary: Verify the chapters route contract (tracks, empty list, errors, cache-free).
// tests/test_chapters_route.js — Route GET /api/chapters/:id.
//
// L'analyse réelle passe par yt-dlp : la route est testée avec la couture
// `ctx.analyzeChapters`, qui remplace l'analyseur sans toucher au réseau.
'use strict';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const registerYoutubeRoutes = require(path.resolve(__dirname, '..', 'server', 'routes', 'youtube'));
const registerLibraryRoutes = require(path.resolve(__dirname, '..', 'server', 'routes', 'library'));
const { limits } = require(path.resolve(__dirname, '..', 'server', 'config'));
const Id3Write = require(path.resolve(__dirname, '..', 'js', 'id3-write'));

// Identifiant volontairement absent du cache disque : la route doit alors
// passer par l'analyseur (yt-dlp / description). Un id réellement en cache
// renverrait la structure de son MP3 (source 'file'), ce qui est testé plus bas
// via /api/library/chapters.
const UNCACHED = 'zzzNotCached1';

const TRACKS = [
  { index: 1, start: 0, end: 242, dur: 242, title: 'Love Shine Bright', label: 'Love Shine Bright', artist: '' },
  { index: 2, start: 242, end: 548, dur: 306, title: 'Mind Who You Beg For Help', label: 'Mind Who You Beg For Help', artist: '' },
];

async function withServer(analyze, run) {
  const app = express();
  registerYoutubeRoutes(app, { analyzeChapters: analyze });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run('http://127.0.0.1:' + server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

(async function () {
  // --- Structure trouvée -------------------------------------------------
  await withServer(
    (id) => Promise.resolve({
      id, durationSec: 4699, source: 'yt-chapters', tracks: TRACKS, warnings: [],
    }),
    async (base) => {
      const response = await fetch(base + '/api/chapters/' + UNCACHED);
      const body = await response.json();
      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.src, 'yt');
      assert.strictEqual(body.source, 'yt-chapters');
      assert.strictEqual(body.durationSec, 4699);
      assert.strictEqual(body.tracks.length, 2);
      assert.strictEqual(body.tracks[1].start, 242);
      assert.strictEqual(body.tracks[1].dur, 306);
      assert.strictEqual(body.tracks[1].title, 'Mind Who You Beg For Help');
    },
  );

  // --- Aucune structure : 200 et liste vide, jamais une erreur -----------
  await withServer(
    (id) => Promise.resolve({ id, durationSec: 200, source: 'none', tracks: [], warnings: ['too-few'] }),
    async (base) => {
      const response = await fetch(base + '/api/chapters/abcdefghijk');
      const body = await response.json();
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(body.tracks, []);
      assert.strictEqual(body.source, 'none');
      assert.deepStrictEqual(body.warnings, ['too-few']);
    },
  );

  // --- SoundCloud : pas de chapitres, pas d'appel à l'analyseur ---------
  let analyzed = 0;
  await withServer(
    (id) => { analyzed += 1; return Promise.resolve({ id, durationSec: 0, source: 'none', tracks: [], warnings: [] }); },
    async (base) => {
      const response = await fetch(base + '/api/chapters/' + UNCACHED + '?src=sc');
      const body = await response.json();
      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.src, 'sc');
      assert.deepStrictEqual(body.tracks, []);
      assert.deepStrictEqual(body.warnings, ['unsupported-source']);
      assert.strictEqual(analyzed, 0, 'src=sc ne doit pas lancer yt-dlp');
    },
  );

  // --- Identifiant invalide ---------------------------------------------
  await withServer(
    () => Promise.resolve({ tracks: [] }),
    async (base) => {
      const response = await fetch(base + '/api/chapters/x');
      assert.strictEqual(response.status, 400);
      const body = await response.json();
      assert.match(body.error, /videoId invalide/);
    },
  );

  // --- Échec de l'analyse : 502 / 451 -----------------------------------
  await withServer(
    () => {
      const error = new Error('yt-dlp chapitres a échoué.');
      error.code = 'extract';
      return Promise.reject(error);
    },
    async (base) => {
      const response = await fetch(base + '/api/chapters/' + UNCACHED);
      assert.strictEqual(response.status, 502);
      const body = await response.json();
      assert.strictEqual(body.code, 'extract');
    },
  );

  await withServer(
    () => {
      const error = new Error('YouTube exige une vérification anti-bot.');
      error.code = 'antibot';
      return Promise.reject(error);
    },
    async (base) => {
      const response = await fetch(base + '/api/chapters/' + UNCACHED);
      assert.strictEqual(response.status, 451);
      const body = await response.json();
      assert.strictEqual(body.isAntiBot, true);
    },
  );

  // --- MP3 local : /api/library/chapters lit les frames CHAP --------------
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-chapters-library-'));
  const sub = path.join(tmpRoot, 'Culture');
  fs.mkdirSync(sub);
  const fakeMp3 = path.join(sub, 'compil.mp3');
  const head = fs.readFileSync(path.join(__dirname, 'samples', '08-piste-8.mp3')).subarray(0, 200000);
  fs.writeFileSync(fakeMp3, Id3Write.chapters(head, TRACKS));
  const app = express();
  registerLibraryRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const previousRoot = limits.musicRoot;
  limits.musicRoot = tmpRoot;
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const response = await fetch(base + '/api/library/chapters?path=' + encodeURIComponent('Culture/compil.mp3'));
    const body = await response.json();
    assert.strictEqual(response.status, 200);
    assert.strictEqual(body.source, 'file');
    assert.strictEqual(body.tracks.length, 2, 'deux pistes lues dans le fichier');
    assert.strictEqual(body.tracks[0].title, 'Love Shine Bright', 'titre lu dans CHAP, sans numérotation');
    assert.strictEqual(body.tracks[1].start, 242);
    assert.strictEqual(body.durationSec, 548, 'durée annoncée = fin de la dernière piste');

    // Un MP3 sans chapitres : 200 et liste vide, jamais une erreur.
    const bare = path.join(sub, 'sans-chapitres.mp3');
    fs.writeFileSync(bare, head);
    const empty = await fetch(base + '/api/library/chapters?path=' + encodeURIComponent('Culture/sans-chapitres.mp3'))
      .then((r) => r.json());
    assert.strictEqual(empty.source, 'none');
    assert.deepStrictEqual(empty.tracks, []);

    // Chemin hors racine : refusé par la bibliothèque.
    const outside = await fetch(base + '/api/library/chapters?path=' + encodeURIComponent('../evasion.mp3'));
    assert.strictEqual(outside.status, 404);

    // MP3 sans CHAP mais avec l'id YouTube dans ses tags (commentaire YTWM) :
    // la structure de la vidéo est demandée, servie, puis écrite dans le
    // fichier — le second appel ne redemande rien.
    const tagged = path.join(sub, 'purl.mp3');
    fs.writeFileSync(tagged, Id3Write.comment(head, 'YTWM:{"version":2,"id":"V2MMb6KCHCk"}'));
    let analyzed = 0;
    const app2 = express();
    registerLibraryRoutes(app2, {
      analyzeChapters: (id) => {
        analyzed += 1;
        assert.strictEqual(id, 'V2MMb6KCHCk', 'id lu dans les tags du fichier');
        return Promise.resolve({ id, source: 'yt-chapters', tracks: TRACKS, warnings: [] });
      },
    });
    const server2 = app2.listen(0, '127.0.0.1');
    await new Promise((resolve) => server2.once('listening', resolve));
    try {
      const base2 = 'http://127.0.0.1:' + server2.address().port;
      const first = await fetch(base2 + '/api/library/chapters?path=' + encodeURIComponent('Culture/purl.mp3'))
        .then((r) => r.json());
      assert.strictEqual(analyzed, 1, 'structure demandée à la vidéo d\'origine');
      assert.strictEqual(first.source, 'yt-chapters');
      assert.strictEqual(first.tracks.length, 2);
      const second = await fetch(base2 + '/api/library/chapters?path=' + encodeURIComponent('Culture/purl.mp3'))
        .then((r) => r.json());
      assert.strictEqual(analyzed, 1, 'structure écrite dans le MP3 : aucun second appel');
      assert.strictEqual(second.source, 'file');
      assert.deepStrictEqual(second.tracks.map((t) => t.title), ['Love Shine Bright', 'Mind Who You Beg For Help']);
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    limits.musicRoot = previousRoot || '';
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // --- POST /api/queue/:index/chapters/resolve ----------------------------
  // Le serveur est le SEUL auteur de la structure : il lit le fichier, écrit
  // dans l'entrée, et une seconde demande ne fait rien. Le jeton est celui de
  // toutes les routes `/api` (voir test_scratch_slice.js), pas rejoué ici.
  const resolveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-chapters-resolve-'));
  const resolveQueueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-chapters-queue-'));
  fs.mkdirSync(path.join(resolveRoot, 'Culture'));
  const sampleHead = fs.readFileSync(path.join(__dirname, 'samples', '08-piste-8.mp3'));

  fs.writeFileSync(path.join(resolveRoot, 'Culture', 'compil.mp3'), Id3Write.chapters(sampleHead, TRACKS));
  fs.writeFileSync(path.join(resolveRoot, 'Culture', 'nu.mp3'), sampleHead);
  fs.writeFileSync(path.join(resolveRoot, 'Culture', 'purl.mp3'),
    Id3Write.comment(sampleHead, 'YTWM:{"version":2,"id":"V2MMb6KCHCk"}'));

  const { createQueueStore } = require(path.resolve(__dirname, '..', 'server', 'queue-store'));
  const registerQueueRoutes = require(path.resolve(__dirname, '..', 'server', 'routes', 'queue'));
  const queueStore = createQueueStore({ file: path.join(resolveQueueDir, 'queue.json') });
  queueStore.add([
    { src: 'local', path: 'Culture/compil.mp3', title: 'Compilation de test' },
    { src: 'local', path: 'Culture/absent.mp3', title: 'Fichier absent' },
    { src: 'local', path: 'Culture/nu.mp3', title: 'Sans chapitres' },
    { src: 'local', path: 'Culture/purl.mp3', title: 'MP3 tagué' },
  ]);

  let resolvedAnalysis = 0;
  const resolveApp = express();
  registerQueueRoutes(resolveApp, {
    queueStore,
    analyzeChapters: (id) => {
      resolvedAnalysis += 1;
      assert.strictEqual(id, 'V2MMb6KCHCk', 'identifiant lu dans les tags du fichier');
      return Promise.resolve({ id, source: 'yt-chapters', tracks: TRACKS, warnings: [] });
    },
  });
  const resolveServer = resolveApp.listen(0, '127.0.0.1');
  await new Promise((resolve) => resolveServer.once('listening', resolve));
  const resolveBase = 'http://127.0.0.1:' + resolveServer.address().port;
  const previousResolveRoot = limits.musicRoot;
  limits.musicRoot = resolveRoot;
  const resolveAt = (index) => fetch(resolveBase + '/api/queue/' + index + '/chapters/resolve', { method: 'POST' });
  try {
    // 1. Fichier porteur de CHAP : structure écrite sur l'entrée, sans analyse.
    const first = await resolveAt(0);
    const firstBody = await first.json();
    assert.strictEqual(first.status, 200);
    assert.strictEqual(firstBody.ok, true);
    assert.strictEqual(firstBody.unchanged, false);
    assert.strictEqual(firstBody.source, 'file');
    assert.strictEqual(firstBody.entry.chapters.length, 2, 'deux pistes sur l\'entrée');
    assert.strictEqual(firstBody.entry.chapters[0].title, 'Love Shine Bright');
    assert.strictEqual(resolvedAnalysis, 0, 'le fichier suffit : aucune analyse réseau');
    assert.strictEqual(queueStore.list()[0].chapters.length, 2, 'structure persistée dans la playlist');
    assert.strictEqual(queueStore.list().length, 4, 'les pistes ne créent aucune entrée');

    // 2. Idempotence : la seconde demande ne relit rien et ne réécrit rien.
    const second = await resolveAt(0).then((r) => r.json());
    assert.strictEqual(second.unchanged, true);
    assert.strictEqual(second.source, 'entry');
    assert.strictEqual(second.entry.chapters.length, 2);

    // 3. Entrée absente : 404 explicite, pas un 200 trompeur.
    const missing = await resolveAt(9);
    assert.strictEqual(missing.status, 404);
    assert.strictEqual((await missing.json()).code, 'no-such-index');

    // 4. Index invalide : 400.
    const invalid = await resolveAt('x');
    assert.strictEqual(invalid.status, 400);

    // 5. Fichier introuvable : 404, la page saura le dire.
    const gone = await resolveAt(1);
    assert.strictEqual(gone.status, 404);
    assert.strictEqual((await gone.json()).code, 'library-no-file');

    // 6. Rien à structurer : 200 + unchanged, pour que la page n'insiste pas.
    const bare = await resolveAt(2).then((r) => r.json());
    assert.strictEqual(bare.ok, true);
    assert.strictEqual(bare.unchanged, true);
    assert.strictEqual(bare.source, 'none');
    assert.deepStrictEqual(bare.entry.chapters, []);

    // 7. MP3 sans CHAP mais tagué : la vidéo d'origine donne la structure, qui
    //    est écrite dans le fichier ET dans l'entrée.
    const tagged = await resolveAt(3).then((r) => r.json());
    assert.strictEqual(tagged.unchanged, false);
    assert.strictEqual(tagged.source, 'yt-chapters');
    assert.strictEqual(resolvedAnalysis, 1, 'une seule analyse');
    assert.strictEqual(tagged.entry.chapters.length, 2);
    const reread = await fetch(resolveBase + '/api/queue').then((r) => r.json());
    assert.strictEqual(reread.items[3].chapters.length, 2, 'la playlist relue porte la structure');
  } finally {
    limits.musicRoot = previousResolveRoot || '';
    await new Promise((resolve) => resolveServer.close(resolve));
    fs.rmSync(resolveRoot, { recursive: true, force: true });
    fs.rmSync(resolveQueueDir, { recursive: true, force: true });
  }

  // 8. Panne de l'analyseur : le code HTTP est transmis, jamais un 200 vide.
  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-chapters-fail-'));
  fs.mkdirSync(path.join(failDir, 'Culture'));
  fs.writeFileSync(path.join(failDir, 'Culture', 'purl.mp3'),
    Id3Write.comment(sampleHead, 'YTWM:{"version":2,"id":"V2MMb6KCHCk"}'));
  const failStore = createQueueStore({ file: path.join(failDir, 'queue.json') });
  failStore.add([{ src: 'local', path: 'Culture/purl.mp3', title: 'MP3 tagué' }]);
  const failApp = express();
  registerQueueRoutes(failApp, {
    queueStore: failStore,
    analyzeChapters: () => {
      const error = new Error('yt-dlp chapitres a échoué.');
      error.code = 'extract';
      return Promise.reject(error);
    },
  });
  const failServer = failApp.listen(0, '127.0.0.1');
  await new Promise((resolve) => failServer.once('listening', resolve));
  const previousFailRoot = limits.musicRoot;
  limits.musicRoot = failDir;
  try {
    const failure = await fetch('http://127.0.0.1:' + failServer.address().port + '/api/queue/0/chapters/resolve', { method: 'POST' });
    assert.strictEqual(failure.status, 502);
    assert.strictEqual((await failure.json()).code, 'extract');
    assert.deepStrictEqual(failStore.list()[0].chapters, [], 'un échec n\'écrit rien');
  } finally {
    limits.musicRoot = previousFailRoot || '';
    await new Promise((resolve) => failServer.close(resolve));
    fs.rmSync(failDir, { recursive: true, force: true });
  }

  console.log('Chapitres : route conforme.');
})().catch((error) => {
  console.error('FAIL : ' + error.message);
  process.exit(1);
});