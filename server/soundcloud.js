/* English summary: Search, resolve, and extract SoundCloud audio through yt-dlp. */
'use strict';

const fs = require('fs').promises;
const path = require('path');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const run = promisify(execFile);
const ID = /^\d{1,20}$/;
const LOOKUP_TIMEOUT = 60000;
const SEARCH_TTL = 10 * 60 * 1000;
const SEARCH_MAX = 32;
// 12 = multiple de 3 : la grille de résultats affiche 3 colonnes ; 10 laissait
// la dernière ligne à 1 carte. Mirrored by Soundcloud.kt PAGE_SIZE.
const SEARCH_PAGE_SIZE = 12;
const SEARCH_MAX_PAGES = 10;
const PREVIEW_BATCH_MAX = 4;
const PREVIEW_CACHE_MAX = 200;
const PREVIEW_TTL = 60 * 60 * 1000;
const PREVIEW_GAP = 12000;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function trackUrl(input) {
  if (typeof input !== 'string' || input.length > 512) return null;
  if (ID.test(input)) return 'https://api.soundcloud.com/tracks/' + input;
  try {
    const url = new URL(input);
    if (url.origin !== 'https://soundcloud.com' || url.username || url.password
      || !/^\/[\w-]+\/[\w-]+\/?$/.test(url.pathname)
      || /^\/(?:discover|search|popular|charts|stream|settings|you)\//i.test(url.pathname)
      || /\/(?:tracks|albums|sets|reposts|likes|spotlight|followers|following)\/?$/i.test(url.pathname)) return null;
    return url.origin + url.pathname;
  } catch (_) { return null; }
}

