/* English summary: Maintain the in-memory FIFO queue for cross-window DJ messages. */
'use strict';

/**
 * messages.js — File FIFO de messages DJ inter-fenêtres, en mémoire.
 *
 * Un message = une piste à charger dans un deck, à une position de cue.
 * Seul le plus ancien message `pending` est prenable (la « tête ») : les
 * fenêtres se partagent la file sans jamais court-circuiter l'ordre d'envoi.
 *
 * Aucune écriture disque, aucun timer : un redémarrage du serveur vide la file.
 */

// `new Error(msg, { status })` n'affecte PAS `.status` : Node ne lit que
// l'option `cause`. D'où cette fabrique explicite.
function makeError(message, status, code, extra) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function createMessageStore(options) {
  const opts = options || {};
  const TTL_MS = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : 2 * 60 * 60 * 1000;
  const MAX_SIZE = Number(opts.max) > 0 ? Number(opts.max) : 20;
  const NOW = typeof opts.now === 'function' ? opts.now : Date.now;

  let queue = [];            // messages pending, du plus ancien au plus récent
  let counter = 0;
  const taken = new Map();   // id -> { clientId, deck, message } : prises sorties de la file

  // Retire les messages trop vieux, puis les plus anciens au-delà de la borne.
  function purge() {
    const now = NOW();
    queue = queue.filter(function (msg) {
      if (now - msg.createdAt > TTL_MS) {
        msg.state = 'expired';
        return false;
      }
      return true;
    });
    while (queue.length > MAX_SIZE) {
      queue.shift().state = 'expired';
    }
  }

  function add(input) {
    if (!input || !input.track) throw makeError('track requis', 400, 'invalid-track');
    const track = input.track;
    if (['youtube', 'soundcloud'].indexOf(track.provider) === -1) {
      throw makeError('provider invalide', 400, 'invalid-provider');
    }
    if (!track.id || typeof track.id !== 'string') {
      throw makeError('id de piste requis', 400, 'invalid-id');
    }

    const cueAt = Number(input.cueAt);
    if (!Number.isFinite(cueAt) || cueAt < 0) throw makeError('point de cue invalide', 400, 'invalid-cue');
    const duration = Number(track.duration);
    if (Number.isFinite(duration) && duration > 0 && cueAt >= duration) {
      throw makeError('point de cue invalide', 400, 'invalid-cue');
    }

    counter += 1;
    const message = {
      id: 'm' + counter,
      createdAt: NOW(),
      from: input.from || {},
      track: {
        provider: track.provider,
        id: track.id,
        url: track.url || '',
        title: track.title || '',
        duration: Number.isFinite(duration) ? duration : null,
      },
      cueAt: cueAt,
      state: 'pending',
      claimedBy: null,
    };

    queue.push(message);
    purge();
    return message;
  }

  function list() {
    purge();
    const messages = queue.slice();
    return { messages: messages, head: messages.length ? messages[0] : null, pending: messages.length };
  }

  function head() {
    purge();
    return queue.length ? queue[0] : null;
  }

  function claim(id, clientId, deck) {
    purge();

    // Déjà prise : idempotent pour le même client, 409 pour les autres.
    if (taken.has(id)) {
      const owner = taken.get(id);
      if (owner.clientId !== clientId) throw makeError('message déjà pris', 409, 'taken', { by: owner.clientId });
      return { ok: true, next: head(), message: owner.message };
    }

    const index = queue.findIndex(function (msg) { return msg.id === id; });
    if (index === -1) throw makeError('message inconnu', 404, 'unknown-message');
    if (index !== 0) throw makeError('message hors file', 409, 'not-head', { head: queue[0] });

    const message = queue[index];
    message.state = 'claimed';
    message.claimedBy = { clientId: clientId, deck: deck };
    queue.splice(index, 1);
    taken.set(id, { clientId: clientId, deck: deck, message: message });

    return { ok: true, next: head(), message: message };
  }

  function expire(id) {
    purge();
    if (taken.has(id)) throw makeError('message déjà pris', 409, 'taken');

    const index = queue.findIndex(function (msg) { return msg.id === id; });
    if (index === -1) throw makeError('message inconnu', 404, 'unknown-message');

    const message = queue[index];
    message.state = 'expired';
    queue.splice(index, 1);
    return { ok: true, next: head(), message: message };
  }

  return { add: add, list: list, head: head, claim: claim, expire: expire };
}

module.exports = { createMessageStore };
