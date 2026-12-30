/* English summary: Expose playlist listing, addition, removal, and clearing endpoints. */
/* server/routes/queue.js — Playlist : lister, ajouter, retirer, vider
 *
 * La file n'a AUCUNE limite d'usage (voir queue-store.js). Ces routes ne
 * téléchargent rien : elles décrivent l'intention de lecture et laissent le
 * client décider quand extraire (`POST /api/prepare/:id`).
 *
 * Convention d'indexation — trois espaces, jamais confondus :
 *   `entryIndex`  rang d'une entrée dans le fichier de playlist (SEUL espace
 *                 valable pour `PATCH`/`DELETE` ; c'est le `:index` des routes,
 *                 nom hérité conservé pour la compatibilité des URL) ;
 *   `orderIndex`  rang dans le périmètre joué par le mix (entrées cochées) ;
 *   `rowIndex`    rang affiché dans la popup (liste filtrée).
 * Une route ne reçoit QUE `entryIndex` : un client qui envoie un rang filtré
 * modifie la mauvaise entrée, et c'était le défaut à supprimer.
 *
 * GET /api/queue répond avec tout ce qu'une page de gestion a besoin
 * d'afficher — position, identité, métadonnées, état du cache — sans jamais
 * déclencher d'appel réseau bloquant : les métadonnées viennent du cache
 * disque, et les morceaux qui n'y sont pas encore sont chauffés en tâche de
 * fond (préchargement existant, cadencé) puis apparaissent résolus à la
 * requête suivante.
 */

'use strict';

const express = require('express');
const path = require('path');
const { ROOT, RE_VIDEOID, limits } = require('../config');
const { RE_SOUND_CLOUD_ID } = require('../soundcloud');
const { hasCached, cachePathFor } = require('../extract');
const { detectRoot, resolveFile } = require('../library');
const {
  readFileChapters, readFileYouTubeId, embedFileChapters, analyzeChapters,
} = require('../youtube-chapters');
const { readMetaCache } = require('../youtube-meta');
const { schedulePrefetch } = require('../prefetch');
const progress = require('../progress');
const { createQueueStore, MAX_ENTRIES } = require('../queue-store');