function normalize(row) {
  const url = row && trackUrl(row.webpage_url);
  if (!url || !url.startsWith('https://soundcloud.com/') || typeof row.id !== 'string' || !ID.test(row.id)) return null;
  const thumbnails = Array.isArray(row.thumbnails) ? row.thumbnails : [];
  const artwork = [row.thumbnail, ...thumbnails.slice().reverse().map(t => t && t.url)]
    .find(value => typeof value === 'string' && /^https:\/\/i1\.sndcdn\.com\//.test(value));
  return {
    id: row.id, url, provider: 'soundcloud', title: row.title || '', uploader: row.uploader || '',
    duration: Number.isFinite(row.duration) ? row.duration : 0,
    thumbnailUrl: artwork || '',
    description: String(row.description || ''),
    views: Number(row.view_count) || 0,
    uploadDate: String(row.release_date || row.upload_date || ''),
    comment: String(row.comment || ''),
  };
}

function audioAvailability(row) {
  const formats = (Array.isArray(row.formats) ? row.formats : [])
    .filter(f => f && f.url && f.acodec && f.acodec !== 'none' && f.vcodec === 'none' && !f.has_drm);
  if (!formats.length) return null;
  return formats.every(f => /preview/i.test(f.format_id) || /preview/i.test(f.format_note)) ? 'preview-only' : 'full';
}

function createSoundCloud({ queue, bin, maxDuration, extractionTimeout, searchBin = bin, canPrefetch = () => true }) {
  const cached = new Map();
  const searching = new Map();
  const resolving = new Map();
  const previewCache = new Map();
  let previewJob;
  let nextPreviewStart = 0;

  function cancelPreviewChecks() { previewJob?.controller.abort(); }

  function cachedAvailability(id) {
    const hit = previewCache.get(id);
    if (hit && hit.until > Date.now()) return hit.status;
    if (hit) previewCache.delete(id);
    return null;
  }

  function rememberAvailability(id, status) {
    previewCache.delete(id);
    if (previewCache.size >= PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value);
    previewCache.set(id, { status, until: Date.now() + PREVIEW_TTL });
  }

  async function inspectPreviewBatch(ids, signal) {
    let stdout;
    try {
      ({ stdout } = await run(bin, ['--ignore-config', '--no-plugin-dirs', '--no-warnings', '--no-playlist',
        '--ignore-errors', '--skip-download', '--dump-json', '--', ...ids.map(trackUrl)], {
        signal, timeout: 25000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      }));
    } catch (err) {
      if (signal.aborted || err.killed || typeof err.code !== 'number') return;
      if (/HTTP Error 429|too many requests/i.test(err.stderr)) nextPreviewStart = Date.now() + 5 * 60 * 1000;
      stdout = err.stdout; // Un lot partiel peut avoir produit des verdicts valides.
    }
    if (signal.aborted || !stdout) return;
    for (const line of stdout.split('\n')) {
      try {
        const row = JSON.parse(line);
        if (row.extractor_key !== 'Soundcloud' || !ids.includes(row.id) || !normalize(row)) continue;
        const status = audioAvailability(row);
        if (status) rememberAvailability(row.id, status);
      } catch (_) { /* Une ligne invalide ne vaut pas un verdict. */ }
    }
  }

  async function previewFlags(input) {
    if (!Array.isArray(input) || !input.length || input.length > PREVIEW_BATCH_MAX
        || input.some(id => typeof id !== 'string' || !ID.test(id))) {
      throw failure('invalid-track', 'Liste d’identifiants SoundCloud invalide.');
    }
    const ids = [...new Set(input)];
    const missing = ids.filter(id => !cachedAvailability(id));
    if (missing.length && !previewJob && Date.now() >= nextPreviewStart && canPrefetch()) {
      const controller = new AbortController();
      nextPreviewStart = Date.now() + PREVIEW_GAP;
      previewJob = { controller, done: inspectPreviewBatch(missing, controller.signal).finally(() => { previewJob = null; }) };
    }
    if (missing.length && previewJob) await previewJob.done;
    return ids.filter(id => cachedAvailability(id) === 'preview-only');
  }

  // Une même classification d'échec pour execFile et pour spawn.
  function classifyFailure({ code, stderr, killed }) {
    if (code === 'ENOENT') return failure('no-yt-dlp', 'yt-dlp est nécessaire pour SoundCloud.');
    if (killed) return failure('extract-timeout', 'Délai SoundCloud dépassé.');
    if (/HTTP Error 429|too many requests/i.test(stderr)) return failure('rate-limited', 'SoundCloud limite les requêtes. Réessayez plus tard.');
    if (/HTTP Error 404|not available|unavailable|not found|private track|geo.restricted/i.test(stderr)) return failure('notfound', 'Piste SoundCloud indisponible.');
    if (/ffmpeg not found/i.test(stderr)) return failure('no-ffmpeg', 'ffmpeg est nécessaire pour la lecture DJ.');
    return failure('extract', 'La requête SoundCloud a échoué.');
  }

  async function ytDlp(args, timeout = LOOKUP_TIMEOUT, executable = bin) {
    try {
      const { stdout } = await run(executable, ['--ignore-config', '--no-plugin-dirs', '--no-warnings', '--no-playlist', ...args], {
        timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      });
      return stdout;
    } catch (err) {
      throw classifyFailure({ code: err.code, stderr: err.stderr || '', killed: err.killed });
    }
  }

  // Comme ytDlp, mais en flux : permet de remonter `[download] X%` à l'appelant.
  // Même liste d'arguments d'entrée (`--ignore-config` … `--no-playlist`).
  function ytDlpProgress(args, timeout, onProgress) {
    return new Promise((resolve, reject) => {
      const proc = spawn(bin, ['--ignore-config', '--no-plugin-dirs', '--no-warnings', '--no-playlist', ...args],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      let timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch (_) {}
        // `proc.on('close')` porte le rejet (killed → extract-timeout).
      }, timeout);

      const parse = (chunk) => {
        const text = chunk.toString();
        stderr += text;
        if (stderr.length > 256 * 1024) stderr = stderr.slice(-256 * 1024);
        for (const line of text.split(/[\r\n]+/)) {
          const m = line.match(/\[download\]\s+([\d.]+)%/);
          if (m) {
            const pct = parseFloat(m[1]);
            if (Number.isFinite(pct)) {
              const mapped = Math.min(95, Math.round(5 + pct * 0.9));
              onProgress({ percent: mapped, stage: 'download', label: '⏳ Téléchargement… ' + Math.round(pct) + '%' });
            }
          } else if (/\[ExtractAudio\]|\[ffmpeg\]/i.test(line)) {
            onProgress({ percent: 97, stage: 'convert', label: '⏳ Encodage MP3…' });
          }
        }
      };

      proc.stdout.on('data', parse);
      proc.stderr.on('data', parse);
      proc.on('error', (err) => { clearTimeout(timer); reject(classifyFailure({ code: err.code, stderr })); });
      proc.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) return resolve();
        reject(classifyFailure({ code, stderr, killed: !!signal || code === null }));
      });
    });
  }


  async function readTrack(url) {
    const row = JSON.parse(await ytDlp(['-J', '--skip-download', '--', url]));
    const track = normalize(row);
    if (!track || row._type === 'playlist' || row.extractor_key !== 'Soundcloud') {
      throw failure('notfound', 'Piste SoundCloud introuvable.');
    }
    return { track, row };
  }

  function singleFlight(map, key, task) {
    if (!map.has(key)) map.set(key, queue.add(task).finally(() => map.delete(key)));
    return map.get(key);
  }

  async function search(input, page = '1') {
    const query = typeof input === 'string' ? input.trim() : '';
    if (!query || query.length > 200) throw failure('invalid-query', 'Saisissez une recherche de 1 à 200 caractères.');
    if (typeof page !== 'string' || !/^(?:[1-9]|10)$/.test(page)) throw failure('invalid-query', 'Page SoundCloud invalide.');
    const number = Number(page);
    const limit = SEARCH_PAGE_SIZE * Math.min(SEARCH_MAX_PAGES, Math.ceil(number / 2) * 2) + 1;
    let entry = cached.get(query);
    if (!entry || entry.until <= Date.now() || (entry.limit < limit && !entry.exhausted)) {
      entry = await singleFlight(searching, limit + ':' + query, async () => {
        const data = JSON.parse(await ytDlp(['--flat-playlist', '-J', '--', 'scsearch' + limit + ':' + query], LOOKUP_TIMEOUT, searchBin));
        if (!Array.isArray(data.entries)) throw failure('extract', 'Réponse de recherche SoundCloud invalide.');
        const seen = new Set();
        const results = data.entries.slice(0, limit).map(normalize).filter(track => {
          if (!track || seen.has(track.id)) return false;
          seen.add(track.id);
          return true;
        });
        const prior = cached.get(query);
        if (prior && prior.until > Date.now() && prior.limit > limit) return prior;
        // Conserver l’ordre déjà affiché si le classement distant change entre deux lots.
        const stable = prior && prior.until > Date.now() ? new Map(prior.results.map(track => [track.id, track])) : new Map();
        for (const track of results) if (!stable.has(track.id)) stable.set(track.id, track);
        const fresh = { results: [...stable.values()].slice(0, limit), limit,
          exhausted: data.entries.length < limit, until: Date.now() + SEARCH_TTL };
        cached.delete(query);
        if (cached.size >= SEARCH_MAX) cached.delete(cached.keys().next().value);
        cached.set(query, fresh);
        return fresh;
      });
    } else {
      cached.delete(query);
      cached.set(query, entry);
    }
    const end = number * SEARCH_PAGE_SIZE;
    return { results: entry.results.slice(end - SEARCH_PAGE_SIZE, end),
      nextCursor: number < SEARCH_MAX_PAGES && entry.results.length > end ? String(number + 1) : null };
  }

  async function resolve(input) {
    const url = trackUrl(input);
    if (!url) throw failure('invalid-track', 'Collez un lien de piste soundcloud.com ou un identifiant numérique.');
    return singleFlight(resolving, url, async () => (await readTrack(url)).track);
  }

  // Appelé depuis la file partagée ; ne pas remettre les métadonnées en file.
  // `onProgress` (optionnel) reçoit { percent, stage, label } pendant le travail.
  async function extract(id, file, onProgress) {
    const report = typeof onProgress === 'function' ? onProgress : () => {};
    report({ percent: 0, stage: 'start', label: '⏳ Analyse SoundCloud…' });
    const url = trackUrl(id);
    const { track, row } = await readTrack(url);
    if (track.id !== id) throw failure('notfound', 'Piste SoundCloud introuvable.');
    const status = audioAvailability(row);
    if (!status) throw failure('notfound', 'Aucun flux audio SoundCloud disponible.');
    if (status === 'preview-only') {
      throw failure('preview-only', 'SoundCloud ne fournit qu’un extrait pour cette piste.');
    }
    if (track.duration <= 0) throw failure('live-not-supported', 'Durée de la piste SoundCloud inconnue.');
    if (maxDuration() > 0 && track.duration > maxDuration()) throw failure('track-too-long', 'Piste SoundCloud trop longue pour le mode DJ.');

    const dir = await fs.mkdtemp(path.join(path.dirname(file), '.sc-'));
    const output = path.join(dir, 'track.mp3');
    try {
      report({ percent: 5, stage: 'download', label: '⏳ Téléchargement… 0%' });
      await ytDlpProgress(['-f', 'bestaudio[format_id!*=preview][format_note!*=?preview]', '-x', '--audio-format', 'mp3',
        // Même qualité que la voie YouTube (`server/extract.js`) : q5 rendait le
        // haut du spectre presque aussi bruyant que le signal.
        '--audio-quality', '0', '--embed-metadata', '--progress', '--newline',
        '-o', path.join(dir, 'track.%(ext)s'), '--', url], extractionTimeout(), report);
      report({ percent: 97, stage: 'convert', label: '⏳ Vérification du MP3…' });
      let duration;
      try {
        const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', output], {
          timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
        });
        duration = Number(stdout.trim());
      } catch (err) {
        if (err.code === 'ENOENT') throw failure('no-ffprobe', 'ffprobe est nécessaire pour vérifier l’audio SoundCloud.');
        throw failure('invalid-audio', 'MP3 SoundCloud illisible.');
      }
      if (!Number.isFinite(duration) || duration <= 0) throw failure('invalid-audio', 'MP3 SoundCloud illisible.');
      if (maxDuration() > 0 && duration > maxDuration()) throw failure('track-too-long', 'Piste SoundCloud trop longue pour le mode DJ.');
      if (track.duration >= 60 && duration < 0.9 * track.duration) throw failure('truncated-audio', 'Audio SoundCloud tronqué.');
      await fs.rename(output, file);
      return file;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return { search, resolve, extract, previewFlags, cancelPreviewChecks };
}

module.exports = { createSoundCloud, RE_SOUND_CLOUD_ID: ID, PREVIEW_BATCH_MAX };
