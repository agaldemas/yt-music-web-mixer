/* English summary: Persist and mutate the ordered user playlist. */
/* server/queue-store.js — File de lecture persistante (playlist)
 *
 * Liste ORDONNÉE de morceaux à jouer/préparer, sans limite de taille : elle
 * sert de playlist dans l'app. Distincte de `extractQueue` (file de travail
 * éphémère, bornée) et de `prefetchQueue` (chauffe de métadonnées) — ici on
 * ne traite rien, on retient une intention, et l'ordre compte.
 *
 * Persistée dans ./cache/queue.json (hors de cache/audio, donc jamais
 * élaguée par le cacheManager) : un redémarrage du serveur ne perd pas la
 * playlist. Écriture atomique (tmp + rename) et sérialisée, sinon deux POST
 * simultanés peuvent s'entrelacer et corrompre le fichier.
 *
 * L'index est la POSITION dans la liste, pas un identifiant stable : il
 * décale dès qu'on retire un élément, ce qui est exactement ce qu'attend une
 * page de gestion qui affiche les lignes dans l'ordre.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 5000; // garde-fou mémoire, pas une limite d'usage

// Sources acceptées dans une playlist : YouTube, SoundCloud, fichier local.
// Un `src` inconnu fait rejeter la ligne (et non vider toute la liste).
const SRC_KINDS = ['yt', 'sc', 'local'];

// Chemin relatif au dossier de la playlist : jamais absolu, jamais remontant.
// Renvoie '' si le chemin est suspect, l'appelant décide alors de rejeter.
function normalizePath(raw) {
  const p = typeof raw === 'string' ? raw.trim() : '';
  if (!p || p.length > 500) return '';
  if (p.indexOf(String.fromCharCode(92)) !== -1 || /^[A-Za-z]:/.test(p)) return '';
  if (p.startsWith('/') || p.startsWith('\\') || p.split('/').some((part) => !part || part === '.' || part === '..')) return '';
  if (/[\u0000-\u001f]/.test(p)) return '';
  return p;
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
  };
}

function createQueueStore(options) {
  const opts = options || {};
  const file = opts.file;
  let entries = [];
  let writeChain = Promise.resolve();
  let loaded = false;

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

  // Sérialisation : une écriture ne commence qu'après la précédente, et un
  // échec disque ne laisse jamais le tmp derrière lui.
  function persist() {
    const snapshot = JSON.stringify({ version: 1, entries }, null, 2);
    writeChain = writeChain.then(async () => {
      const tmp = file + '.' + process.pid + '.tmp';
      try {
        await fs.promises.writeFile(tmp, snapshot, 'utf8');
        await fs.promises.rename(tmp, file);
      } catch (err) {
        try { await fs.promises.unlink(tmp); } catch (_) {}
        console.warn('[queue] écriture impossible : ' + (err.message || err));
      }
    });
    return writeChain;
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
    void persist();
    return { index, included: entries[index].included, count: entries.length };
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
    for (const index of unique) entries[index].included = value;
    if (unique.length) void persist();
    return { indices: unique, included: value, count: entries.length };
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
    void persist();
    return { index, cueAt, cueEndAt, cueFit, count: entries.length };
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

  return { list, add, removeAt, setIncluded, setIncludedMany, setCues, renameLocalPath, clear, find, path: file };
}

module.exports = { createQueueStore, MAX_ENTRIES };
