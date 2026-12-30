/* English summary: Persist and mutate the ordered user playlist. */
/* server/queue-store.js — File de lecture persistante (playlist)
 *
 * Liste ORDONNÉE de morceaux à jouer/préparer, sans limite de taille : elle
 * sert de playlist dans l'app. Distincte de `extractQueue` (file de travail
 * éphémère, bornée) et de `prefetchQueue` (chauffe de métadonnées) — ici on
 * ne traite rien, on retient une intention, et l'ordre compte.
 *
 * Rangs : `entryIndex` = rang dans ce fichier, le seul qu'une mutation
 * accepte (`orderIndex` et `rowIndex` appartiennent au mix et à l'affichage,
 * jamais au stockage).
 *
 * Persistée dans ./cache/queue.json (hors de cache/audio, donc jamais
 * élaguée par le cacheManager) : un redémarrage du serveur ne perd pas la
 * playlist. Écriture atomique (tmp + rename), sérialisée, et GROUPÉE : une
 * rafale de mutations n'écrit le fichier qu'une fois, 50 ms après la
 * dernière. Deux POST simultanés ne peuvent pas s'entrelacer.
 *
 * L'index est la POSITION dans la liste, pas un identifiant stable : il
 * décale dès qu'on retire un élément, ce qui est exactement ce qu'attend une
 * page de gestion qui affiche les lignes dans l'ordre.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeRelative } = require('./paths');

const MAX_ENTRIES = 5000; // garde-fou mémoire, pas une limite d'usage

// Sources acceptées dans une playlist : YouTube, SoundCloud, fichier local.
// Un `src` inconnu fait rejeter la ligne (et non vider toute la liste).
const SRC_KINDS = ['yt', 'sc', 'local'];
// Plafond partagé avec la route chapitres et l'écriture ID3 (`server/config.js`).
const { CHAPTERS_MAX } = require('./config');

// Structure d'une compilation attachée à une entrée de playlist. Ce ne sont
// PAS des entrées : la vidéo parente garde une seule ligne et son index de
// playlist. `enabled` existe pour l'export et l'enchaînement des pistes.
function normalizeChapters(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const row of list.slice(0, CHAPTERS_MAX)) {
    if (!row || typeof row !== 'object') continue;
    const start = Number(row.start);
    const end = Number(row.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    const title = typeof row.title === 'string' ? row.title.slice(0, 200) : '';
    const label = typeof row.label === 'string' ? row.label.slice(0, 200) : '';
    const artist = typeof row.artist === 'string' ? row.artist.slice(0, 200) : '';
    out.push({
      index: Number(row.index) > 0 ? Math.floor(Number(row.index)) : out.length + 1,
      start,
      end,
      dur: Math.round((end - start) * 1000) / 1000,
      title: title || label,
      label: label || title,
      artist,
      enabled: row.enabled !== false,
    });
  }
  return out;
}

// Chemin relatif au dossier de la playlist : jamais absolu, jamais remontant.
// Règles partagées avec la bibliothèque (`server/paths.js`) ; '' = rejeté,
// l'appelant décide alors de rejeter la ligne.
const normalizePath = normalizeRelative;

// Fichier AppleDouble (« ._morceau.mp3 ») : une copie depuis un disque
// exFAT/FAT dépose ce resource fork macOS à côté de chaque piste. L'extension
// est audio, le contenu jamais : la ligne ne peut pas être lue et bloquait
// l'avancée dans la playlist. Refusée à l'import comme au rechargement.
function isAppleDoublePath(pathValue) {
  const base = String(pathValue || '').split('/').pop() || '';
  return base.indexOf('._') === 0;
}

// Champs communs à `load()` et `add()`, pour qu'un fichier relu après
// redémarrage soit identique à ce que la session courante vient d'écrire.
function pickFields(row) {
  const src = SRC_KINDS.includes(row.src) ? row.src : 'yt';
  const path = normalizePath(row.path);
  const id = src === 'local'
    ? (path || '')
    : (typeof row.id === 'string' ? row.id.trim() : '');
  if (!id) return null;
  if (src === 'local' && !path) return null;
  if (src === 'local' && isAppleDoublePath(path)) return null;
  return {
    id: id,
    src: src,
    addedAt: Number(row.addedAt) || Date.now(),
    // Métadonnées fournies par le client à l'ajout : SoundCloud n'a pas
    // de cache disque côté serveur, et un titre déjà connu du client
    // n'a aucune raison d'être redemandé au réseau.
    title: typeof row.title === 'string' ? row.title : '',
    uploader: typeof row.uploader === 'string' ? row.uploader : '',
    duration: Number(row.duration) || 0,
    thumbnailUrl: typeof row.thumbnailUrl === 'string' ? row.thumbnailUrl : '',
    // Provenance enregistrée pour toutes les sources : chemin relatif dans
    // le dossier de la playlist, lien web d'origine, taille du fichier local.
    path: path,
    url: typeof row.url === 'string' ? row.url.slice(0, 500) : '',
    size: Number(row.size) > 0 ? Number(row.size) : 0,
    // Position de départ souhaitée dans le morceau (entrée de playlist).
    // Absente des anciens fichiers : 0:00, jamais une ligne cassée.
    cueAt: Number.isFinite(Number(row.cueAt)) && Number(row.cueAt) >= 0 ? Number(row.cueAt) : 0,
    cueEndAt: Number.isFinite(Number(row.cueEndAt)) && Number(row.cueEndAt) > 0 ? Number(row.cueEndAt) : 0,
    // Bornes calculées par la mesure du mix (silence de tête, fin réelle) :
    // une entrée ajustée se rejoue telle quelle, sans être re-mesurée.
    cueFit: row.cueFit === true,
    // Inclusion dans la lecture de la playlist : cochée par défaut, y compris
    // pour les fichiers écrits avant ce champ.
    included: row.included !== false,
    // Pistes d'une compilation : absentes des fichiers plus anciens et des
    // morceaux simples, jamais une ligne cassée.
    chapters: normalizeChapters(row.chapters),
    // Jeton de version : incrémenté à CHAQUE mutation de la ligne. Deux
    // fenêtres (ou le mix et la popup) écrivent la même entrée ; sans jeton,
    // la dernière écriture gagne en silence. Les fichiers antérieurs démarrent
    // à 1, ce qui rend le champ rétrocompatible.
    ver: Number(row.ver) > 0 ? Math.floor(Number(row.ver)) : 1,
  };
}

// Toute mutation d'une ligne passe par ici : la version est la seule chose que
// les clients peuvent comparer pour savoir si leur copie est encore fraîche.
function bump(entry) {
  if (!entry) return 0;
  entry.ver = (Number(entry.ver) || 0) + 1;
  return entry.ver;
}

// Écritures groupées : une rafale de mutations (mesure du mix sur 100 lignes,
// décochage en masse) ne doit pas produire 100 réécritures complètes du
// fichier. On marque l'état sale et on écrit UNE fois la version courante
// après un court délai. Les stores sales encore en attente sont écrits en
// synchrone à la sortie du processus.
const FLUSH_DELAY_MS = 50;
const pendingStores = new Set();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const store of pendingStores) store.flushSync();
  });
}

function createQueueStore(options) {
  const opts = options || {};
  const file = opts.file;
  let entries = [];
  let writeChain = Promise.resolve();
  let loaded = false;
  let dirty = false;
  let flushTimer = null;

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rows = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.entries) ? raw.entries : []);
      entries = rows
        .map(pickFields)
        .filter(Boolean)
        .slice(0, MAX_ENTRIES);
    } catch (_) {
      // Fichier absent ou illisible : on repart d'une playlist vide, jamais
      // d'une erreur au démarrage — une playlist corrompue ne doit pas
      // empêcher le mixer de démarrer.
      entries = [];
    }
  }

  function snapshot() {
    return JSON.stringify({ version: 1, entries }, null, 2);
  }

  // Le contenu est sérialisé au moment de l'écriture, pas au moment de
  // l'appel : une rafale écrit donc le dernier état, une seule fois.
  function flush() {
    if (!dirty) return writeChain;
    dirty = false;
    pendingStores.delete(store);
    const body = snapshot();
    writeChain = writeChain.then(async () => {
      const tmp = file + '.' + process.pid + '.tmp';
      try {
        await fs.promises.writeFile(tmp, body, 'utf8');
        await fs.promises.rename(tmp, file);
      } catch (err) {
        try { await fs.promises.unlink(tmp); } catch (_) {}
        console.warn('[queue] écriture impossible : ' + (err.message || err));
      }
    });
    return writeChain;
  }

  // Écriture synchrone de dernier recours (sortie du processus).
  function flushSync() {
    if (!dirty) return;
    dirty = false;
    pendingStores.delete(store);
    try { fs.writeFileSync(file, snapshot(), 'utf8'); } catch (_) {}
  }

  function persist() {
    dirty = true;
    if (flushTimer) return;
    installExitHook();
    pendingStores.add(store);
    flushTimer = setTimeout(() => { flushTimer = null; void flush(); }, FLUSH_DELAY_MS);
    if (flushTimer.unref) flushTimer.unref();
  }

  function list() {
    load();
    return entries.map((entry, index) => Object.assign({ index }, entry));
  }

  function find(id, src) {
    load();
    return entries.findIndex((entry) => entry.id === id && entry.src === src);
  }

  // `items` : [{id, src}] déjà validés. Dédupliqué par défaut : une playlist
  // de DJ n'a pas à contenir deux fois le même morceau par accident de clic.
  function add(items, options2) {
    load();
    const allowDuplicates = !!(options2 && options2.allowDuplicates);
    const added = [];
    const skipped = [];
    for (const item of items || []) {
      if (entries.length >= MAX_ENTRIES) { skipped.push({ id: item.id, src: item.src, reason: 'full' }); continue; }
      const entry = pickFields(item);
      if (!entry) { skipped.push({ id: item.id, src: item.src, reason: 'invalid' }); continue; }
      if (!allowDuplicates && find(entry.id, entry.src) !== -1) {
        skipped.push({ id: entry.id, src: entry.src, reason: 'duplicate' });
        continue;
      }
      // Une entrée neuve démarre sa propre numérotation de version, quel que
      // soit le `ver` d'un fichier importé : le jeton appartient au serveur.
      entry.ver = 1;
      entries.push(entry);
      added.push({ index: entries.length - 1, id: entry.id, src: entry.src, addedAt: entry.addedAt });
    }
    if (added.length) void persist();
    return { added: added.length, skipped, items: added, count: entries.length };
  }

  // Cocher/décocher une entrée : elle reste dans la playlist mais n'est plus
  // lue par le mix automatique. L'index est la position affichée.
  function setIncluded(index, included) {
    load();
    if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
      const err = new Error('Index hors de la file.');
      err.status = 404;
      err.code = 'no-such-index';
      throw err;
    }
    entries[index].included = included !== false;
    const ver = bump(entries[index]);
    void persist();
    return { index, included: entries[index].included, ver, count: entries.length };
  }

  // Même opération pour les lignes visibles d'un filtre. Valider tout avant de
  // muter : un indice périmé ne laisse jamais une sélection à moitié modifiée.
  function setIncludedMany(indices, included) {
    load();
    if (!Array.isArray(indices)) {
      const err = new Error('Indices de playlist attendus.');
      err.status = 400;
      err.code = 'invalid-indices';
      throw err;
    }
    const unique = [...new Set(indices)];
    for (const index of unique) {
      if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
        const err = new Error('Index hors de la file.');
        err.status = 404;
        err.code = 'no-such-index';
        throw err;
      }
    }
    const value = included !== false;
    const versions = {};
    for (const index of unique) {
      entries[index].included = value;
      versions[index] = bump(entries[index]);
    }
    if (unique.length) void persist();
    return { indices: unique, included: value, versions, count: entries.length };
  }

  // Réécrit les bornes d'une entrée (mesure du mix automatique : silence de
  // tête sauté, fin réelle détectée). L'index est la position affichée ; la
  // ligne ne bouge pas. `cueFit` dit si les bornes ont été calculées.
  function setCues(index, cues) {
    load();
    if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
      const err = new Error('Index hors de la file.');
      err.status = 404;
      err.code = 'no-such-index';
      throw err;
    }
    const details = cues && typeof cues === 'object' ? cues : {};
    const entry = entries[index];
    const cueAt = details.cueAt === undefined ? entry.cueAt : Number(details.cueAt);
    const cueEndAt = details.cueEndAt === undefined ? entry.cueEndAt : Number(details.cueEndAt);
    const cueFit = details.cueFit === undefined ? entry.cueFit === true : details.cueFit === true;
    // Valider avant de muter : une borne incohérente ne laisse jamais la ligne
    // à moitié réécrite.
    if (!Number.isFinite(cueAt) || cueAt < 0 || !Number.isFinite(cueEndAt) || cueEndAt < 0
      || (cueEndAt > 0 && cueEndAt <= cueAt)) {
      const err = new Error('Bornes invalides : 0 <= cueAt < cueEndAt (0 = fin du morceau).');
      err.status = 400;
      err.code = 'invalid-cue';
      throw err;
    }
    entry.cueAt = cueAt;
    entry.cueEndAt = cueEndAt;
    entry.cueFit = cueFit;
    const ver = bump(entry);
    void persist();
    return { index, cueAt, cueEndAt, cueFit, ver, count: entries.length };
  }

  // Attache (ou remplace) la structure d'une compilation à une entrée. Les
  // pistes ne sont pas des entrées : l'index de playlist ne bouge pas.
  function setChapters(index, list) {
    load();
    if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
      const err = new Error('Index hors de la file.');
      err.status = 404;
      err.code = 'no-such-index';
      throw err;
    }
    if (!Array.isArray(list)) {
      const err = new Error('Liste de pistes attendue.');
      err.status = 400;
      err.code = 'invalid-chapters';
      throw err;
    }
    entries[index].chapters = normalizeChapters(list);
    const ver = bump(entries[index]);
    void persist();
    return { index, chapters: entries[index].chapters, ver, count: entries.length };
  }

  function removeAt(index) {
    load();
    if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
      const err = new Error('Index hors de la file.');
      err.status = 404;
      err.code = 'no-such-index';
      throw err;
    }
    const [removed] = entries.splice(index, 1);
    void persist();
    return { removed: Object.assign({ index }, removed), count: entries.length };
  }

  function renameLocalPath(oldPath, newPath, metadata) {
    load();
    const from = normalizePath(oldPath);
    const to = normalizePath(newPath);
    if (!from || !to || !/\.mp3$/i.test(to)) throw new Error('Chemin local invalide.');
    const details = metadata && typeof metadata === 'object' ? metadata : {};
    let updated = 0;
    for (const entry of entries) {
      if (entry.src !== 'local' || entry.path !== from) continue;
      entry.path = to;
      entry.id = to;
      if (typeof details.title === 'string') entry.title = details.title.slice(0, 300);
      if (typeof details.uploader === 'string') entry.uploader = details.uploader.slice(0, 200);
      if (Number(details.size) > 0) entry.size = Number(details.size);
      bump(entry);
      updated += 1;
    }
    if (updated) void persist();
    return { updated, count: entries.length };
  }

  function clear() {
    load();
    const count = entries.length;
    entries = [];
    void persist();
    return { removed: count, count: 0 };
  }

  const store = { list, add, removeAt, setIncluded, setIncludedMany, setCues, setChapters, renameLocalPath, clear, find, flush, flushSync, path: file };
  return store;
}

module.exports = { createQueueStore, normalizeChapters, MAX_ENTRIES };
