/* English summary: Remember each deck's playback position and restore it after a reload. */
/* resume-position.js — reprise de lecture au rechargement
 *
 * Une page rechargée repartait à 0 sur la dernière piste : sur un long morceau
 * (mix, DJ set, concert), c'est la position qui manque, pas la piste. Ce module
 * garde, par voie, le couple `{ id, t }` — l'identifiant est dans la clé pour
 * qu'une NOUVELLE piste ne reprenne pas la position de l'ancienne.
 *
 * Rien n'est deviné : la position est lue sur le lecteur, et seules les voies
 * YouTube sont suivies (une piste locale ou SoundCloud porte une autre identité).
 *
 * Contrat : `window.ResumePosition = { read, save, saveDeck, saveAll, restore,
 * start }`.
 */
'use strict';

(function () {
  var CFG = window.YT_CONFIG;

  function keyOf(deck) {
    return deck === 'A' ? CFG.STORAGE_KEYS.LAST_SEEK_A : CFG.STORAGE_KEYS.LAST_SEEK_B;
  }

  function lsGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function lsSet(key, value) {
    try { window.localStorage.setItem(key, String(value)); } catch (e) { /* quota / mode privé */ }
  }
  function lsRemove(key) {
    try { window.localStorage.removeItem(key); } catch (e) { /* rien à faire */ }
  }

  // Position enregistrée pour cette piste, en secondes (0 = rien à reprendre).
  // Une entrée qui désigne une AUTRE piste est périmée : on l'efface.
  function read(deck, videoId) {
    var key = keyOf(deck);
    var raw = lsGet(key);
    if (!raw) return 0;
    var rec = null;
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    if (!rec || !videoId || rec.id !== videoId) {
      if (rec || raw) lsRemove(key);
      return 0;
    }
    var t = Number(rec.t) || 0;
    return t > 0 ? t : 0;
  }

  // Écrit la position ; l'efface quand elle ne veut plus rien dire :
  // début de piste, fin atteinte (le morceau est joué, pas à reprendre).
  function save(deck, videoId, currentTime, duration) {
    var key = keyOf(deck);
    var t = Number(currentTime) || 0;
    var d = Number(duration) || 0;
    if (!videoId || !(t > 0) || (d > 0 && t >= d - 3)) {
      lsRemove(key);
      return 0;
    }
    var at = Math.floor(t);
    lsSet(key, JSON.stringify({ id: videoId, t: at }));
    return at;
  }

  // Lit la voie dans `window.state` et enregistre (ou efface) sa position.
  function saveDeck(deck) {
    var st = window.state;
    if (!st || !st.players || !st.ready || !st.ready[deck]) return 0;
    if (st.sourceKind && st.sourceKind[deck] !== 'youtube') return 0;
    var id = (st.videoIds && st.videoIds[deck]) || '';
    if (!id) return 0;
    var player = st.players[deck];
    if (!player || typeof player.getCurrentTime !== 'function') return 0;
    var t = 0, d = 0;
    try {
      t = Number(player.getCurrentTime()) || 0;
      if (typeof player.getDuration === 'function') d = Number(player.getDuration()) || 0;
    } catch (e) {
      return 0;
    }
    return save(deck, id, t, d);
  }

  function saveAll() {
    ['A', 'B'].forEach(saveDeck);
  }

  // Objet `restore` attendu par DeckMode.createDeckPlayer (reprise one-shot,
  // en pause : la politique d'autoplay ne permet pas de relancer seul).
  function restore(deck, videoId) {
    var t = read(deck, videoId);
    if (!(t > 0)) return null;
    return { videoId: videoId, source: 'youtube', currentTime: t, wasPlaying: false };
  }

  var started = false;

  // Enregistrement régulier + au départ de la page : un onglet fermé ou une
  // navigation ne peuvent pas attendre un tick de plus.
  function start(intervalMs) {
    if (started) return;
    started = true;
    window.setInterval(saveAll, Math.max(1000, Number(intervalMs) || 5000));
    window.addEventListener('pagehide', saveAll);
    window.addEventListener('beforeunload', saveAll);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') saveAll();
    });
  }

  window.ResumePosition = {
    read: read,
    save: save,
    saveDeck: saveDeck,
    saveAll: saveAll,
    restore: restore,
    start: start,
  };
})();
