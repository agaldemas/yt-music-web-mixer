/* English summary: Detect the track structure of a compilation (YouTube chapters, else description timestamps). */
/* server/youtube-chapters.js — Structure d'une compilation (pistes + bornes)
 *
 * Deux sources, dans cet ordre :
 *   1. `chapters[]` de `yt-dlp -J` : la structure déclarée par le créateur
 *      (source 'yt-chapters'). C'est la vérité quand elle existe.
 *   2. La description : des horodatages écrits à la main, dans l'un ou l'autre
 *      ordre (« 01 Titre 0:00 » ou « 0:00 Titre ») — source 'description'.
 *
 * Aucune fusion des deux : une divergence reste visible (`source`, `warnings`),
 * le client n'affiche jamais un mélange silencieux. Aucune track inventée : une
 * description sans liste exploitable rend `tracks: []` avec HTTP 200.
 *
 * Cache mémoire {ok, data|message, fetchedAt} : 24 h en succès, 30 min en échec,
 * même politique que youtube-description.js (un survol ne relance pas yt-dlp).
 */

'use strict';

const fs = require('fs');
const { execFile } = require('child_process');
const Id3Write = require('../js/id3-write');
const { readId3Comments } = require('./media');
const {
  YTDLP_BIN, YTDLP_COOKIES_BROWSER, RE_ANTIBOT,
  CHAPTERS_MAX, CHAPTERS_OK_TTL_MS, CHAPTERS_ERR_TTL_MS, CHAPTERS_TIMEOUT_MS,
} = require('./config');
const { readMetaCache } = require('./youtube-meta');
const { fetchVideoDescription } = require('./youtube-description');

const chaptersCache = new Map();
// Dédup + sérialisation : un seul yt-dlp chapitres à la fois (même motif que
// `descFetching`/`descQueue` dans youtube-description.js).
const chaptersFetching = new Map();
let chaptersQueue = Promise.resolve();

function readChaptersCache(videoId) {
  const cached = chaptersCache.get(videoId);
  const ttl = cached && cached.ok ? CHAPTERS_OK_TTL_MS : CHAPTERS_ERR_TTL_MS;
  return cached && Date.now() - cached.fetchedAt < ttl ? cached : null;
}

// ===== Source « fichier » : les frames CHAP du MP3 =====
// Un MP3 de compilation porte déjà sa structure quand yt-dlp a embarqué les
// chapitres (`--embed-metadata` le fait) ou quand l'utilisateur a écrit ses
// propres frames. C'est la vérité du fichier : lisible hors ligne, sans yt-dlp,
// et c'est elle qu'on affiche quand on charge le fichier local.

const FILE_HEAD_BYTES = 4 * 1024 * 1024;

// Lit les CHAP d'un fichier (4 Mio de tête suffisent : la pochette et les tags
// tiennent tous dans cette fenêtre) et les normalise comme le reste.
function readFileChapters(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const stat = fs.fstatSync(fd);
      const size = Math.min(stat.size, FILE_HEAD_BYTES);
      const head = Buffer.alloc(size);
      const read = fs.readSync(fd, head, 0, size, 0);
      const buf = head.subarray(0, read);
      if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return [];
      const raw = Id3Write.readChapters(new Uint8Array(buf));
      const tracks = [];
      for (const chapter of raw) {
        const start = Number(chapter.start);
        const end = Number(chapter.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const numbered = splitNumbering(stripTimestampPrefix(chapter.title));
        const named = splitArtist(numbered.label);
        tracks.push({
          index: numbered.index || tracks.length + 1,
          start,
          end,
          dur: end - start,
          label: named.title,
          title: named.title,
          artist: named.artist,
        });
        if (tracks.length >= CHAPTERS_MAX) break;
      }
      return tracks;
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return [];
  }
}

// Id YouTube porté par les tags d'un MP3 local : nos fichiers du cache portent
// le commentaire YTWM, les fichiers exportés du web l'URL d'origine (`purl` ou
// commentaire). Les 512 Kio de tête suffisent : le tag ID3 est en tête.
const YT_URL_IN_TEXT = /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{6,15})/;

function readFileYouTubeId(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    let buf;
    try {
      const size = Math.min(fs.fstatSync(fd).size, 512 * 1024);
      buf = Buffer.alloc(size);
      const read = fs.readSync(fd, buf, 0, size, 0);
      buf = buf.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
    const rows = readId3Comments(buf);
    for (const row of rows) {
      if (row.ytwm && /^[A-Za-z0-9_-]{6,15}$/.test(String(row.ytwm.id || ''))) return String(row.ytwm.id);
    }
    for (const row of rows) {
      const match = YT_URL_IN_TEXT.exec(String(row.text || ''));
      if (match) return match[1];
    }
  } catch (_) { /* fichier illisible : aucun identifiant */ }
  return '';
}

