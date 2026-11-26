'use strict';

const fs = require('fs').promises;
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const run = promisify(execFile);
const ID = /^\d{1,20}$/;
const LOOKUP_TIMEOUT = 60000;
const SEARCH_TTL = 10 * 60 * 1000;
const SEARCH_MAX = 32;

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
    duration: Number.isFinite(row.duration) ? row.duration : 0, thumbnailUrl: artwork || '',
  };
}

function createSoundCloud({ queue, bin, maxDuration, extractionTimeout }) {
  const cached = new Map();
  const searching = new Map();
  const resolving = new Map();

  async function ytDlp(args, timeout = LOOKUP_TIMEOUT) {
    try {
      const { stdout } = await run(bin, ['--ignore-config', '--no-plugin-dirs', '--no-warnings', '--no-playlist', ...args], {
        timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      });
      return stdout;
    } catch (err) {
      if (err.code === 'ENOENT') throw failure('no-yt-dlp', 'yt-dlp est nécessaire pour SoundCloud.');
      if (err.killed) throw failure('extract-timeout', 'Délai SoundCloud dépassé.');
      if (/HTTP Error 429|too many requests/i.test(err.stderr)) throw failure('rate-limited', 'SoundCloud limite les requêtes. Réessayez plus tard.');
      if (/HTTP Error 404|not available|unavailable|not found|private track|geo.restricted/i.test(err.stderr)) throw failure('notfound', 'Piste SoundCloud indisponible.');
      if (/ffmpeg not found/i.test(err.stderr)) throw failure('no-ffmpeg', 'ffmpeg est nécessaire pour la lecture DJ.');
      throw failure('extract', 'La requête SoundCloud a échoué.');
    }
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

  async function search(input) {
    const query = typeof input === 'string' ? input.trim() : '';
    if (!query || query.length > 200) throw failure('invalid-query', 'Saisissez une recherche de 1 à 200 caractères.');
    const old = cached.get(query);
    if (old) {
      cached.delete(query);
      if (old.until > Date.now()) {
        cached.set(query, old);
        return old.results;
      }
    }
    return singleFlight(searching, query, async () => {
      const data = JSON.parse(await ytDlp(['--flat-playlist', '-J', '--', 'scsearch20:' + query]));
      if (!Array.isArray(data.entries)) throw failure('extract', 'Réponse de recherche SoundCloud invalide.');
      const results = data.entries.slice(0, 20).map(normalize).filter(Boolean);
      if (cached.size === SEARCH_MAX) cached.delete(cached.keys().next().value);
      cached.set(query, { results, until: Date.now() + SEARCH_TTL });
      return results;
    });
  }

  async function resolve(input) {
    const url = trackUrl(input);
    if (!url) throw failure('invalid-track', 'Collez un lien de piste soundcloud.com ou un identifiant numérique.');
    return singleFlight(resolving, url, async () => (await readTrack(url)).track);
  }

  // Appelé depuis la file partagée ; ne pas remettre les métadonnées en file.
  async function extract(id, file) {
    const url = trackUrl(id);
    const { track, row } = await readTrack(url);
    if (track.id !== id) throw failure('notfound', 'Piste SoundCloud introuvable.');
    const formats = (row.formats || []).filter(f => f && f.url && f.acodec !== 'none' && f.vcodec === 'none' && !f.has_drm);
    if (!formats.length) throw failure('notfound', 'Aucun flux audio SoundCloud disponible.');
    if (formats.every(f => /preview/i.test(f.format_id) || /preview/i.test(f.format_note))) {
      throw failure('preview-only', 'SoundCloud ne fournit qu’un extrait pour cette piste.');
    }
    if (track.duration <= 0) throw failure('live-not-supported', 'Durée de la piste SoundCloud inconnue.');
    if (track.duration > maxDuration()) throw failure('track-too-long', 'Piste SoundCloud trop longue pour le mode DJ.');

    const dir = await fs.mkdtemp(path.join(path.dirname(file), '.sc-'));
    const output = path.join(dir, 'track.mp3');
    try {
      await ytDlp(['-f', 'bestaudio[format_id!*=preview][format_note!*=?preview]', '-x', '--audio-format', 'mp3',
        '--audio-quality', '5', '-o', path.join(dir, 'track.%(ext)s'), '--', url], extractionTimeout());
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
      if (duration > maxDuration()) throw failure('track-too-long', 'Piste SoundCloud trop longue pour le mode DJ.');
      if (track.duration >= 60 && duration < 0.9 * track.duration) throw failure('truncated-audio', 'Audio SoundCloud tronqué.');
      await fs.rename(output, file);
      return file;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return { search, resolve, extract };
}

module.exports = { createSoundCloud, RE_SOUND_CLOUD_ID: ID };
