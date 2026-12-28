/* English summary: Read the technical header of a local audio file (codec, bitrate, sample rate, tags). */
/* audio-info.js — fiche technique d'un fichier audio local
 *
 * Lit l'en-tête d'un MP3, FLAC, WAV, Ogg, M4A/MP4 (ou détecte WMA, AIFF, WebM)
 * et en extrait : conteneur, codec, débit, mode CBR/VBR, échantillonnage,
 * canaux, résolution, durée, taille, tags (ID3v2 pour les MP3, Vorbis pour les
 * FLAC) et présence d'une pochette.
 *
 * Les tags et la pochette passent par `ID3` (`js/id3.js`) : aucune seconde
 * implémentation du parseur ID3. La lecture du fichier suit trois sources :
 * dossier associé dans le navigateur (`FolderLibrary.resolve`), fichier servi
 * par le backend (`/api/library/file`, HTTP Range), et `{ kind: 'url', url }`
 * pour un MP3 déjà en cache (`/api/audio/:id`) — le serveur embarqué de
 * l'application Android n'a pas de route de fiche technique.
 *
 * Aucune dépendance, aucun appel réseau obligatoire : un fichier dont le
 * conteneur n'est pas reconnu reste décrit par sa taille et son extension.
 */
(function () {
  'use strict';

  var HEAD = 256 * 1024;        // en-tête suffisant pour tous les formats visés
  var MAX_TAG = 4 * 1024 * 1024; // borne dure quand le tag ID3 dépasse l'en-tête

  // Formats audio locaux acceptés par l'identification (lecture d'en-tête et
  // envoi au back-end) ; seul le MP3 accepte l'écriture de tags ID3.
  var AUDIO_EXTENSIONS = /\.(mp3|flac|wav|wave|ogg|oga|opus|m4a|mp4|aac|wma|aif|aiff|webm)$/i;

  // `window` n'existe pas côté serveur : les accès à l'hôte passent par ici,
  // le même parseur sert au navigateur et à la fiche du MP3 en cache.
  function host() { return typeof window !== 'undefined' ? window : null; }

  function isAudioFile(name) {
    return AUDIO_EXTENSIONS.test(String(name || ''));
  }

  // ---- outils binaires -------------------------------------------------
  function u32be(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
  function u32le(b, o) { return ((b[o + 3] << 24) >>> 0) + (b[o + 2] << 16) + (b[o + 1] << 8) + b[o]; }
  function u24be(b, o) { return (b[o] << 16) + (b[o + 1] << 8) + b[o + 2]; }
  function u16be(b, o) { return (b[o] << 8) + b[o + 1]; }
  function u16le(b, o) { return b[o] + (b[o + 1] << 8); }
  function text(b, start, end) {
    var out = '';
    for (var i = start; i < end && i < b.length; i++) out += String.fromCharCode(b[i]);
    return out;
  }
  function findBytes(b, needle, from) {
    var first = needle[0];
    for (var i = from || 0; i + needle.length <= b.length; i++) {
      if (b[i] !== first) continue;
      var hit = true;
      for (var j = 1; j < needle.length; j++) if (b[i + j] !== needle[j]) { hit = false; break; }
      if (hit) return i;
    }
    return -1;
  }
  function ascii(value) {
    var out = [];
    for (var i = 0; i < value.length; i++) out.push(value.charCodeAt(i) & 0xff);
    return out;
  }
  function round(value, digits) {
    if (!Number.isFinite(value) || value <= 0) return null;
    var factor = Math.pow(10, digits || 0);
    return Math.round(value * factor) / factor;
  }

  // ---- MP3 (MPEG audio) ------------------------------------------------
  var BITRATES = {
    '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  };
  var RATES = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

  function mpegFrame(b, from) {
    for (var i = Math.max(0, from); i + 4 <= b.length; i++) {
      if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
      var versionBits = (b[i + 1] >> 3) & 3;
      var layerBits = (b[i + 1] >> 1) & 3;
      if (versionBits === 1 || layerBits === 0) continue;
      var version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 25;
      var layer = 4 - layerBits;
      var bitrateIndex = (b[i + 2] >> 4) & 0x0f;
      var rateIndex = (b[i + 2] >> 2) & 3;
      if (!bitrateIndex || bitrateIndex === 15 || rateIndex === 3) continue;
      var table = BITRATES[(version === 1 ? '1' : '2') + '-' + layer];
      var bitrate = table && table[bitrateIndex];
      var sampleRate = RATES[version][rateIndex];
      if (!bitrate || !sampleRate) continue;
      var padding = (b[i + 2] >> 1) & 1;
      var channels = ((b[i + 3] >> 6) & 3) === 3 ? 1 : 2;
      var frameLength = Math.floor((layer === 1
        ? 12 * bitrate * 1000 / sampleRate
        : (layer === 3 && version !== 1 ? 72 : 144) * bitrate * 1000 / sampleRate) + padding);
      // Un vrai en-tête est suivi d'une autre synchro (ou de la fin du bloc).
      var next = i + frameLength;
      if (next + 1 < b.length && (b[next] !== 0xff || (b[next + 1] & 0xe0) !== 0xe0)) continue;
      return {
        offset: i, version: version, layer: layer, bitrate: bitrate, sampleRate: sampleRate,
        channels: channels, frameLength: frameLength,
        samplesPerFrame: layer === 1 ? 384 : (layer === 3 && version !== 1 ? 576 : 1152),
      };
    }
    return null;
  }

  // En-tête VBR (Xing/Info) posé dans le premier cadre.
  function vbrHeader(b, frame) {
    var sideInfo = frame.version === 1 ? (frame.channels === 1 ? 17 : 32) : (frame.channels === 1 ? 9 : 17);
    var start = frame.offset + 4 + sideInfo;
    var tag = text(b, start, start + 4);
    if (tag !== 'Xing' && tag !== 'Info') return null;
    var flags = u32be(b, start + 4);
    var frames = (flags & 1) ? u32be(b, start + 8) : 0;
    return { mode: tag === 'Xing' ? 'VBR' : 'CBR', frames: frames };
  }

  function mp3Info(b, size) {
    var id3 = host() && host().ID3;
    var tagLen = id3 && id3.tagLength ? id3.tagLength(b) : 0;
    var frame = mpegFrame(b, tagLen ? Math.min(tagLen, b.length) : 0);
    var info = {
      container: 'MP3',
      codec: frame ? 'MPEG-' + frame.version + ' Layer ' + ['', 'I', 'II', 'III'][frame.layer] : 'MPEG audio',
      bitrate: null, mode: null, sampleRate: null, channels: null, bitDepth: null, duration: null,
      tags: id3Summary(b),
    };
    if (!frame) return info;
    info.sampleRate = frame.sampleRate;
    info.channels = frame.channels;
    var vbr = vbrHeader(b, frame);
    var seconds = null;
    if (vbr) info.mode = vbr.mode;
    if (vbr && vbr.frames) seconds = vbr.frames * frame.samplesPerFrame / frame.sampleRate;
    if (!seconds && size > 0) {
      // CBR : débit de l'en-tête et taille du fichier donnent la durée.
      seconds = Math.max(0, size - tagLen) * 8 / (frame.bitrate * 1000);
      if (!info.mode) info.mode = 'CBR';
    }
    if (seconds) info.duration = round(seconds, 1);
    info.bitrate = info.mode === 'VBR' && seconds
      ? round(size * 8 / seconds / 1000, 0)
      : frame.bitrate;
    return info;
  }

  function id3Summary(b) {
    var tags = { version: '', size: 0, artwork: false, title: '', artist: '', album: '', date: '', genre: '', track: '', comments: [], userText: [], extra: [], ytwm: null };
    var id3 = host() && host().ID3;
    if (!id3) return tags;
    var length = id3.tagLength ? id3.tagLength(b) : 0;
    if (!length) return tags;
    tags.size = length;
    var parsed = id3.parseTag(b);
    tags.version = parsed ? 'ID3v2.' + parsed.version : 'ID3';
    var values = id3.metadata ? id3.metadata(b, '') : {};
    ['title', 'artist', 'album', 'date', 'genre', 'track'].forEach(function (key) {
      tags[key] = String(values[key] || '');
    });
    tags.comments = id3.comments ? id3.comments(b).filter(function (row) { return row.frame === 'COMM'; }) : [];
    tags.userText = id3.userTextFrames ? id3.userTextFrames(b) : [];
    tags.ytwm = values.ytwm || null;
    var parsedFrames = id3.parseTag(b);
    var known = { TIT2: 1, TPE1: 1, TALB: 1, TDRC: 1, TYER: 1, TCON: 1, TRCK: 1, COMM: 1, TXXX: 1, APIC: 1 };
    if (parsedFrames && id3.decodeText) {
      tags.extra = parsedFrames.frames.filter(function (frame) {
        return /^T[A-Z0-9]{3}$/.test(frame.id) && !known[frame.id];
      }).map(function (frame) {
        return { key: frame.id, value: id3.decodeText(frame.body) };
      }).filter(function (entry) { return !!entry.value; });
    }
    var pic = id3.picture ? id3.picture(b) : null;
    tags.artwork = !!(pic && pic.bytes && pic.bytes.length);
    tags.artworkMime = tags.artwork ? pic.mime : '';
    tags.artworkSize = tags.artwork ? pic.bytes.length : 0;
    return tags;
  }

  // ---- FLAC ------------------------------------------------------------
  function flacInfo(b, size) {
    var info = {
      container: 'FLAC', codec: 'FLAC', bitrate: null, mode: 'VBR', sampleRate: null,
      channels: null, bitDepth: null, duration: null,
      tags: { version: '', size: 0, artwork: false, title: '', artist: '', album: '', date: '', genre: '', track: '' },
    };
    var pos = 4;
    while (pos + 4 <= b.length) {
      var header = b[pos];
      var type = header & 0x7f;
      var length = u24be(b, pos + 1);
      var body = pos + 4;
      if (type === 0 && length >= 34 && body + 34 <= b.length) {
        info.sampleRate = (b[body + 10] << 12) | (b[body + 11] << 4) | (b[body + 12] >> 4);
        info.channels = ((b[body + 12] >> 1) & 7) + 1;
        info.bitDepth = (((b[body + 12] & 1) << 4) | (b[body + 13] >> 4)) + 1;
        var total = (b[body + 13] & 0x0f) * 4294967296 + u32be(b, body + 14);
        if (info.sampleRate && total) info.duration = round(total / info.sampleRate, 1);
      } else if (type === 4) {
        info.tags = vorbisComments(b, body, Math.min(b.length, body + length));
        info.tags.version = 'Vorbis';
        info.tags.size = length;
      }
      if (header & 0x80) break;
      pos = body + length;
    }
    if (info.duration && size) info.bitrate = round(size * 8 / info.duration / 1000, 0);
    return info;
  }

  function vorbisComments(b, start, end) {
    var tags = { version: '', size: 0, artwork: false, title: '', artist: '', album: '', date: '', genre: '', track: '', comments: [], userText: [], extra: [], ytwm: null };
    var pos = start + 4 + u32le(b, start); // saut du vendeur
    if (pos + 4 > end) return tags;
    var count = u32le(b, pos);
    pos += 4;
    var map = { TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', DATE: 'date', YEAR: 'date', GENRE: 'genre', TRACKNUMBER: 'track' };
    for (var i = 0; i < count && pos + 4 <= end; i++) {
      var length = u32le(b, pos);
      pos += 4;
      if (length <= 0 || pos + length > end) break;
      var entry = text(b, pos, pos + length);
      pos += length;
      var split = entry.indexOf('=');
      if (split <= 0) continue;
      var rawKey = entry.slice(0, split);
      var rawValue = entry.slice(split + 1);
      var upperKey = rawKey.toUpperCase();
      if (upperKey !== 'METADATA_BLOCK_PICTURE') tags.comments.push({ description: rawKey, text: rawValue, frame: 'VORBIS' });
      if (upperKey === 'METADATA_BLOCK_PICTURE') tags.artwork = true;
      if (upperKey === 'YTWM' && rawValue.indexOf('YTWM:') === 0) {
        try { tags.ytwm = JSON.parse(rawValue.slice(5)); } catch (_) { /* contenu ancien */ }
      }
      var key = map[upperKey];
      if (key && !tags[key]) tags[key] = rawValue;
    }
    return tags;
  }

  // ---- WAV (RIFF) ------------------------------------------------------
  var WAV_FORMATS = { 1: 'PCM', 3: 'IEEE float', 6: 'A-law', 7: 'µ-law', 0xfffe: 'PCM (extensible)' };

  function wavInfo(b, size) {
    var info = {
      container: 'WAV', codec: 'PCM', bitrate: null, mode: 'CBR', sampleRate: null,
      channels: null, bitDepth: null, duration: null,
      tags: { version: '', size: 0, artwork: false, title: '', artist: '', album: '', date: '', genre: '', track: '' },
    };
    var pos = 12;
    var byteRate = 0;
    while (pos + 8 <= b.length) {
      var id = text(b, pos, pos + 4);
      var length = u32le(b, pos + 4);
      var body = pos + 8;
      if (id === 'fmt ' && body + 16 <= b.length) {
        var format = u16le(b, body);
        info.codec = WAV_FORMATS[format] || 'format 0x' + format.toString(16);
        info.channels = u16le(b, body + 2);
        info.sampleRate = u32le(b, body + 4);
        byteRate = u32le(b, body + 8);
        info.bitDepth = u16le(b, body + 14);
      } else if (id === 'data') {
        info.dataSize = length || Math.max(0, size - body);
      }
      pos = body + length + (length % 2);
    }
    if (byteRate) info.bitrate = round(byteRate * 8 / 1000, 0);
    var dataSize = info.dataSize || Math.max(0, size - 44);
    if (byteRate && dataSize) info.duration = round(dataSize / byteRate, 1);
    delete info.dataSize;
    return info;
  }

  // ---- Ogg (Vorbis / Opus) --------------------------------------------
  function oggInfo(b) {
    var info = {
      container: 'Ogg', codec: '', bitrate: null, mode: 'VBR', sampleRate: null,
      channels: null, bitDepth: null, duration: null,
      tags: { version: '', size: 0, artwork: false, title: '', artist: '', album: '', date: '', genre: '', track: '' },
    };
    var vorbis = findBytes(b, ascii('\u0001vorbis'), 0);
    var opus = findBytes(b, ascii('OpusHead'), 0);
    if (vorbis !== -1 && vorbis + 16 <= b.length) {
      info.codec = 'Vorbis';
      info.channels = b[vorbis + 11];
      info.sampleRate = u32le(b, vorbis + 12);
      var nominal = u32le(b, vorbis + 20) / 1000;
      if (nominal > 0) info.bitrate = round(nominal, 0);
    } else if (opus !== -1 && opus + 12 <= b.length) {
      info.codec = 'Opus';
      info.channels = b[opus + 9];
      info.sampleRate = u32le(b, opus + 12) || 48000;
    }
    return info;
  }

  // ---- MP4 / M4A -------------------------------------------------------
  function mp4Info(b, size) {
    var info = {
      container: 'MP4', codec: '', bitrate: null, mode: 'VBR', sampleRate: null,
      channels: null, bitDepth: null, duration: null,
      tags: { version: '', size: 0, artwork: false, title: '', artist: '', album: '', date: '', genre: '', track: '' },
    };
    var brand = text(b, 8, 12).replace(/\0/g, '');
    if (brand === 'M4A ' || brand === 'M4B ' || brand === 'mp42' || brand === 'isom') info.container = 'MP4';
    var mdhd = findBytes(b, ascii('mdhd'), 0);
    if (mdhd !== -1) {
      // En-tête d'atome : type(4) puis version+flags, création, modification,
      // timescale, durée — les dates sont sur 64 bits en version 1.
      var version = b[mdhd + 4];
      var timescale = u32be(b, mdhd + (version === 1 ? 24 : 16));
      var duration = u32be(b, mdhd + (version === 1 ? 28 : 20));
      if (timescale && duration) info.duration = round(duration / timescale, 1);
    }
    var stsd = findBytes(b, ascii('stsd'), 0);
    if (stsd !== -1) {
      // stsd : version+flags(4), entry_count(4), puis la première entrée.
      var entry = stsd + 12;
      var type = text(b, entry + 4, entry + 8);
      var codecs = { mp4a: 'AAC', alac: 'ALAC', 'ac-3': 'AC-3', Opus: 'Opus', '.mp3': 'MP3', samr: 'AMR' };
      info.codec = codecs[type] || type.replace(/\0/g, '');
      if (info.codec !== 'MP3' && entry + 36 <= b.length) {
        info.channels = u16be(b, entry + 24) || null;
        info.bitDepth = u16be(b, entry + 26) || null;
        var rate = u32be(b, entry + 32) >>> 16;
        info.sampleRate = rate || null;
      }
    }
    if (info.duration && size) info.bitrate = round(size * 8 / info.duration / 1000, 0);
    return info;
  }

  // ---- détection du conteneur -----------------------------------------
  function containerOf(b) {
    if (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'mp3';
    if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0x00) return 'mp3';
    if (text(b, 0, 4) === 'fLaC') return 'flac';
    if (text(b, 0, 4) === 'RIFF' && text(b, 8, 12) === 'WAVE') return 'wav';
    if (text(b, 0, 4) === 'OggS') return 'ogg';
    if (text(b, 4, 8) === 'ftyp') return 'mp4';
    if (text(b, 0, 4) === 'FORM' && /^AIF[FC]$/.test(text(b, 8, 12))) return 'aiff';
    if (b.length >= 4 && b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) return 'wma';
    if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
    if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'aac';
    return '';
  }

  var SIMPLE = {
    aiff: { container: 'AIFF', codec: 'PCM' },
    wma: { container: 'WMA', codec: 'WMA' },
    webm: { container: 'WebM', codec: '' },
    aac: { container: 'AAC', codec: 'AAC' },
  };

  // ---- lecture du fichier ---------------------------------------------
  // Un tag ID3 plus grand que l'en-tête (pochette de plusieurs centaines de
  // kilo-octets) cacherait le premier cadre MPEG : on relit alors juste ce
  // qu'il faut pour l'atteindre, une seule fois.
  function tagOverflow(bytes) {
    var id3 = host() && host().ID3;
    var length = id3 && id3.tagLength ? id3.tagLength(bytes) : 0;
    if (!length || length <= bytes.length || length > MAX_TAG) return 0;
    return length + 4096;
  }

  function readSlice(file, end) {
    // Une source sans `arrayBuffer` (chaîne, objet inattendu) rend null au lieu
    // de lever : l'appelant garde son repli silencieux.
    return Promise.resolve().then(function () {
      var slice = file && typeof file.slice === 'function' ? file.slice(0, end + 1) : file;
      if (!slice || typeof slice.arrayBuffer !== 'function') return null;
      return slice.arrayBuffer();
    }).then(function (buffer) {
      return buffer ? { bytes: new Uint8Array(buffer), size: Number(file.size) || null } : null;
    });
  }

  // Lecture d'un en-tête par HTTP Range. Deux sources l'utilisent : le fichier
  // de la bibliothèque du backend (`/api/library/file`) et le MP3 déjà en cache
  // servi par `/api/audio/:id` — le parseur reste le même.
  function readUrl(url, end) {
    var api = host() || {};
    var doFetch = api.LocalAPI && typeof api.LocalAPI.fetch === 'function'
      ? function (target, options) { return api.LocalAPI.fetch(target, options); }
      : (typeof fetch === 'function' ? fetch : null);
    if (!doFetch) return Promise.resolve(null);
    return Promise.resolve(doFetch(url, { cache: 'no-store', headers: { Range: 'bytes=0-' + end } }))
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var range = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-range') : '';
        var total = Number(String(range || '').split('/').pop());
        return res.arrayBuffer().then(function (buffer) {
          return { bytes: new Uint8Array(buffer), size: Number.isFinite(total) && total > 0 ? total : null };
        });
      });
  }

  function readServer(path, end) {
    var api = host() || {};
    if (!api.LocalAPI || !api.MusicLibrary) return Promise.resolve(null);
    return api.LocalAPI.getToken().then(function (token) {
      return readUrl(api.MusicLibrary.url(path, token), end);
    });
  }

  function readChannel(source, end) {
    if (source.kind === 'url' && source.url) {
      return readUrl(source.url, end).catch(function () { return null; });
    }
    if (source.kind === 'file' && source.file) {
      return readSlice(source.file, end).catch(function () { return null; });
    }
    var path = String(source.path || '');
    if (!path) return Promise.resolve(null);
    var folderApi = host() && host().FolderLibrary;
    var folder = folderApi && typeof folderApi.resolve === 'function'
      ? Promise.resolve(folderApi.resolve(path)).catch(function () { return null; })
      : Promise.resolve(null);
    return folder.then(function (file) {
      // Un chemin résolu en chaîne est une URL de streaming (dossier SAF de
      // l'application Android) : le test du type passe AVANT `slice`, que les
      // chaînes possèdent aussi — sinon la fiche technique restait vide sur
      // l'appareil alors que la pochette, elle, s'affichait.
      if (typeof file === 'string') return readUrl(file, end).catch(function () { return null; });
      if (file && typeof file.slice === 'function') return readSlice(file, end).catch(function () { return null; });
      return readServer(path, end).catch(function () { return null; });
    });
  }

  // source : { kind: 'file', file, name } ou { kind: 'path', path, name }
  function load(source) {
    if (!source) return Promise.resolve(null);
    return readChannel(source, HEAD - 1).then(function (result) {
      if (!result || !result.bytes || !result.bytes.length) return null;
      var need = tagOverflow(result.bytes);
      if (!need) return result;
      return readChannel(source, Math.min(MAX_TAG + 4096, need) - 1).catch(function () { return result; })
        .then(function (extended) {
          return {
            bytes: (extended && extended.bytes && extended.bytes.length > result.bytes.length ? extended.bytes : result.bytes),
            size: (extended && extended.size) || result.size,
          };
        });
    });
  }

  // ---- API -------------------------------------------------------------
  function parse(input, size, name) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    var kind = containerOf(bytes);
    var total = Number(size) || null;
    var info;
    if (kind === 'mp3') info = mp3Info(bytes, total);
    else if (kind === 'flac') info = flacInfo(bytes, total);
    else if (kind === 'wav') info = wavInfo(bytes, total);
    else if (kind === 'ogg') info = oggInfo(bytes);
    else if (kind === 'mp4') info = mp4Info(bytes, total);
    else {
      var simple = SIMPLE[kind] || { container: '', codec: '' };
      info = {
        container: simple.container, codec: simple.codec, bitrate: null, mode: null,
        sampleRate: null, channels: null, bitDepth: null, duration: null,
        tags: { version: '', size: 0, artwork: false, title: '', artist: '', album: '', date: '', genre: '', track: '' },
      };
    }
    var extension = String(name || '').toLowerCase().replace(/^.*\./, '');
    if (!info.container && extension) info.container = extension.toUpperCase();
    info.name = String(name || '');
    info.size = total;
    info.extension = extension;
    return info;
  }

  function inspect(source) {
    return load(source).then(function (result) {
      if (!result || !result.bytes || !result.bytes.length) return null;
      return parse(result.bytes, result.size, source && (source.name || source.path));
    });
  }

  // ---- présentation (partagée entre le popup d'identification et le
  // bandeau now-playing) : lignes [libellé, valeur] et résumé d'une ligne.
  // `t` traduit les libellés (I18n) ; une valeur inconnue est omise.
  function currentLang() {
    if (typeof window !== 'undefined' && window.I18n && typeof window.I18n.getLanguage === 'function') {
      return window.I18n.getLanguage();
    }
    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) {
      return document.documentElement.lang;
    }
    return 'fr';
  }

  function formatNumber(value) {
    try { return Number(value).toLocaleString(currentLang(), { maximumFractionDigits: 1 }); }
    catch (_) { return String(value); }
  }

  function formatBytes(value, tr) {
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value < 1024) return Math.round(value) + ' ' + tr('unitBytes');
    if (value < 1048576) return formatNumber(Math.round(value / 102.4) / 10) + ' ' + tr('unitKb');
    return formatNumber(Math.round(value / 104857.6) / 10) + ' ' + tr('unitMb');
  }

  function formatRate(value, tr) {
    if (!Number.isFinite(value) || value <= 0) return '';
    return value >= 1000
      ? formatNumber(Math.round(value / 100) / 10) + ' ' + tr('unitKhz')
      : Math.round(value) + ' Hz';
  }

  function formatDuration(value) {
    if (!Number.isFinite(value) || value <= 0) return '';
    var total = Math.round(value);
    var minutes = Math.floor(total / 60);
    var seconds = total % 60;
    if (minutes < 60) return minutes + ':' + (seconds < 10 ? '0' : '') + seconds;
    var hours = Math.floor(minutes / 60);
    return hours + ':' + (minutes % 60 < 10 ? '0' : '') + (minutes % 60) + ':' + (seconds < 10 ? '0' : '') + seconds;
  }

  function channelLabel(count, tr) {
    if (count === 1) return tr('channelMono');
    if (count === 2) return tr('channelStereo');
    return String(tr('channelMulti')).replace('{{count}}', String(count));
  }

  // options.tags = false : informations du flux seul (pas de tag ni pochette).
  function format(info, t, options) {
    var tr = typeof t === 'function' ? t : function (key) { return key; };
    var withTags = !(options && options.tags === false);
    if (!info) return { brief: '', rows: [] };
    var rows = [];
    var kind = [info.container, info.codec].filter(Boolean).join(' · ');
    if (kind) rows.push([tr('infoFormat'), info.mode ? kind + ' (' + info.mode + ')' : kind]);
    if (info.bitrate) rows.push([tr('infoBitrate'), Math.round(info.bitrate) + ' kbps']);
    if (info.sampleRate) rows.push([tr('infoSampleRate'), formatRate(info.sampleRate, tr)]);
    if (info.channels) rows.push([tr('infoChannels'), channelLabel(info.channels, tr)]);
    if (info.bitDepth) rows.push([tr('infoBitDepth'), info.bitDepth + ' bits']);
    if (info.duration) rows.push([tr('infoDuration'), formatDuration(info.duration)]);
    if (info.size) rows.push([tr('infoSize'), formatBytes(info.size, tr)]);
    var tags = info.tags || {};
    if (withTags) {
      rows.push([tr('infoTags'), tags.version
        ? [tags.version, formatBytes(tags.size, tr)].filter(Boolean).join(' · ')
        : tr('infoNoTags')]);
      [['title', 'fieldTitle'], ['artist', 'fieldArtist'], ['album', 'fieldAlbum'],
        ['date', 'fieldDate'], ['genre', 'fieldGenre'], ['track', 'fieldTrack']].forEach(function (pair) {
        if (tags[pair[0]]) rows.push([tr(pair[1]), String(tags[pair[0]])]);
      });
      var custom = tags.ytwm && typeof tags.ytwm === 'object' ? tags.ytwm : null;
      if (custom) {
        if (custom.id) rows.push([tr('infoVideoId'), String(custom.id)]);
        if (custom.views) rows.push([tr('infoViews'), formatNumber(custom.views)]);
        if (custom.uploadDate) rows.push([tr('fieldDate'), String(custom.uploadDate)]);
        if (custom.uploader && !tags.artist) rows.push([tr('fieldArtist'), String(custom.uploader)]);
        if (custom.description) rows.push([tr('infoDescription'), String(custom.description)]);
      }
      (tags.comments || []).forEach(function (comment) {
        if (!comment || !comment.text || comment.description === 'YTWM') return;
        rows.push([comment.description ? tr('infoComment') + ' · ' + comment.description : tr('infoComment'), String(comment.text)]);
      });
      (tags.userText || []).forEach(function (frame) {
        if (frame && frame.text) rows.push([frame.description || tr('infoUserText'), String(frame.text)]);
      });
      (tags.extra || []).forEach(function (entry) {
        if (entry && entry.value) rows.push([String(entry.key || tr('infoOtherMetadata')), String(entry.value)]);
      });
      rows.push([tr('infoArtwork'), tags.artwork
        ? [tags.artworkMime, formatBytes(tags.artworkSize, tr)].filter(Boolean).join(' · ')
        : tr('infoNoArtwork')]);
    }
    var brief = [info.container, info.bitrate ? Math.round(info.bitrate) + ' kbps' : '',
      formatRate(info.sampleRate, tr), info.channels ? channelLabel(info.channels, tr) : '']
      .filter(Boolean).join(' · ');
    return { brief: brief, rows: rows };
  }

  // Remplit une liste de définition avec les lignes de `format()` : le popup
  // d'identification, la fiche du bandeau now-playing et la fiche d'une entrée
  // de playlist partagent ce rendu.
  function renderRows(list, rows) {
    // Le document vient de la liste elle-même : ce rendu sert aussi côté
    // serveur de test, où `window` n'existe pas.
    var doc = (list && list.ownerDocument) || (host() && host().document);
    if (!list || !doc) return 0;
    list.textContent = '';
    (rows || []).forEach(function (row) {
      var label = doc.createElement('dt');
      label.textContent = row[0];
      var value = doc.createElement('dd');
      value.textContent = row[1];
      list.appendChild(label);
      list.appendChild(value);
    });
    return (rows || []).length;
  }

  var api = {
    parse: parse,
    inspect: inspect,
    containerOf: containerOf,
    isAudioFile: isAudioFile,
    format: format,
    renderRows: renderRows,
  };
  // Même parseur côté navigateur et côté serveur (fiche du MP3 en cache).
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.AudioInfo = api;
})();
