/* English summary: Generate local Shazam signatures and retrieve track metadata. */
'use strict';

const fs = require('fs');
const { execFile } = require('child_process');
const { randomUUID } = require('crypto');
const { recognizeBytes: shazamRecognizeBytes } = require('shazamio-core');
const os = require('os');
const media = require('./media');

const SHAZAM_URL = 'https://amp.shazam.com/discovery/v5/en/US/iphone/-/tag/';
const ACOUSTID_LOOKUP_URL = 'https://api.acoustid.org/v2/lookup';
const MUSICBRAINZ_URL = 'https://musicbrainz.org/ws/2/recording/';
const COVERART_URL = 'https://coverartarchive.org/release/';
// MusicBrainz asks for a identifying agent; the version comes from package.json
// so the header never claims a version the app is not running.
const APP_VERSION = require('../package.json').version;
const MUSICBRAINZ_USER_AGENT = `YTMusicWebMixer/${APP_VERSION} (https://github.com/agaldemas/yt-music-web-mixer)`;
const SHAZAM_IMAGE_HOST_RE = /^is\d+-ssl\.mzstatic\.com$/i;
const SHAZAM_ID_RE = /^shazam-[A-Za-z0-9_-]{1,80}$/;
const MB_RECORDING_ID_RE = /^mb-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const MBID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FP_RE = /^[A-Za-z0-9,_-]+$/;
const MAX_FP_LENGTH = 20000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TRACK_CACHE = 64;
// Shazam n'accepte plus de signature courte : 8 s et 10 s renvoient
// `matches: []` (HTTP 200, pas d'erreur), 12 s reconnaît le morceau. Toute
// réduction de cette fenêtre casse l'identification sans message d'erreur.
const SIGNATURE_SECONDS = 12;
// Fenêtre réellement lue pour la signature quand elle ne démarre pas au début
// du fichier (intro silencieuse, identification depuis un deck en lecture).
const SIGNATURE_WINDOW_SEC = 12;
// AcoustID complète Shazam : au plus 3 correspondances supplémentaires.
const MAX_ACOUSTID_EXTRA = 3;
// Shazam n'exploite que les premières secondes : un gros fichier (mix WAV d'une
// heure) est lu en tête au lieu d'être chargé entier en mémoire.
const MAX_SAMPLE_BYTES = 16 * 1024 * 1024;

