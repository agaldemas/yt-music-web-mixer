/* English summary: Schedule bounded background metadata prefetch without delaying playback. */
/* server/prefetch.js — Préchargement des métadonnées en tâche de fond
 *
 * Le client poste les ids d'une page de résultats sur /api/prefetch ; le
 * serveur répond 202 immédiatement et remplit le cache disque à cadence
 * limitée, sans jamais passer devant une lecture audio ou une demande de
 * métadonnées explicite.
 *
 * Budget : PREFETCH_RPM requêtes/minute, PREFETCH_MAX_QUEUE ids en attente,
 * abandon du lot en cas d'anti-bot ou de rate-limit amont.
 */

'use strict';

const { PREFETCH_ENABLED, PREFETCH_GAP_MS, PREFETCH_MAX_QUEUE, caps } = require('./config');
const { readMetaCache, fetchMetaEnriched, metaFetching } = require('./youtube-meta');
const { readDescriptionCache, descFetching } = require('./youtube-description');
const { extractQueue } = require('./queues');

const prefetchQueue = new Set();
let prefetchRunning = false;
let prefetchNextStart = 0;

function isPrefetchRunning() { return prefetchRunning; }
function prefetchPending() { return prefetchQueue.size; }

function schedulePrefetch(ids) {
  let queued = 0;
  if (!PREFETCH_ENABLED || caps.ytdlp === false) return queued;
  for (const id of ids) {
    if (prefetchQueue.size >= PREFETCH_MAX_QUEUE) break;
    if (prefetchQueue.has(id) || metaFetching.has(id) || descFetching.has(id) || readMetaCache(id) || readDescriptionCache(id)) continue;
    prefetchQueue.add(id);
    queued += 1;
  }
  void drainPrefetch();
  return queued;
}

async function drainPrefetch() {
  if (prefetchRunning) return;
  prefetchRunning = true;
  try {
    while (prefetchQueue.size) {
      // Ne pas passer devant une demande de métadonnées ou une lecture en cours.
      const audio = extractQueue.stats();
      const wait = prefetchNextStart - Date.now();
      if (wait > 0 || metaFetching.size || descFetching.size || audio.active || audio.pending) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 250)));
        continue;
      }
      const id = prefetchQueue.values().next().value;
      prefetchQueue.delete(id);
      if (readMetaCache(id) || readDescriptionCache(id)) continue;
      prefetchNextStart = Date.now() + PREFETCH_GAP_MS;
      try {
        await fetchMetaEnriched(id);
      } catch (err) {
        // En cas de limitation amont, abandonner le lot plutôt qu'insister.
        if (err.code === 'antibot' || err.code === 'rate-limited') {
          prefetchQueue.clear();
          prefetchNextStart = Date.now() + 5 * 60 * 1000;
        }
      }
    }
  } finally {
    prefetchRunning = false;
  }
}

module.exports = { schedulePrefetch, drainPrefetch, isPrefetchRunning, prefetchPending };
