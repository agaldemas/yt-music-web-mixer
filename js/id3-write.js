/* English summary: Rewrite ID3v2 tags in the page (Android identification save). */
/* id3-write.js — Écriture ID3v2 côté page.
 *
 * Le serveur desktop réécrit les tags en Node (`server/media.js`,
 * `rewriteId3Tags`/`addId3Artwork`/`setCommentJson`). L'application Android
 * n'embarque pas ce serveur : la page réécrit donc le tag elle-même, avec
 * exactement les mêmes règles, puis n'envoie que des octets au serveur local
 * (`/api/mobile-folder/write`, `/api/mobile-save`).
 *
 * Mêmes garanties que le desktop, pour que les deux écritures soient
 * interchangeables :
 *   - la version du tag existant est conservée (v2.3 → ISO/UTF-16, v2.4 → UTF-8) ;
 *   - le flux MPEG et les frames non remplacées restent octet pour octet ;
 *   - un tag v2.2 ou une structure transformée (unsync, en-tête étendu,
 *     footer) est refusé plutôt que risqué ;
 *   - l'identification ne touche pas une pochette existante.
 */
(function () {
  'use strict';

  var TEXT_TAG_FRAMES = { title: 'TIT2', artist: 'TPE1', album: 'TALB', date: 'TDRC', genre: 'TCON', track: 'TRCK' };
  var MAX_FRAME_BYTES = 4096;
  var MAX_TOTAL_BYTES = 65536;
  // Plafond identique au serveur (`CHAPTERS_MAX`, server/config.js).
  var MAX_CHAPTERS = 500;
  // Plafond identique au serveur (`MAX_ARTWORK_BYTES`, server/media.js).
  var MAX_ARTWORK_BYTES = 16 * 1024 * 1024;
  var COMMENT_KEY = 'YTWM';

  function failure(message, code) {
    var error = new Error(message);
    error.code = code || 'id3-write';
    return error;
  }

  function bytesOf(input) {
    if (!input) throw failure('Aucun audio à taguer.', 'id3-empty');
    if (input instanceof Uint8Array) return input;
    if (typeof ArrayBuffer !== 'undefined' && input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input.buffer && typeof input.byteLength === 'number') {
      return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    }
    throw failure('Audio illisible.', 'id3-empty');
  }

  function latin1(text) {
    var value = String(text == null ? '' : text);
    var out = new Uint8Array(value.length);
    for (var i = 0; i < value.length; i += 1) out[i] = value.charCodeAt(i) & 0xff;
    return out;
  }

  function utf8(text) {
    var value = String(text == null ? '' : text);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(value);
    var encoded = unescape(encodeURIComponent(value));
    var out = new Uint8Array(encoded.length);
    for (var i = 0; i < encoded.length; i += 1) out[i] = encoded.charCodeAt(i);
    return out;
  }

  function utf16leBom(text) {
    var value = String(text == null ? '' : text);
    var out = new Uint8Array(2 + value.length * 2);
    out[0] = 0xff;
    out[1] = 0xfe;
    for (var i = 0; i < value.length; i += 1) {
      var code = value.charCodeAt(i);
      out[2 + i * 2] = code & 0xff;
      out[3 + i * 2] = (code >> 8) & 0xff;
    }
    return out;
  }

  function byteLength(text) {
    return utf8(text).length;
  }

  function syncsafe(size) {
    if (!isFinite(size) || size < 0 || size > 0x0fffffff) throw failure('Tag ID3 trop volumineux.', 'id3-too-large');
    return new Uint8Array([
      (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f,
    ]);
  }

  function readSyncsafe(b, offset) {
    return (b[offset] & 0x7f) * 0x200000 + (b[offset + 1] & 0x7f) * 0x4000
      + (b[offset + 2] & 0x7f) * 0x80 + (b[offset + 3] & 0x7f);
  }

  function hasTag(b) {
    return b.length >= 12 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33;
  }

  // Miroir de `parseId3v2` (server/media.js) : offsets et tailles des frames,
  // pour pouvoir recopier les frames non remplacées sans les décoder.
  function parseTag(b) {
    if (!hasTag(b)) return null;
    var version = b[3];
    var flags = b[5];
    var size = readSyncsafe(b, 6);
    var declaredTagEnd = 10 + size;
    var tagEnd = Math.min(declaredTagEnd, b.length);
    var frames = [];
    var truncated = false;
    var offset = 10;
    while (offset + 10 <= tagEnd) {
      var id = '';
      for (var i = 0; i < 4; i += 1) id += String.fromCharCode(b[offset + i]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      var bodySize = version >= 4
        ? readSyncsafe(b, offset + 4)
        : ((b[offset + 4] * 0x1000000) + (b[offset + 5] << 16) + (b[offset + 6] << 8) + b[offset + 7]);
      var available = Math.max(0, tagEnd - offset - 10);
      var kept = Math.min(bodySize, available);
      if (bodySize > available) truncated = true;
      frames.push({ id: id, offset: offset, bodySize: kept, body: b.subarray(offset + 10, offset + 10 + kept) });
      offset += 10 + kept;
    }
    return { version: version, flags: flags, tagEnd: tagEnd, declaredTagEnd: declaredTagEnd, truncated: truncated, frames: frames };
  }

  // Garde-fous communs avant toute réécriture (mêmes refus que le desktop).
  function inspect(b) {
    var parsed = parseTag(b);
    if (hasTag(b) && !parsed) throw failure('Tag ID3 existant invalide.', 'id3-invalid');
    if (!parsed) return { version: 4, flags: 0, audioStart: 0, frames: [] };
    if (parsed.declaredTagEnd > b.length || parsed.truncated) throw failure('Tag ID3 existant tronqué.', 'id3-invalid');
    if (parsed.version === 2) throw failure('Écriture des tags ID3v2.2 non prise en charge.', 'id3-unsupported');
    if (parsed.version !== 3 && parsed.version !== 4) throw failure('Version ID3 non prise en charge.', 'id3-unsupported');
    if (parsed.flags & 0xd0) throw failure('Structure ID3 non prise en charge pour une écriture sûre.', 'id3-unsupported');
    return {
      version: parsed.version,
      // Seul le drapeau « expérimental » survit : les autres décriraient une
      // structure (unsync, en-tête étendu, footer) qu'on ne réécrit pas.
      flags: parsed.flags & 0x20,
      audioStart: parsed.tagEnd,
      frames: parsed.frames,
    };
  }

  function frameBytes(id, body, version) {
    var out = new Uint8Array(10 + body.length);
    for (var i = 0; i < 4; i += 1) out[i] = id.charCodeAt(i);
    if (version >= 4) out.set(syncsafe(body.length), 4);
    else {
      out[4] = (body.length >> 24) & 0xff;
      out[5] = (body.length >> 16) & 0xff;
      out[6] = (body.length >> 8) & 0xff;
      out[7] = body.length & 0xff;
    }
    out.set(body, 10);
    return out;
  }

  function textFrame(id, value, version) {
    var body;
    if (version >= 4) {
      var utf8Bytes = utf8(value);
      body = new Uint8Array(1 + utf8Bytes.length);
      body[0] = 3; // UTF-8
      body.set(utf8Bytes, 1);
    } else {
      var utf16 = utf16leBom(value);
      body = new Uint8Array(1 + utf16.length);
      body[0] = 1; // UTF-16 avec BOM
      body.set(utf16, 1);
    }
    return frameBytes(id, body, version);
  }

  // `[0]=ISO-8859-1` [mime \0] [3 = pochette avant] [description \0] [octets]
  function artworkFrame(artwork, version) {
    var mime = latin1(artwork.mimeType + '\u0000');
    var description = latin1('Cover\u0000');
    var body = new Uint8Array(1 + mime.length + 1 + description.length + artwork.data.length);
    var at = 0;
    body[at++] = 0;
    body.set(mime, at); at += mime.length;
    body[at++] = 3;
    body.set(description, at); at += description.length;
    body.set(artwork.data, at);
    return frameBytes('APIC', body, version);
  }

  function validateArtwork(raw) {
    if (raw == null) return null;
    var mimeType = String(raw.mimeType || '').toLowerCase();
    var data = raw.data instanceof Uint8Array ? raw.data : new Uint8Array(raw.data || []);
    var signatureOk = mimeType === 'image/jpeg'
      ? data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
      : mimeType === 'image/png'
        ? data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
          && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
        : mimeType === 'image/webp'
          ? data.length >= 12 && String.fromCharCode(data[0], data[1], data[2], data[3]) === 'RIFF'
            && String.fromCharCode(data[8], data[9], data[10], data[11]) === 'WEBP'
          : false;
    if (!signatureOk) throw failure('Image de pochette invalide.', 'invalid-artwork');
    if (data.length > MAX_ARTWORK_BYTES) throw failure('Image de pochette trop volumineuse.', 'invalid-artwork');
    return { mimeType: mimeType, data: data };
  }

  // Rassemble l'audio sans son ancien tag + les frames à conserver + les nouvelles.
  function assemble(b, state, kept, added) {
    var total = 0;
    var i;
    for (i = 0; i < kept.length; i += 1) total += 10 + kept[i].bodySize;
    for (i = 0; i < added.length; i += 1) total += added[i].length;
    if (total > 0x0fffffff) throw failure('Tag ID3 trop volumineux.', 'id3-too-large');
    var header = new Uint8Array(10);
    header[0] = 0x49; header[1] = 0x44; header[2] = 0x33; // 'ID3'
    header[3] = state.version;
    header[4] = 0;
    header[5] = state.flags;
    header.set(syncsafe(total), 6);
    var out = new Uint8Array(10 + total + (b.length - state.audioStart));
    out.set(header, 0);
    var at = 10;
    for (i = 0; i < kept.length; i += 1) {
      var frame = kept[i];
      out.set(b.subarray(frame.offset, frame.offset + 10 + frame.bodySize), at);
      at += 10 + frame.bodySize;
    }
    for (i = 0; i < added.length; i += 1) {
      out.set(added[i], at);
      at += added[i].length;
    }
    out.set(b.subarray(state.audioStart), at);
    return out;
  }

  function containsLatin1(body, needle) {
    var text = '';
    for (var i = 0; i < body.length; i += 1) text += String.fromCharCode(body[i]);
    return text.indexOf(needle) !== -1;
  }

  /**
   * Réécrit les frames de texte demandés et, si `artwork` est fourni, la
   * pochette (une pochette existante est conservée sinon).
   *
   * @param {Uint8Array|ArrayBuffer} input  MP3 complet
   * @param {Object} tags                   {title, artist, album, date, genre, track}
   * @param {Object|null} artwork           {mimeType, data}
   * @returns {Uint8Array}                  MP3 retagué
   */
  function stamp(input, tags, artwork) {
    var b = bytesOf(input);
    if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw failure('Métadonnées ID3 invalides.', 'invalid-tags');
    var values = [];
    var totalBytes = 0;
    Object.keys(TEXT_TAG_FRAMES).forEach(function (key) {
      var raw = tags[key];
      if (typeof raw !== 'string') return;
      var value = raw.trim();
      if (!value) return;
      var size = byteLength(value);
      if (size > MAX_FRAME_BYTES) throw failure('Métadonnée ID3 trop longue.', 'invalid-tags');
      totalBytes += size;
      values.push([key, value]);
    });
    if (totalBytes > MAX_TOTAL_BYTES) throw failure('Métadonnées ID3 trop volumineuses.', 'invalid-tags');
    var cover = validateArtwork(artwork);
    if (!values.length && !cover) throw failure('Aucune métadonnée ID3 à écrire.', 'invalid-tags');

    var state = inspect(b);
    var drop = {};
    var added = [];
    values.forEach(function (pair) {
      var key = pair[0];
      var value = pair[1];
      if (key === 'date' && state.version === 3) {
        // v2.3 : l'année seule (TYER), pas d'horodatage complet.
        var year = /^([0-9]{4})/.exec(value);
        if (!year) throw failure('Une année ID3v2.3 à quatre chiffres est requise.', 'invalid-tags');
        added.push(textFrame('TYER', year[1], state.version));
      } else {
        added.push(textFrame(TEXT_TAG_FRAMES[key], value, state.version));
      }
      drop[TEXT_TAG_FRAMES[key]] = true;
      // La date vit dans TDRC (v2.4) comme dans TYER (v2.3) : les deux partent.
      if (key === 'date') { drop.TDRC = true; drop.TYER = true; }
    });
    if (cover) {
      drop.APIC = true;
      added.push(artworkFrame(cover, state.version));
    }
    var kept = state.frames.filter(function (frame) { return !drop[frame.id]; });
    return assemble(b, state, kept, added);
  }

  /**
   * Pose (ou remplace) le commentaire de provenance `YTWM:` d'un extrait,
   * comme `setCommentJson` côté serveur : tous les anciens stamps sont retirés.
   *
   * @param {Uint8Array|ArrayBuffer} input MP3
   * @param {string} text                  JSON du stamp, préfixé `YTWM:`
   * @returns {Uint8Array}
   */
  function comment(input, text) {
    var b = bytesOf(input);
    var value = String(text || '');
    if (!value) throw failure('Commentaire ID3 vide.', 'invalid-tags');
    if (byteLength(value) > 4096) throw failure('Commentaire ID3 trop long.', 'invalid-tags');
    var state = inspect(b);
    var kept = state.frames.filter(function (frame) {
      if (frame.id !== 'COMM' && frame.id !== 'TXXX') return true;
      return !containsLatin1(frame.body, COMMENT_KEY + ':');
    });
    // [UTF-8][langue eng][description YTWM + \0][texte]
    var lang = latin1('eng');
    var description = latin1(COMMENT_KEY + '\u0000');
    var body = utf8(value);
    var frameBody = new Uint8Array(1 + lang.length + description.length + body.length);
    var at = 0;
    frameBody[at++] = 3;
    frameBody.set(lang, at); at += lang.length;
    frameBody.set(description, at); at += description.length;
    frameBody.set(body, at);
    return assemble(b, state, kept, [frameBytes('COMM', frameBody, state.version)]);
  }

  // ===== Chapitres : frames CHAP + CTOC (ID3v2.3/v2.4) =====
  // Format normalisé pour « un MP3 = plusieurs pistes ». Un CTOC racine
  // ordonné liste N frames CHAP ; les offsets de sous-fichiers restent
  // 0xFFFFFFFF (inconnus), les bornes de temps sont exactes au millième.

  function uint32(value) {
    return new Uint8Array([
      (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff,
    ]);
  }

  function readUint32(b, offset) {
    return (b[offset] * 0x1000000) + (b[offset + 1] << 16) + (b[offset + 2] << 8) + b[offset + 3];
  }

  function elementId(id) {
    return latin1(String(id) + '\u0000');
  }

  function milliseconds(seconds) {
    var ms = Math.round(Number(seconds) * 1000);
    if (!isFinite(ms) || ms < 0 || ms > 0xfffffffe) throw failure('Borne de chapitre invalide.', 'invalid-chapters');
    return ms;
  }

  // CHAP : [element id \0][start 4][end 4][offset début 4][offset fin 4][sous-frames]
  function chapFrame(track, id, version) {
    var title = String(track.title || track.label || '').trim();
    var head = elementId(id);
    var titleFrame = title ? textFrame('TIT2', title.slice(0, 200), version) : new Uint8Array(0);
    var body = new Uint8Array(head.length + 16 + titleFrame.length);
    var at = 0;
    body.set(head, at); at += head.length;
    body.set(uint32(milliseconds(track.start)), at); at += 4;
    body.set(uint32(milliseconds(track.end)), at); at += 4;
    body.set(uint32(0xffffffff), at); at += 4;
    body.set(uint32(0xffffffff), at); at += 4;
    if (titleFrame.length) body.set(titleFrame, at);
    return frameBytes('CHAP', body, version);
  }

  // CTOC : [element id \0][flags = 0x03 top-level + ordonné][nb][ids…][sous-frames]
  function ctocFrame(ids, version, topLevelTitle) {
    var head = elementId('toc');
    var children = ids.map(elementId);
    var childBytes = children.reduce(function (sum, item) { return sum + item.length; }, 0);
    var title = String(topLevelTitle || '').trim();
    var titleFrame = title ? textFrame('TIT2', title.slice(0, 200), version) : new Uint8Array(0);
    var body = new Uint8Array(head.length + 2 + childBytes + titleFrame.length);
    var at = 0;
    body.set(head, at); at += head.length;
    body[at++] = 0x03;
    body[at++] = ids.length & 0xff;
    children.forEach(function (item) { body.set(item, at); at += item.length; });
    if (titleFrame.length) body.set(titleFrame, at);
    return frameBytes('CTOC', body, version);
  }

  function normalizeChapterList(tracks) {
    if (!Array.isArray(tracks)) throw failure('Liste de pistes invalide.', 'invalid-chapters');
    var out = [];
    var previous = -1;
    for (var i = 0; i < tracks.length && out.length < MAX_CHAPTERS; i += 1) {
      var raw = tracks[i] || {};
      var start = Number(raw.start);
      var end = Number(raw.end);
      if (!isFinite(start) || !isFinite(end) || start < 0 || end <= start) continue;
      if (start <= previous) continue;
      previous = start;
      out.push({ start: start, end: end, title: String(raw.title || raw.label || '').trim() });
    }
    if (!out.length) throw failure('Aucune piste valide à écrire.', 'invalid-chapters');
    return out;
  }

  /**
   * Écrit la structure d'une compilation en CHAP + CTOC, en conservant les
   * autres frames et les octets MPEG. Les anciens CHAP/CTOC sont remplacés.
   *
   * @param {Uint8Array|ArrayBuffer} input MP3
   * @param {Array} tracks                 [{start, end, title}] en secondes
   * @param {{topLevelTitle?: string}} [options]
   * @returns {Uint8Array}
   */
  function chapters(input, tracks, options) {
    var b = bytesOf(input);
    var list = normalizeChapterList(tracks);
    var opts = options || {};
    var state = inspect(b);
    var ids = list.map(function (_, index) { return 'ch' + (index + 1); });
    var added = [ctocFrame(ids, state.version, opts.topLevelTitle)];
    list.forEach(function (track, index) {
      added.push(chapFrame(track, ids[index], state.version));
    });
    var kept = state.frames.filter(function (frame) { return frame.id !== 'CHAP' && frame.id !== 'CTOC'; });
    return assemble(b, state, kept, added);
  }

  function decodeText(body) {
    if (!body || !body.length) return '';
    var encoding = body[0];
    var data = body.subarray(1);
    var text = '';
    var i;
    if (encoding === 1 || encoding === 2) {
      var start = 0;
      var bigEndian = encoding === 2;
      if (encoding === 1 && data.length >= 2) {
        if (data[0] === 0xff && data[1] === 0xfe) { start = 2; bigEndian = false; }
        else if (data[0] === 0xfe && data[1] === 0xff) { start = 2; bigEndian = true; }
      }
      for (i = start; i + 1 < data.length; i += 2) {
        var code = bigEndian ? (data[i] << 8) | data[i + 1] : data[i] | (data[i + 1] << 8);
        if (!code) break;
        text += String.fromCharCode(code);
      }
      return text;
    }
    if (encoding === 3) {
      if (typeof TextDecoder === 'function') return new TextDecoder('utf-8').decode(data).replace(/\u0000.*$/, '');
      for (i = 0; i < data.length; i += 1) text += String.fromCharCode(data[i]);
      return text.replace(/\u0000.*$/, '');
    }
    for (i = 0; i < data.length; i += 1) {
      if (!data[i]) break;
      text += String.fromCharCode(data[i]);
    }
    return text;
  }

  // Lecture inverse (fichier local, vérification, tests) : les CHAP d'un MP3.
  function readChapters(input) {
    var b = bytesOf(input);
    var parsed = parseTag(b);
    if (!parsed) return [];
    var out = [];
    parsed.frames.forEach(function (frame) {
      if (frame.id !== 'CHAP') return;
      var body = frame.body;
      var at = 0;
      while (at < body.length && body[at] !== 0) at += 1;
      at += 1;
      if (at + 16 > body.length) return;
      var start = readUint32(body, at);
      var end = readUint32(body, at + 4);
      var title = '';
      var sub = at + 16;
      while (sub + 10 <= body.length) {
        var id = '';
        for (var k = 0; k < 4; k += 1) id += String.fromCharCode(body[sub + k]);
        if (!/^[A-Z0-9]{4}$/.test(id)) break;
        var size = parsed.version >= 4 ? readSyncsafe(body, sub + 4) : readUint32(body, sub + 4);
        var bodyStart = sub + 10;
        if (bodyStart + size > body.length) break;
        if (id === 'TIT2') title = decodeText(body.subarray(bodyStart, bodyStart + size));
        sub = bodyStart + size;
      }
      out.push({ start: start / 1000, end: end / 1000, title: title });
    });
    out.sort(function (a, c) { return a.start - c.start; });
    return out;
  }

  var Id3Write = { stamp: stamp, comment: comment, chapters: chapters, readChapters: readChapters };

  if (typeof module === 'object' && module.exports) module.exports = Id3Write;
  else window.Id3Write = Id3Write;
})();