function execFileAsync(bin, args, execOptions, execute) {
  return new Promise((resolve, reject) => {
    execute(bin, args, execOptions, (error, stdout, stderr) => {
      if (error) return reject(error);
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function parseFpcalcOutput(stdout) {
  const output = String(stdout || '');
  const durationMatch = /^DURATION=(\d+(?:\.\d+)?)/m.exec(output);
  const fingerprintMatch = /^FINGERPRINT=([A-Za-z0-9,_-]+)$/m.exec(output);
  if (!durationMatch || !fingerprintMatch) throw new Error('Sortie fpcalc invalide.');
  const duration = Number(durationMatch[1]);
  const fingerprint = fingerprintMatch[1];
  if (!Number.isFinite(duration) || duration <= 0 || !FP_RE.test(fingerprint) || fingerprint.length > MAX_FP_LENGTH) {
    throw new Error('Empreinte Chromaprint invalide.');
  }
  return { duration: Math.round(duration), fingerprint };
}

function normalizeAcoustIdMatches(payload) {
  if (!payload || payload.status !== 'ok' || !Array.isArray(payload.results)) {
    const error = new Error('Réponse AcoustID invalide.');
    error.code = 'acoustid-response';
    throw error;
  }
  const matches = new Map();
  for (const result of payload.results) {
    const score = Number(result && result.score);
    if (!Number.isFinite(score) || score < 0 || !Array.isArray(result.recordings)) continue;
    for (const recording of result.recordings) {
      if (!recording || !MBID_RE.test(String(recording.id || ''))) continue;
      const artists = Array.isArray(recording.artists) ? recording.artists : [];
      const artist = artists.map((item) => String(item && (item.name || (item.artist && item.artist.name)) || '').trim())
        .filter(Boolean).join(', ');
      const release = Array.isArray(recording.releases) ? recording.releases[0] : null;
      const id = 'mb-' + String(recording.id);
      const candidate = {
        recordingId: id,
        title: String(recording.title || ''),
        artist,
        album: String(release && release.title || ''),
        date: String((release && release.date) || recording.first_release_date || ''),
        score: Math.min(1, score),
        provider: 'AcoustID',
      };
      const existing = matches.get(id);
      if (!existing || candidate.score > existing.score) matches.set(id, candidate);
    }
  }
  return Array.from(matches.values()).sort((a, b) => b.score - a.score).slice(0, 8);
}

// Clé de comparaison « même morceau » : titre et artiste sans accents ni
// ponctuation. Sert uniquement à reconnaître la même piste vue par deux
// fournisseurs — jamais à masquer une correspondance différente.
function recordingKey(entry) {
  const clean = (value) => String(value || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return clean(entry && entry.title) + '|' + clean(entry && entry.artist);
}

// Croisement Shazam ↔ AcoustID : une correspondance identique ne produit pas de
// doublon, elle est marquée `confirmedBy` ; les autres sont ajoutées à la suite.
function mergeAcoustIdMatches(primary, secondary) {
  const out = (primary || []).map((entry) => Object.assign({}, entry));
  const extra = [];
  (secondary || []).forEach((candidate) => {
    const key = recordingKey(candidate);
    const twin = out.find((entry) => recordingKey(entry) === key);
    if (twin) {
      if (!twin.confirmedBy) {
        twin.confirmedBy = candidate.provider || 'AcoustID';
        if (Number.isFinite(Number(candidate.score))) twin.confirmScore = Number(candidate.score);
      }
      return;
    }
    // Deux entrées AcoustID peuvent décrire la même piste (accent sur un nom,
    // orthographe voisine) : la clé normalisée les réunit, le meilleur score
    // gagne. L'ambiguïté réelle (titre ou crédits différents) reste visible.
    const twinExtra = extra.find((entry) => recordingKey(entry) === key);
    if (twinExtra) {
      if (Number(candidate.score) > Number(twinExtra.score)) Object.assign(twinExtra, candidate);
      return;
    }
    extra.push(Object.assign({}, candidate));
  });
  return { matches: out.concat(extra.slice(0, MAX_ACOUSTID_EXTRA)), added: extra.slice(0, MAX_ACOUSTID_EXTRA).length };
}

function normalizeTrack(track, match) {
  const metadata = (Array.isArray(track.sections) ? track.sections : [])
    .reduce((all, section) => all.concat(Array.isArray(section.metadata) ? section.metadata : []), []);
  function getMetadata(title) {
    const item = metadata.find((entry) => String(entry && entry.title || '').toLowerCase() === title.toLowerCase());
    return String(item && item.text || '');
  }
  const key = String(track.key || match && match.id || '');
  if (!key || !/^[A-Za-z0-9_-]{1,80}$/.test(key)) return null;
  return {
    recordingId: 'shazam-' + key,
    title: String(track.title || ''),
    artist: String(track.subtitle || ''),
    album: getMetadata('Album'),
    date: getMetadata('Released'),
    genre: String(track.genres && track.genres.primary || ''),
    track: getMetadata('Track'),
    artworkUrl: String(track.images && (track.images.coverarthq || track.images.coverart) || ''),
  };
}


function createMusicRecognition(options) {
  options = options || {};
  const fetchImpl = options.fetch || global.fetch;
  const recognizeBytes = options.recognizeBytes || shazamRecognizeBytes;
  const readFile = options.readFile || fs.readFileSync;
  // Lecture bornée pour l'empreinte Shazam : tout le fichier s'il est petit,
  // sinon ses MAX_SAMPLE_BYTES premiers octets (en-tête et début d'audio).
  const readSample = options.readSample || ((readFileOverride) => function sample(filePath) {
    if (readFileOverride) return readFileOverride(String(filePath));
    const size = fs.statSync(String(filePath)).size;
    if (size <= MAX_SAMPLE_BYTES) return fs.readFileSync(String(filePath));
    const fd = fs.openSync(String(filePath), 'r');
    try {
      const buffer = Buffer.alloc(MAX_SAMPLE_BYTES);
      const read = fs.readSync(fd, buffer, 0, MAX_SAMPLE_BYTES, 0);
      return buffer.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  })(options.readFile);
  const appKeyDefault = String(options.appKey ?? process.env.ACOUSTID_APP_KEY ?? '').trim();
  const userKeyDefault = String(options.userKey ?? process.env.ACOUSTID_USER_KEY ?? '').trim();
  const fpcalcBin = String(options.fpcalcBin ?? process.env.FPCALC_BIN ?? 'fpcalc').trim();
  const execute = options.execFile || execFile;
  // Découpe d'une fenêtre audio ; injectable pour les tests (aucun ffmpeg).
  const cutSegment = options.cutSegment || ((input, output, start, end) => media.cutAudioSegment(input, output, start, end));
  const fingerprintFileOverride = options.fingerprintFile;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 30000);
  const trackCache = new Map();
  const recordingCache = new Map();
  let recordingCacheBytes = 0;
  let musicBrainzTail = Promise.resolve();
  let lastMusicBrainzAt = 0;

  function status(appKey) {
    return {
      configured: typeof fetchImpl === 'function' && typeof recognizeBytes === 'function',
      acoustidFallbackAvailable: !!String(appKey || appKeyDefault).trim(),
    };
  }

  function cacheTrack(recording) {
    if (trackCache.has(recording.recordingId)) trackCache.delete(recording.recordingId);
    trackCache.set(recording.recordingId, { recording, artwork: null, artworkLoaded: false, expiresAt: Date.now() + 30 * 60 * 1000 });
    while (trackCache.size > MAX_TRACK_CACHE) trackCache.delete(trackCache.keys().next().value);
  }

  async function lookup(signature) {
    if (!signature || typeof signature.uri !== 'string' || !signature.uri.startsWith('data:audio/vnd.shazam.sig;base64,')
        || !Number.isFinite(Number(signature.samplems)) || Number(signature.samplems) <= 0) {
      const error = new Error('Signature Shazam invalide.');
      error.code = 'shazam-signature';
      throw error;
    }
    const url = new URL(SHAZAM_URL + randomUUID() + '/' + randomUUID());
    for (const [key, value] of Object.entries({
      sync: 'true', webv3: 'true', sampling: 'true', connected: '',
      shazamapiversion: 'v3', sharehub: 'true', video: 'v3',
    })) url.searchParams.append(key, value);
    const response = await fetchWithTimeout(fetchImpl, url.toString(), {
      method: 'POST',
      headers: {
        'X-Shazam-Platform': 'IPHONE',
        'X-Shazam-AppVersion': '14.1.0',
        Accept: '*/*',
        'Content-Type': 'application/json',
        'Accept-Language': 'en',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      },
      body: JSON.stringify({
        timezone: 'Europe/Paris',
        signature: { uri: signature.uri, samplems: Math.round(Number(signature.samplems)) },
        timestamp: Date.now(),
        context: {},
        geolocation: {},
      }),
    }, timeoutMs);
    if (!response.ok) {
      const error = new Error('Shazam a refusé la recherche (HTTP ' + response.status + ').');
      error.code = response.status === 429 ? 'shazam-rate-limited' : 'shazam-http';
      throw error;
    }
    let payload;
    try { payload = await response.json(); } catch (_) {
      const error = new Error('Réponse Shazam illisible.');
      error.code = 'shazam-response';
      throw error;
    }
    if (!payload || !Array.isArray(payload.matches)) {
      const error = new Error('Réponse Shazam incomplète.');
      error.code = 'shazam-response';
      throw error;
    }
    if (!payload.matches.length || !payload.track) return [];
    const recording = normalizeTrack(payload.track, payload.matches[0]);
    if (!recording || !recording.title || !recording.artist) return [];
    cacheTrack(recording);
    return [{
      recordingId: recording.recordingId,
      title: recording.title,
      artist: recording.artist,
      album: recording.album,
      date: recording.date,
      genre: recording.genre,
      track: recording.track,
      provider: 'Shazam',
    }];
  }

  // Échantillon envoyé à Shazam. Quand la signature doit être prise ailleurs
  // qu'au tout début (intro silencieuse, lecture en cours), ffmpeg découpe une
  // fenêtre de SIGNATURE_WINDOW_SEC secondes à partir de `startSec` ; sinon on
  // lit la tête du fichier comme avant. Toute erreur retombe sur la tête :
  // l'identification ne doit jamais échouer à cause de la découpe.
  async function signatureSample(filePath, startSec) {
    const from = Math.max(0, Number(startSec) || 0);
    if (from >= 0.5) {
      const temp = os.tmpdir() + '/ytwm-signature-' + randomUUID() + '.mp3';
      try {
        await cutSegment(filePath, temp, from, from + SIGNATURE_WINDOW_SEC);
        const window = fs.readFileSync(temp);
        if (window.length) return { bytes: window, startSec: from };
      } catch (_) { /* repli tête de fichier */ } finally {
        try { fs.unlinkSync(temp); } catch (_) { /* déjà supprimé */ }
      }
    }
    return { bytes: readSample(String(filePath)), startSec: 0 };
  }

  async function fingerprintFile(filePath) {
    if (typeof fingerprintFileOverride === 'function') return fingerprintFileOverride(filePath);
    try {
      const result = await execFileAsync(fpcalcBin, [String(filePath)], {
        timeout: timeoutMs, maxBuffer: 1024 * 1024,
      }, execute);
      return parseFpcalcOutput(result.stdout);
    } catch (error) {
      const wrapped = new Error(error && error.code === 'ENOENT' ? 'fpcalc introuvable.' : 'Calcul Chromaprint impossible.');
      wrapped.code = error && error.code === 'ENOENT' ? 'fpcalc-missing' : 'fpcalc-failed';
      throw wrapped;
    }
  }

  async function lookupAcoustId(fingerprint, suppliedAppKey, suppliedUserKey) {
    const appKey = String(suppliedAppKey || appKeyDefault).trim();
    if (!appKey) {
      const error = new Error('Clé d’application AcoustID absente.');
      error.code = 'acoustid-app-key-required';
      throw error;
    }
    if (!fingerprint || !Number.isFinite(Number(fingerprint.duration)) || Number(fingerprint.duration) <= 0
        || !FP_RE.test(String(fingerprint.fingerprint || '')) || String(fingerprint.fingerprint).length > MAX_FP_LENGTH) {
      const error = new Error('Empreinte Chromaprint invalide.');
      error.code = 'fingerprint-invalid';
      throw error;
    }
    const form = new URLSearchParams({
      format: 'json',
      duration: String(Math.round(Number(fingerprint.duration))),
      fingerprint: String(fingerprint.fingerprint),
      meta: 'recordings releases tracks',
    });
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Acoustid-App-Key': appKey,
    };
    const userKey = String(suppliedUserKey || userKeyDefault).trim();
    if (userKey) headers['Acoustid-User-Key'] = userKey;
    const response = await fetchWithTimeout(fetchImpl, ACOUSTID_LOOKUP_URL, {
      method: 'POST', headers, body: form.toString(),
    }, timeoutMs);
    let payload = null;
    try { payload = await response.json(); } catch (_) {}
    if (!response.ok || (payload && payload.status === 'error')) {
      const errorCode = payload && payload.error && Number(payload.error.code);
      const rateLimited = response.status === 429 || errorCode === 14;
      const userKeyRequired = errorCode === 21;
      const error = new Error(rateLimited ? 'Quota AcoustID atteint.' : userKeyRequired
        ? 'AcoustID exige une clé personnelle pour cette recherche.'
        : 'AcoustID a refusé la recherche. Vérifiez les clés configurées.');
      error.code = rateLimited ? 'acoustid-rate-limited' : userKeyRequired ? 'acoustid-user-key-required'
        : response.status === 400 ? 'acoustid-app-key-invalid' : 'acoustid-http';
      throw error;
    }
    return normalizeAcoustIdMatches(payload);
  }

  async function fetchImage(url, allowedHost) {
    const response = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: { Accept: 'image/jpeg, image/png, image/webp' },
    }, timeoutMs);
    if (!response.ok) return null;
    const finalUrl = response.url ? new URL(response.url) : new URL(url);
    if (allowedHost && !allowedHost(finalUrl)) return null;
    const mimeType = String(response.headers && response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) return null;
    const length = Number(response.headers && response.headers.get('content-length')) || 0;
    if (length > MAX_IMAGE_BYTES) return null;
    const data = Buffer.from(await response.arrayBuffer());
    return data.length && data.length <= MAX_IMAGE_BYTES ? { mimeType, data } : null;
  }

  async function fetchArtwork(artworkUrl) {
    let url;
    try { url = new URL(String(artworkUrl || '')); } catch (_) { return null; }
    if (url.protocol !== 'https:' || !SHAZAM_IMAGE_HOST_RE.test(url.hostname)) return null;
    try { return await fetchImage(url.toString(), (finalUrl) => finalUrl.protocol === 'https:' && SHAZAM_IMAGE_HOST_RE.test(finalUrl.hostname)); }
    catch (_) { return null; }
  }

  async function fetchCoverArt(releaseId) {
    if (!MBID_RE.test(String(releaseId || ''))) return null;
    try {
      const url = COVERART_URL + encodeURIComponent(releaseId) + '/front-500';
      return await fetchImage(url, (finalUrl) => finalUrl.protocol === 'https:'
        && (finalUrl.hostname === 'coverartarchive.org' || finalUrl.hostname === 'archive.org'
          || finalUrl.hostname.endsWith('.archive.org')));
    } catch (_) { return null; }
  }

  async function getMusicBrainzRecording(mbid) {
    const cached = recordingCache.get(mbid);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (cached) {
      recordingCache.delete(mbid);
      recordingCacheBytes -= cached.bytes;
    }
    const task = musicBrainzTail.then(async () => {
      const wait = Math.max(0, 1100 - (Date.now() - lastMusicBrainzAt));
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      lastMusicBrainzAt = Date.now();
      const url = MUSICBRAINZ_URL + encodeURIComponent(mbid) + '?inc=artist-credits+releases+genres+tags&fmt=json';
      const response = await fetchWithTimeout(fetchImpl, url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': MUSICBRAINZ_USER_AGENT },
      }, timeoutMs);
      if (!response.ok) {
        const error = new Error('MusicBrainz indisponible (HTTP ' + response.status + ').');
        error.code = response.status === 503 ? 'musicbrainz-rate-limited' : 'musicbrainz-http';
        throw error;
      }
      let data;
      try { data = await response.json(); } catch (_) {
        const error = new Error('Réponse MusicBrainz illisible.');
        error.code = 'musicbrainz-response';
        throw error;
      }
      const credits = Array.isArray(data['artist-credit']) ? data['artist-credit'] : [];
      const artist = credits.map((credit) => typeof credit === 'string' ? credit
        : String(credit.name || (credit.artist && credit.artist.name) || '') + String(credit.joinphrase || '')).join('').trim();
      const releases = Array.isArray(data.releases) ? data.releases : [];
      const release = releases[0] || {};
      const media = Array.isArray(release.media) ? release.media : [];
      const tracks = media.length && Array.isArray(media[0].tracks) ? media[0].tracks : [];
      const genres = Array.isArray(data.genres) ? data.genres : [];
      const tags = Array.isArray(data.tags) ? data.tags : [];
      return {
        recordingId: 'mb-' + mbid,
        title: String(data.title || ''),
        artist,
        album: String(release.title || ''),
        date: String(release.date || data['first-release-date'] || ''),
        genre: String((genres[0] && genres[0].name) || (tags[0] && tags[0].name) || ''),
        track: String((tracks[0] && tracks[0].number) || ''),
        releaseId: String(release.id || ''),
        artwork: release.id ? await fetchCoverArt(String(release.id)) : null,
      };
    });
    const cachedTask = task.then((value) => {
      const previous = recordingCache.get(mbid);
      if (previous) recordingCacheBytes -= previous.bytes;
      const bytes = value.artwork ? value.artwork.data.length : 0;
      recordingCache.set(mbid, { value, bytes, expiresAt: Date.now() + 5 * 60 * 1000 });
      recordingCacheBytes += bytes;
      while (recordingCache.size > MAX_TRACK_CACHE || recordingCacheBytes > 16 * 1024 * 1024) {
        const oldest = recordingCache.keys().next().value;
        const removed = recordingCache.get(oldest);
        recordingCacheBytes -= removed ? removed.bytes : 0;
        recordingCache.delete(oldest);
      }
      return value;
    });
    musicBrainzTail = cachedTask.catch(() => {});
    return cachedTask;
  }

  async function getRecording(recordingId) {
    const id = String(recordingId || '');
    if (SHAZAM_ID_RE.test(id)) {
      const cached = trackCache.get(id);
      if (!cached || cached.expiresAt <= Date.now()) {
        if (cached) trackCache.delete(id);
        const error = new Error('La correspondance Shazam a expiré; relance l’identification.');
        error.code = 'shazam-match-expired';
        throw error;
      }
      if (!cached.artworkLoaded) {
        cached.artwork = await fetchArtwork(cached.recording.artworkUrl);
        cached.artworkLoaded = true;
      }
      return Object.assign({}, cached.recording, { artwork: cached.artwork, releaseId: '' });
    }
    const mbidMatch = MB_RECORDING_ID_RE.exec(id);
    if (mbidMatch) return getMusicBrainzRecording(mbidMatch[1]);
    const error = new Error('Identifiant de correspondance invalide.');
    error.code = 'recognition-invalid-id';
    throw error;
  }

  // Identification complète : Shazam, puis AcoustID en contre-vérification
  // systématique (clé d'application requise). Retourne le détail de ce que
  // chaque fournisseur a apporté, en plus des correspondances.
  async function identify(filePath, suppliedAppKey, suppliedUserKey, options) {
    if (!status(suppliedAppKey).configured) {
      const error = new Error('Moteur de reconnaissance indisponible.');
      error.code = 'shazam-unavailable';
      throw error;
    }
    if (!filePath) throw new Error('Fichier audio absent.');
    const requestedStart = Math.max(0, Number(options && options.startSec) || 0);
    let sample;
    try { sample = await signatureSample(filePath, requestedStart); } catch (_) {
      const error = new Error('Lecture du fichier audio impossible.');
      error.code = 'audio-read-failed';
      throw error;
    }
    let signatures = [];
    let shazamError = null;
    let shazamMatches = [];
    try {
      signatures = recognizeBytes(new Uint8Array(sample.bytes), 0, SIGNATURE_SECONDS);
      if (!Array.isArray(signatures) || !signatures.length) {
        const error = new Error('Aucune signature exploitable n’a été trouvée.');
        error.code = 'shazam-signature';
        throw error;
      }
      shazamMatches = await lookup(signatures[0]);
    } catch (error) {
      shazamError = error;
    } finally {
      for (const signature of signatures) if (signature && typeof signature.free === 'function') signature.free();
    }

    const appKey = String(suppliedAppKey || appKeyDefault).trim();
    let matches = shazamMatches.slice();
    const acoustid = { checked: false, confirmed: false, added: 0 };
    if (appKey) {
      try {
        const fingerprint = await fingerprintFile(filePath);
        const candidates = await lookupAcoustId(fingerprint, appKey, suppliedUserKey);
        const merged = mergeAcoustIdMatches(matches, candidates);
        acoustid.checked = true;
        acoustid.added = merged.added;
        acoustid.confirmed = merged.matches.some((entry) => entry.confirmedBy);
        matches = merged.matches;
      } catch (_) {
        // Contre-vérification facultative : fpcalc absent, réseau ou quota.
      }
    }
    if (matches.length) return { matches, acoustid, startSec: sample.startSec };
    if (shazamError) throw shazamError;
    return { matches: [], acoustid, startSec: sample.startSec };
  }

  async function identifyFile(filePath, suppliedAppKey, suppliedUserKey, options) {
    const result = await identify(filePath, suppliedAppKey, suppliedUserKey, options);
    return result.matches;
  }

  return {
    status, lookup, lookupAcoustId, fingerprintFile, getRecording, identify, identifyFile,
    mergeAcoustIdMatches, recordingKey,
  };
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch indisponible.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, Object.assign({}, options, { signal: controller.signal }));
  } catch (error) {
    if (error && error.name === 'AbortError') {
      const timeoutError = new Error('Délai de reconnaissance dépassé.');
      timeoutError.code = 'recognition-timeout';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { createMusicRecognition, normalizeTrack, mergeAcoustIdMatches, recordingKey };