function normalizeItem(raw) {
  if (typeof raw === 'string') {
    if (RE_VIDEOID.test(raw)) return { id: raw, src: 'yt' };
    if (RE_SOUND_CLOUD_ID.test(raw)) return { id: raw, src: 'sc' };
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const src = raw.src === undefined ? 'yt' : raw.src;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  // Métadonnées optionnelles : le client les connaît déjà après une recherche
  // (surtout pour SoundCloud, sans cache disque côté serveur).
  const extra = {
    title: typeof raw.title === 'string' ? raw.title.slice(0, 300) : '',
    uploader: typeof raw.uploader === 'string' ? raw.uploader.slice(0, 200) : '',
    duration: Number(raw.duration) || 0,
    thumbnailUrl: typeof raw.thumbnailUrl === 'string' ? raw.thumbnailUrl.slice(0, 500) : '',
    // Provenance : chemin relatif (fichier local), lien web, taille.
    url: typeof raw.url === 'string' ? raw.url.slice(0, 500) : '',
    cueAt: Number.isFinite(Number(raw.cueAt)) && Number(raw.cueAt) >= 0 ? Number(raw.cueAt) : 0,
    // Fin programmée de l'extrait (0 = jusqu'à la fin du morceau).
    cueEndAt: Number.isFinite(Number(raw.cueEndAt)) && Number(raw.cueEndAt) > 0 ? Number(raw.cueEndAt) : 0,
    // Inclusion dans la lecture de la playlist (case à cocher) : cochée par défaut.
    included: raw.included !== false,
    // Pistes d'une compilation importée avec la playlist (normalisées par le
    // store, jamais des entrées supplémentaires).
    chapters: Array.isArray(raw.chapters) ? raw.chapters : undefined,
    // Bornes calculées par la mesure du mix automatique (silence de tête, fin
    // réelle) : une entrée ajustée se rejoue telle quelle.
    cueFit: raw.cueFit === true,
  };
  // MP3 d'un dossier : l'identité est le chemin relatif, validé par le store.
  if (src === 'local') {
    const path = typeof raw.path === 'string' ? raw.path.trim() : id;
    if (!path) return null;
    return Object.assign({ id: path, src: 'local', path, size: Number(raw.size) > 0 ? Number(raw.size) : 0 }, extra);
  }
  if (src === 'yt' && RE_VIDEOID.test(id)) return Object.assign({ id, src }, extra);
  if (src === 'sc' && RE_SOUND_CLOUD_ID.test(id)) return Object.assign({ id, src }, extra);
  return null;
}

// Une entrée de playlist peut arriver en lot (`ids`), à l'unité (`id`) ou
// sous forme d'objets ({id, src}), mélangeant YouTube et SoundCloud.
function parseItems(body) {
  const items = [];
  const invalid = [];
  const push = (raw) => {
    const item = normalizeItem(raw);
    if (item) items.push(item);
    else invalid.push(typeof raw === 'string' ? raw : String(raw && raw.id));
  };
  if (Array.isArray(body.ids)) body.ids.forEach(push);
  if (Array.isArray(body.items)) body.items.forEach(push);
  if (body.id !== undefined) push({ id: body.id, src: body.src });
  return { items, invalid };
}

function describe(entry) {
  const isLocal = entry.src === 'local';
  const key = entry.src === 'sc' ? 'sc.' + entry.id : entry.id;
  // Cache disque d'abord (frais, enrichi), puis ce que le client avait fourni
  // à l'ajout : la page de gestion n'affiche jamais une ligne vide.
  const meta = entry.src === 'yt' ? (readMetaCache(entry.id) || {}) : {};
  const state = isLocal ? null : progress.getProgress(key);
  const cached = isLocal ? false : hasCached(key);
  return {
    index: entry.index,
    id: entry.id,
    src: entry.src,
    addedAt: entry.addedAt,
    title: meta.title || entry.title || (isLocal ? path.basename(entry.path) : ''),
    uploader: meta.uploader || entry.uploader || '',
    duration: Number(meta.duration) || entry.duration || 0,
    // Provenance de chaque morceau, quelle que soit son origine.
    path: entry.path || '',
    url: entry.url || '',
    size: entry.size || 0,
    cueAt: Number(entry.cueAt) || 0,
    cueEndAt: Number(entry.cueEndAt) || 0,
    // Cochée par défaut : une entrée ajoutée avant ce champ reste inclue.
    included: entry.included !== false,
    // Bornes issues de la mesure du mix (vrai) ou saisies / jamais mesurées.
    cueFit: entry.cueFit === true,
    // Jeton de version de la ligne : le client le renvoie en `ifVer` sur sa
    // prochaine mutation, et une valeur périmée est refusée (409).
    ver: Number(entry.ver) || 1,
    // Structure de la compilation : de quoi déployer les pistes dans la popup
    // sans recharger l'entrée ni changer son index.
    chapters: Array.isArray(entry.chapters) ? entry.chapters : [],
    thumbnailUrl: meta.thumbnailUrl || entry.thumbnailUrl
      || (entry.src === 'yt' ? 'https://i.ytimg.com/vi/' + entry.id + '/hqdefault.jpg' : ''),
    views: Number(meta.views) || 0,
    uploadDate: meta.uploadDate || '',
    // `resolved` faux : métadonnées pas encore en cache, le préchargement
    // les récupère en arrière-plan — la page les verra à la requête suivante.
    resolved: isLocal ? true : !!(meta.title || entry.title),
    cached,
    ready: isLocal || cached,
    status: isLocal ? 'local' : (cached ? 'cached' : (state ? 'downloading' : 'queued')),
    progress: state || null,
    file: isLocal ? entry.path : (cached ? path.basename(cachePathFor(key)) : ''),
  };
}

// Fichier de playlist : `QUEUE_FILE` laisse un test travailler sur une copie
// temporaire au lieu de `cache/queue.json`, qui appartient à l'utilisateur.
const QUEUE_FILE = process.env.QUEUE_FILE || path.join(ROOT, 'cache', 'queue.json');

// Structure d'une compilation attachée à une entrée, dans l'ordre de vérité :
//   1. les frames CHAP du fichier (MP3 de la bibliothèque, ou MP3 déjà en cache) ;
//   2. les chapitres YouTube (`yt-dlp -J`), pour une vidéo ou pour un MP3 local
//      qui porte encore l'URL d'origine dans ses tags ;
//   3. les horodatages de la description, produits par `analyzeChapters`.
//
// Le serveur est le SEUL auteur : il écrit la structure dans le fichier au
// passage puis dans l'entrée de playlist. Un client n'a jamais à écrire
// `chapters` pour que les pistes apparaissent — il demande, puis relit.
async function resolveEntryChapters(entry, analyze) {
  if (!entry) return { tracks: [], source: 'none', warnings: [] };
  // SoundCloud ne publie pas de chapitres : liste vide, pas un refus.
  if (entry.src === 'sc') return { tracks: [], source: 'none', warnings: ['unsupported-source'] };

  let file = '';
  if (entry.src === 'local') {
    const root = detectRoot(limits.musicRoot);
    file = root ? resolveFile(root, entry.path) : '';
    if (!file) {
      return { error: { status: 404, code: 'library-no-file', message: 'Fichier introuvable.' } };
    }
  } else if (hasCached(entry.id)) {
    file = cachePathFor(entry.id);
  }

  if (file) {
    const fromFile = readFileChapters(file);
    if (fromFile.length > 1) return { tracks: fromFile, source: 'file', warnings: [] };
  }

  const id = entry.src === 'yt' ? entry.id : (file ? readFileYouTubeId(file) : '');
  if (!id) return { tracks: [], source: 'none', warnings: [] };

  try {
    const found = await analyze(id);
    const tracks = Array.isArray(found && found.tracks) ? found.tracks : [];
    // Le découpage est sauvegardé dans le fichier, pas seulement dans la
    // playlist (idempotent : `embedFileChapters` ne réécrit pas le même).
    if (tracks.length > 1 && file) {
      try { embedFileChapters(file, tracks); } catch (_) { /* verrouillé : la structure reste utile */ }
    }
    return {
      tracks,
      source: (found && found.source) || 'yt-chapters',
      warnings: (found && Array.isArray(found.warnings)) ? found.warnings : [],
    };
  } catch (err) {
    return {
      error: {
        status: err.code === 'antibot' ? 451 : 502,
        code: err.code || 'extract',
        message: err.message || 'Chapitres indisponibles.',
      },
    };
  }
}

module.exports = function register(app, ctx) {
  const store = ctx.queueStore || createQueueStore({ file: QUEUE_FILE });
  ctx.queueStore = store;
  // Couture de test : la résolution passe par le module réel sauf si
  // l'application en fournit un autre (même modèle que routes/youtube.js).
  const analyze = (ctx && typeof ctx.analyzeChapters === 'function') ? ctx.analyzeChapters : analyzeChapters;

  // ===== Jeton de version par entrée =====
  // Une mutation peut dire quelle version elle a lue (`ifVer`). Si la ligne a
  // changé entre-temps — second onglet, mix automatique, autre popup — la
  // mutation est refusée (409) et la réponse porte l'entrée À JOUR : le client
  // relit, prévient, et rejoue une fois. Sans `ifVer`, rien ne change
  // (rétrocompatible avec les clients qui ne connaissent pas le champ).
  function ifVerOf(req) {
    const raw = req.body && req.body.ifVer !== undefined ? req.body.ifVer : req.query.ifVer;
    if (raw === undefined || raw === null || raw === '') return 0;
    const ver = Number(raw);
    return Number.isInteger(ver) && ver > 0 ? ver : 0;
  }

  // Entrée à jour si la version demandée est périmée, sinon null.
  function staleEntry(index, asked) {
    if (!asked) return null;
    const fresh = store.list()[index];
    if (!fresh) return null;
    return (Number(fresh.ver) || 1) === asked ? null : fresh;
  }

  function sendConflict(res, entries) {
    res.setHeader('Cache-Control', 'no-store');
    const fresh = (Array.isArray(entries) ? entries : [entries]).filter(Boolean).map(describe);
    return res.status(409).json({
      ok: false,
      conflict: true,
      code: 'version-conflict',
      error: 'Entrée modifiée ailleurs : relisez la playlist.',
      entry: fresh[0] || null,
      entries: fresh,
    });
  }

  // --- POST /api/queue/:index/chapters/resolve ---
  // Demande la structure d'une compilation. Idempotente : une entrée qui porte
  // déjà ses pistes n'est ni relue ni réécrite (`unchanged: true`). C'est le
  // seul chemin par lequel des pistes apparaissent — le client n'écrit jamais
  // `chapters`, il demande et relit la playlist.
  app.post('/api/queue/:index/chapters/resolve', async (req, res) => {
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) {
      return res.status(400).json({ ok: false, error: 'Index invalide : entier positif attendu.', code: 'invalid-index' });
    }
    const entry = store.list()[index];
    if (!entry) {
      return res.status(404).json({ ok: false, error: 'Entrée absente de la playlist.', code: 'no-such-index' });
    }
    res.setHeader('Cache-Control', 'no-store');
    if (Array.isArray(entry.chapters) && entry.chapters.length > 1) {
      return res.json({ ok: true, unchanged: true, source: 'entry', entry: describe(entry) });
    }

    const found = await resolveEntryChapters(entry, analyze);
    if (found.error) {
      return res.status(found.error.status).json({ ok: false, error: found.error.message, code: found.error.code });
    }
    const tracks = found.tracks.filter((track) => Number(track.end) > Number(track.start));
    if (tracks.length < 2) {
      // Rien à structurer : ce n'est pas une erreur, et la réponse le dit, sinon
      // la page redemanderait indéfiniment la même entrée.
      return res.json({ ok: true, unchanged: true, source: found.source, entry: describe(entry) });
    }
    try {
      store.setChapters(index, tracks);
    } catch (err) {
      return res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
    }
    const updated = store.list()[index];
    return res.json({
      ok: true,
      unchanged: false,
      source: found.source,
      warnings: found.warnings,
      entry: describe(updated),
    });
  });

  // --- GET /api/queue ---
  app.get('/api/queue', (req, res) => {
    const rows = store.list().map(describe);

    // Chauffe silencieuse des métadonnées manquantes (YouTube uniquement :
    // le préchargement existant ne connaît que yt-dlp/YouTube).
    const missing = rows.filter((row) => !row.resolved && row.src === 'yt').map((row) => row.id);
    if (missing.length) schedulePrefetch(missing);

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      count: rows.length,
      maxEntries: MAX_ENTRIES,
      totals: {
        durationSec: rows.reduce((sum, row) => sum + row.duration, 0),
        cached: rows.filter((row) => row.cached).length,
        downloading: rows.filter((row) => row.status === 'downloading').length,
        unresolved: rows.filter((row) => !row.resolved).length,
      },
      items: rows,
    });
  });

  // --- POST /api/queue ---
  // Pas de limite : { ids: [...] } pour un lot, { id, src } pour un seul,
  // { items: [{id, src}] } pour un mélange. `?duplicates=1` autorise les
  // doublons (un morceau peut être joué deux fois dans une setlist).
  app.post('/api/queue', express.json({ limit: '256kb' }), (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Corps JSON attendu.' });

    const { items, invalid } = parseItems(body);
    if (!items.length) {
      return res.status(400).json({
        error: 'Aucun identifiant valide (' + (invalid.length ? 'reçus : ' + invalid.length + ' invalides' : 'lot vide') + ').',
        invalid,
      });
    }

    const result = store.add(items, { allowDuplicates: req.query.duplicates === '1' });
    // Métadonnées des nouveaux venus : même chauffe que ci-dessus.
    const pendingIds = result.items.filter((item) => item.src === 'yt').map((item) => item.id);
    if (pendingIds.length) schedulePrefetch(pendingIds);

    res.status(result.added ? 201 : 200).json(Object.assign({ ok: true }, result, {
      duplicatesAllowed: req.query.duplicates === '1',
      invalid,
    }));
  });

  // --- PATCH /api/queue/local-path ---
  // Renomme une référence locale sans retirer/réajouter sa ligne ni changer l'ordre.
  app.patch('/api/queue/local-path', express.json({ limit: '8kb' }), (req, res) => {
    const body = req.body || {};
    if (typeof body.oldPath !== 'string' || typeof body.newPath !== 'string' || !store.renameLocalPath) {
      return res.status(400).json({ ok: false, error: 'Chemins locaux invalides.' });
    }
    try {
      const result = store.renameLocalPath(body.oldPath, body.newPath, {
        title: body.title, uploader: body.uploader, size: body.size,
      });
      res.json(Object.assign({ ok: true }, result));
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message || 'Chemin local invalide.' });
    }
  });

  // --- PATCH /api/queue/included ---
  // Une seule écriture atomique pour la case globale qui agit sur les lignes
  // visibles du filtre. Cette route précède `/:index` pour ne pas être avalée.
  app.patch('/api/queue/included', express.json({ limit: '64kb' }), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (!Array.isArray(body.indices) || body.indices.length > MAX_ENTRIES || typeof body.included !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'Indices et champ « included » booléen attendus.' });
    }
    // Lot : `ifVers[i]` est la version vue pour `indices[i]`. Une seule ligne
    // périmée suffit à refuser le lot — décocher 200 lignes sur une liste
    // périmée écraserait le travail d'un autre onglet.
    if (Array.isArray(body.ifVers)) {
      const rows = store.list();
      const stale = body.indices.map((index, position) => {
        const asked = Number(body.ifVers[position]);
        if (!Number.isInteger(asked) || asked <= 0) return null;
        const row = rows[Number(index)];
        return row && (Number(row.ver) || 1) !== asked ? row : null;
      }).filter(Boolean);
      if (stale.length) return sendConflict(res, stale);
    }
    try {
      res.json(Object.assign({ ok: true }, store.setIncludedMany(body.indices, body.included)));
    } catch (err) {
      res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
    }
  });

  // --- PATCH /api/queue/:index/chapters ---
  // Attache la structure d'une compilation à une entrée existante. Les pistes
  // ne sont pas des lignes de playlist : l'index affiché ne bouge pas.
  app.patch('/api/queue/:index/chapters', express.json({ limit: '256kb' }), (req, res) => {
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) {
      return res.status(400).json({ ok: false, error: 'Index invalide : entier positif attendu.' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (!Array.isArray(body.chapters)) {
      return res.status(400).json({ ok: false, error: 'Champ « chapters » (tableau) attendu.' });
    }
    const stale = staleEntry(index, ifVerOf(req));
    if (stale) return sendConflict(res, stale);
    try {
      res.json(Object.assign({ ok: true }, store.setChapters(index, body.chapters)));
    } catch (err) {
      res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
    }
  });

  // --- PATCH /api/queue/:index ---
  // Trois usages, sur la même ligne et sans décalage d'index :
  //   { included: false }                          → coche/décoche (mix, tête)
  //   { cueAt, cueEndAt, cueFit }                  → bornes réécrites par le mix
  //   { included, … } mélangés                     → une seule réponse
  // Une entrée décochée reste dans la playlist ; une entrée « cueFit » garde
  // les bornes calculées et n'est pas remesurée.
  app.patch('/api/queue/:index', express.json({ limit: '2kb' }), (req, res) => {
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) {
      return res.status(400).json({ ok: false, error: 'Index invalide : entier positif attendu.' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const hasIncluded = body.included !== undefined;
    const hasCues = ['cueAt', 'cueEndAt', 'cueFit'].some((key) => body[key] !== undefined);
    if (!hasIncluded && !hasCues) {
      return res.status(400).json({ ok: false, error: 'Champ « included » ou bornes (« cueAt », « cueEndAt », « cueFit ») attendu.' });
    }
    if (hasIncluded && typeof body.included !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'Champ « included » booléen attendu.' });
    }
    const stale = staleEntry(index, ifVerOf(req));
    if (stale) return sendConflict(res, stale);
    try {
      let result = null;
      if (hasCues) result = store.setCues(index, { cueAt: body.cueAt, cueEndAt: body.cueEndAt, cueFit: body.cueFit });
      if (hasIncluded) result = Object.assign({}, result, store.setIncluded(index, body.included));
      res.json(Object.assign({ ok: true }, result));
    } catch (err) {
      res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
    }
  });

  // --- DELETE /api/queue/:index ---
  // L'index est la position affichée (0 = tête de liste).
  app.delete('/api/queue/:index', (req, res) => {
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) {
      return res.status(400).json({ error: 'Index invalide : entier positif attendu.' });
    }
    const stale = staleEntry(index, ifVerOf(req));
    if (stale) return sendConflict(res, stale);
    try {
      const result = store.removeAt(index);
      res.json(Object.assign({ ok: true }, result));
    } catch (err) {
      res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
    }
  });

  // --- DELETE /api/queue ---
  app.delete('/api/queue', (req, res) => {
    res.json(Object.assign({ ok: true }, store.clear()));
  });
};