// Écrit la structure dans le MP3 s'il ne la porte pas déjà. Idempotent : deux
// appels de suite ne réécrivent pas le fichier, et une structure normalisée
// remplace une structure brute qui ne diffère que par la numérotation.
function embedFileChapters(filePath, tracks, options) {
  if (!Array.isArray(tracks) || tracks.length < 2) return false;
  const existing = readFileChapters(filePath);
  const same = existing.length === tracks.length && existing.every((track, i) => (
    Math.abs(Number(track.start) - Number(tracks[i].start)) < 1
    && Math.abs(Number(track.end) - Number(tracks[i].end)) < 1
    && String(track.title) === String(tracks[i].title || tracks[i].label || '')
  ));
  if (same) return false;
  const stamped = Id3Write.chapters(fs.readFileSync(filePath), tracks,
    { topLevelTitle: (options && options.topLevelTitle) || '' });
  const tmp = filePath + '.chapters.tmp';
  fs.writeFileSync(tmp, stamped);
  fs.renameSync(tmp, filePath);
  return true;
}

// « 1:02:58 » / « 19:08 » → secondes. `null` si le jeton n'est pas un temps.
function stampToSeconds(token) {
  const parts = String(token || '').split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  // Minutes et secondes sur deux chiffres (« 0:07 », « 1:02:58 ») : « 1:2 »
  // n'est pas un horodatage, c'est un nombre ou une coquille.
  if (!/^\d{1,3}$/.test(parts[0])) return null;
  if (!parts.slice(1).every((part) => /^\d{2}$/.test(part))) return null;
  const nums = parts.map(Number);
  const seconds = parts.length === 3
    ? nums[0] * 3600 + nums[1] * 60 + nums[2]
    : nums[0] * 60 + nums[1];
  return Number.isFinite(seconds) ? seconds : null;
}

// Préfixe d'horodatage laissé dans un titre de chapitre (« [45:14-49:37] X »,
// « 49:37] X ») : yt-dlp recopie parfois le libellé de la description tel quel,
// avec le crochet coupé. Retiré avant toute autre normalisation.
function stripTimestampPrefix(label) {
  return String(label || '')
    .replace(/^\[?\s*\d{1,3}:\d{2}(?::\d{2})?(?:\s*[-–—]\s*\d{1,3}:\d{2}(?::\d{2})?)?\s*\]?\s*[-–—]?\s*/, '')
    .trim();
}

// Numérotation de tête (« 01 », « 7. », « (3) ») : retirée du libellé, gardée
// comme `index` interne — jamais affichée.
function splitNumbering(label) {
  const match = /^\(?(\d{1,3})[.)\s-]+/.exec(label);
  if (!match) return { index: 0, label: label.trim() };
  return { index: Number(match[1]) || 0, label: label.slice(match[0].length).trim() };
}

// « Artist - Title », « Artist – Title », « Artist: Title » : l'artiste n'est
// retenu que si les deux côtés sont non vides. Sinon il reste vide — on
// n'invente jamais un interprète sur une compilation d'un seul groupe.
function splitArtist(label) {
  const match = /^(.{2,}?)\s*[-–—:]\s+(.{2,})$/.exec(label);
  if (!match) return { artist: '', title: label.trim() };
  return { artist: match[1].trim(), title: match[2].trim() };
}

function normalizeTrack(raw, index, durationSec) {
  const start = Number(raw && raw.start);
  const dur = Number(raw && raw.dur);
  let end = Number(raw && raw.end);
  if (!Number.isFinite(end) && Number.isFinite(start) && Number.isFinite(dur) && dur > 0) end = start + dur;
  if (!Number.isFinite(start) || start < 0) return null;
  if (!Number.isFinite(end) || end <= start) return null;
  const label = String((raw && (raw.title || raw.label)) || '').trim();
  return {
    index: Number.isInteger(raw && raw.index) && raw.index > 0 ? raw.index : index + 1,
    start: start,
    end: end,
    dur: end - start,
    label: label,
    title: String((raw && raw.title) || label).trim(),
    artist: String((raw && raw.artist) || '').trim(),
  };
}

