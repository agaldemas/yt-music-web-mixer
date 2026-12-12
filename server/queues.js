/* English summary: Share the process-wide extraction queue and audio-cache manager. */
/* server/queues.js — File d'extraction et gestionnaire de cache (singletons)
 *
 * Ces deux objets sont créés une seule fois par processus et partagés par
 * les routes (`server.js`), l'extraction audio (`extract.js`) et le
 * préchargement (`prefetch.js`). Les isoler évite un cycle d'imports entre
 * ces trois modules.
 */

'use strict';

const { TaskQueue } = require('./task-queue');
const { createCacheManager } = require('./cache-manager');
const { CACHE_DIR, CACHE_MAX_BYTES, CACHE_MAX_ENTRIES, EXTRACT_CONCURRENCY, EXTRACT_MAX_PENDING } = require('./config');

const extractQueue = new TaskQueue({ concurrency: EXTRACT_CONCURRENCY, maxPending: EXTRACT_MAX_PENDING });
const cacheManager = createCacheManager({ dir: CACHE_DIR, maxBytes: CACHE_MAX_BYTES, maxEntries: CACHE_MAX_ENTRIES });

module.exports = { extractQueue, cacheManager };