// `chapters[]` de yt-dlp (start_time/end_time/title) → contrat de la route.
function buildTracksFromYtdlp(chapters, durationSec) {
  const tracks = [];
  const warnings = [];
  let previous = -1;
  (Array.isArray(chapters) ? chapters : []).forEach((chapter) => {
    if (tracks.length >= CHAPTERS_MAX) return;
    const start = Number(chapter && chapter.start_time);
    if (!Number.isFinite(start) || start < 0 || start <= previous) return;
    const numbered = splitNumbering(stripTimestampPrefix((chapter && chapter.title) || ''));
    const named = splitArtist(numbered.label);
    const track = normalizeTrack({
      index: numbered.index || tracks.length + 1,
      start: start,
      end: Number(chapter && chapter.end_time),
      title: named.title,
      artist: named.artist,
    }, tracks.length, durationSec);
    if (!track) return;
    previous = start;
    tracks.push(track);
  });
  if (tracks.length && durationSec > 0 && tracks[tracks.length - 1].end > durationSec + 5) {
    warnings.push('end-beyond-duration');
  }
  return { tracks, warnings };
}

// Entrées en crochets, la forme la plus courante sur les compilations :
//   [00:00-05:10] Vandal - Fatty Fatty
//   [00:00] Intro
// Accepte plusieurs entrées collées sur la même ligne (description compactée par
// certains outils) : le libellé s'arrête au crochet suivant. La borne de fin
// explicite est conservée quand elle est fournie.
const BRACKET_MARK = /\[\s*(\d{1,3}:\d{2}(?::\d{2})?)\s*(?:[-–—]\s*(\d{1,3}:\d{2}(?::\d{2})?))?\s*\]/g;

function bracketEntries(description) {
  const text = String(description || '');
  const marks = [];
  BRACKET_MARK.lastIndex = 0;
  let match = BRACKET_MARK.exec(text);
  while (match) {
    const start = stampToSeconds(match[1]);
    const end = match[2] ? stampToSeconds(match[2]) : null;
    if (start !== null) {
      marks.push({ start, end, index: match.index, after: match.index + match[0].length });
    }
    match = BRACKET_MARK.exec(text);
  }
  if (marks.length < 3) return [];
  const entries = [];
  for (let i = 0; i < marks.length; i += 1) {
    const next = i + 1 < marks.length ? marks[i + 1].index : text.length;
    // Le libellé ne déborde jamais la ligne de son marqueur.
    let label = text.slice(marks[i].after, next).split(/\r?\n/)[0].trim();
    label = label.replace(/^[-–—|.:\s]+/, '').replace(/[-–—|.:\s]+$/, '').trim();
    if (!label) continue;
    entries.push({ start: marks[i].start, end: marks[i].end, label: label });
  }
  return entries;
}

// Lignes horodatées simples : chaque ligne retenue porte exactement un
// horodatage ; le libellé est pris du côté non vide (titre puis temps, ou
// temps puis titre), et du côté le plus long quand les deux sont remplis.
function lineEntries(description) {
  const lines = String(description || '').split(/\r?\n/);
  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.length > 120) continue;
    const stamps = line.match(/\b\d{1,3}:\d{2}(?::\d{2})?\b/g);
    if (!stamps || stamps.length !== 1) continue;
    const stamp = stamps[0];
    const at = line.indexOf(stamp);
    const before = line.slice(0, at).replace(/[-–—|,;:]+$/, '').trim();
    const after = line.slice(at + stamp.length).replace(/^[-–—|,;:]+/, '').trim();
    // Un chiffre collé au titre n'est pas un libellé (« 12 » tout seul).
    const pick = before.length === after.length ? (before || after)
      : (before.length > after.length ? before : after);
    if (pick.replace(/[^\p{L}\p{N}]/gu, '').length < 2) continue;
    const seconds = stampToSeconds(stamp);
    if (seconds === null) continue;
    found.push({ start: seconds, label: pick });
  }
  return found;
}

// Parseur de description (pur, testé) : crochets d'abord, lignes simples
// ensuite. Rien d'inventé : moins de trois entrées valides = aucune structure.
function parseDescriptionChapters(description, durationSec) {
  const warnings = [];
  let found = bracketEntries(description);
  if (found.length < 3) found = lineEntries(description);

  if (found.length < 3) {
    if (found.length) warnings.push('too-few');
    return { tracks: [], warnings };
  }

  const ordered = [];
  let previous = -1;
  for (const row of found) {
    if (row.start <= previous) {
      warnings.push('not-monotonic');
      continue;
    }
    if (durationSec > 0 && row.start > durationSec + 5) {
      warnings.push('stamp-beyond-duration');
      continue;
    }
    previous = row.start;
    ordered.push(row);
  }
  if (ordered.length < 3) return { tracks: [], warnings: warnings.concat('too-few') };

  const tracks = [];
  for (let i = 0; i < ordered.length && tracks.length < CHAPTERS_MAX; i += 1) {
    const row = ordered[i];
    const next = ordered[i + 1];
    const numbered = splitNumbering(stripTimestampPrefix(row.label));
    const named = splitArtist(numbered.label);
    // Une borne de fin explicite (« [00:00-05:10] ») fait foi ; sinon la fin
    // est le début de l'entrée suivante, et la dernière va jusqu'à la durée.
    const explicitEnd = Number.isFinite(Number(row.end)) && Number(row.end) > row.start ? Number(row.end) : null;
    const track = normalizeTrack({
      index: numbered.index || tracks.length + 1,
      start: row.start,
      end: explicitEnd || (next ? next.start : (durationSec > row.start ? durationSec : row.start + 1)),
      title: named.title,
      artist: named.artist,
    }, tracks.length, durationSec);
    if (track) tracks.push(track);
  }
  return { tracks, warnings };
}

function probeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Un seul `yt-dlp -J --skip-download` : `chapters` n'est présent que si le
// créateur a déclaré ses chapitres.
function runYtdlpChapters(videoId) {
  return new Promise((resolve, reject) => {
    const args = ['-J', '--skip-download', '--no-warnings', '--no-playlist', '--no-cache-dir'];
    if (YTDLP_COOKIES_BROWSER && YTDLP_COOKIES_BROWSER !== 'none') {
      args.push('--cookies-from-browser', YTDLP_COOKIES_BROWSER);
    }
    args.push('https://www.youtube.com/watch?v=' + encodeURIComponent(videoId));
    execFile(YTDLP_BIN, args, { maxBuffer: 16 * 1024 * 1024, timeout: CHAPTERS_TIMEOUT_MS }, (err, stdout, stderr) => {
      const combined = String(stderr || '') + '\n' + String(stdout || '');
      if (RE_ANTIBOT.test(combined)) return reject(probeError('antibot', 'YouTube exige une vérification anti-bot.'));
      if (err) {
        // Une vidéo sans chapitres reste parfaitement normale : l'appelant
        // retombe sur la description, ce n'est pas une erreur de la route.
        return reject(probeError('extract', 'yt-dlp chapitres a échoué.'));
      }
      try {
        resolve(JSON.parse(String(stdout || '{}')));
      } catch (_) {
        reject(probeError('parse', 'JSON yt-dlp illisible.'));
      }
    });
  });
}

async function runAnalyze(videoId) {
  const meta = readMetaCache(videoId) || {};
  let info = null;
  let failure = null;
  try {
    info = await runYtdlpChapters(videoId);
  } catch (err) {
    failure = err;
  }

  const durationSec = Number(info && info.duration) || Number(meta.duration) || 0;
  const warnings = [];
  let tracks = [];
  let source = 'none';

  if (info && Array.isArray(info.chapters) && info.chapters.length > 1) {
    const built = buildTracksFromYtdlp(info.chapters, durationSec);
    if (built.tracks.length > 1) {
      tracks = built.tracks;
      source = 'yt-chapters';
    }
    warnings.push(...built.warnings);
  }

  if (!tracks.length) {
    let description = typeof meta.description === 'string' ? meta.description : '';
    if (!description) {
      try { description = await fetchVideoDescription(videoId); } catch (_) { description = ''; }
    }
    const parsed = parseDescriptionChapters(description, durationSec);
    warnings.push(...parsed.warnings);
    if (parsed.tracks.length > 1) {
      tracks = parsed.tracks;
      source = 'description';
    } else if (failure) {
      warnings.push('ytdlp:' + failure.code);
    }
  }

  if (!tracks.length && failure && failure.code === 'antibot') {
    const error = probeError('antibot', 'YouTube exige une vérification anti-bot.');
    chaptersCache.set(videoId, { ok: false, message: error.message, code: 'antibot', fetchedAt: Date.now() });
    throw error;
  }

  const data = { id: videoId, durationSec, source, tracks, warnings };
  chaptersCache.set(videoId, { ok: true, data, fetchedAt: Date.now() });
  return data;
}

// Analyse dédupliquée et sérialisée (une extraction à la fois).
function analyzeChapters(videoId) {
  const cached = readChaptersCache(videoId);
  if (cached) {
    if (!cached.ok) {
      const error = probeError(cached.code || 'extract', cached.message || 'Chapitres indisponibles.');
      return Promise.reject(error);
    }
    return Promise.resolve(cached.data);
  }
  if (chaptersFetching.has(videoId)) return chaptersFetching.get(videoId);
  const task = chaptersQueue.then(() => runAnalyze(videoId));
  chaptersQueue = task.catch(() => {});
  chaptersFetching.set(videoId, task);
  task.finally(() => chaptersFetching.delete(videoId)).catch(() => {});
  return task;
}

module.exports = {
  readChaptersCache,
  readFileChapters,
  readFileYouTubeId,
  embedFileChapters,
  stampToSeconds,
  stripTimestampPrefix,
  splitNumbering,
  splitArtist,
  parseDescriptionChapters,
  buildTracksFromYtdlp,
  runYtdlpChapters,
  analyzeChapters,
  chaptersFetching,
};
