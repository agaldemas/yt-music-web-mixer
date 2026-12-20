/* English summary: Manage per-deck YouTube/Piped search, URL parsing, provider fallback, and selection. */
/* search.js — recherche YouTube Data API + fallback URL/ID + affichage résultats
 *
 * Module pur vanilla. Expose window.YTSearch avec :
 *   - create(deck, { onSelect, onError }) : instance de recherche par voie
 *   - extractVideoId(input)              : parse une URL ou un ID brut
 *   - parseISODuration(iso)              : "PT3M45S" → "3:45"
 *   - getApiKey() / setApiKey(key)       : localStorage
 *   - UI_STATE                           : { IDLE, LOADING, RESULTS, ERROR, NO_RESULTS }
 */

(function () {
  const CFG = window.YT_CONFIG;

  // ===== Constantes =====

  const UI_STATE = {
    IDLE: 'idle',
    LOADING: 'loading',
    RESULTS: 'results',
    ERROR: 'error',
    WARNING: 'warning', // état non bloquant (pas de clé API, quota dépassé…)
    NO_RESULTS: 'no-results',
  };

  const API_BASE = 'https://www.googleapis.com/youtube/v3';

  // Instances Piped + timeout : partagés avec piped-streams.js (cf. config.js).
  // Sentinelle de pageToken : "première page" Piped. Elle se recharge via
  // /search (qui n'accepte pas de token), pas via /nextpage/search.
  const PIPED_INSTANCES = CFG.PIPED_INSTANCES || [];
  const PIPED_INSTANCE_TIMEOUT_MS = CFG.PIPED_INSTANCE_TIMEOUT_MS || 8000;
  const PIPED_FIRST_PAGE = '__piped_first__';

  // ===== Helpers =====

  // Formate le nombre de vues (1 234 567 → "1,2 M vues")
  function formatViews(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.', ',') + ' M vues';
    if (n >= 1e3) return (n / 1e3).toFixed(0).replace('.', ',') + ' k vues';
    return n + ' vues';
  }

  // Normalise un timestamp Piped vers des secondes. Piped renvoie parfois
    // `uploaded` en millisecondes, parfois -1 (inconnu). Renvoie 0 si invalide.
    function normalizeUploaded(v) {
      const n = Number(v);
      if (!isFinite(n) || n <= 0) return 0;      // -1, 0, NaN → inconnu
      if (n > 1e12) return Math.floor(n / 1000);  // déjà en millisecondes
      if (n > 1e9) return Math.floor(n);          // déjà en secondes
      return 0;                                    // valeur aberrante
    }

    // Timestamp (secondes) → "il y a X" (récent) ou date lisible "21/01/2003"
    // (ancien). Rejette les dates impossibles : avant 2005 (YouTube n'existait
    // pas — cas du timestamp -1 qui donnait "il y a 56 ans") ou dans le futur.
    function formatUploadedDate(ts) {
      if (!ts) return '';
      const d = new Date(Number(ts) * 1000);
      if (isNaN(d.getTime())) return '';
      const MIN_YT = Date.UTC(2005, 0, 1);   // lancement de YouTube
      const now = Date.now();
      if (d.getTime() < MIN_YT || d.getTime() > now + 86400000) return '';
      const diff = Math.max(0, Math.floor((now - d.getTime()) / 1000));
      if (diff < 60) return "à l'instant";
      if (diff < 3600) return 'il y a ' + Math.floor(diff / 60) + ' min';
      if (diff < 86400) return 'il y a ' + Math.floor(diff / 3600) + ' h';
      if (diff < 2592000) return 'il y a ' + Math.floor(diff / 86400) + ' jours';
      if (diff < 31536000) return 'il y a ' + Math.floor(diff / 2592000) + ' mois';
      // Au-delà d'un an : la date exacte est plus informative que "il y a X ans"
      return 'le ' + d.toLocaleDateString('fr-FR');
    }

  // Convertit une durée en secondes vers "M:SS" ou "H:MM:SS"
  function secondsToDuration(total) {
    const s = parseInt(total, 10);
    if (isNaN(s) || s < 0) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
    return m + ':' + String(sec).padStart(2, '0');
  }

  // Échappement HTML basique (titres, messages d'erreur)
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Garde uniquement les URLs http(s) (sécurité pour <img src>)
  function safeImgUrl(url) {
    if (!url) return '';
    return (/^https?:\/\//.test(url)) ? escapeHtml(url) : '';
  }

  // Convertit une durée ISO 8601 (PT3M45S) en M:SS ou H:MM:SS
  function parseISODuration(iso) {
    if (!iso) return '';
    const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
    if (!m) return '';
    const h = parseInt(m[1] || '0', 10);
    const min = parseInt(m[2] || '0', 10);
    const s = parseInt(m[3] || '0', 10);
    if (h > 0) return h + ':' + String(min).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return min + ':' + String(s).padStart(2, '0');
  }

  // Extrait un videoId depuis une URL YouTube ou un ID brut.
  // Un ID YouTube brut fait exactement 11 caractères ; une chaîne plus courte
  // (ex. « africando ») reste donc une requête de recherche.
  // ⚠ Piège : un mot de recherche peut faire EXACTEMENT 11 caractères
  // (ex. « groundation »). Un ID réel est tiré d'un alphabet 64 caractères
  // (majuscules + minuscules + chiffres + -_) : la probabilité qu'il soit
  // composé uniquement de minuscules est quasi nulle (~0,04 %). On rejette
  // donc les chaînes 100 % minuscules — c'est une requête, pas un ID.
  function extractVideoId(input) {
    if (!input) return null;
    const s = String(input).trim();
    if (!s) return null;

    // ID brut YouTube (11 caractères, MAIS pas un simple mot tout minuscules).
    if (/^[a-zA-Z0-9_-]{11}$/.test(s) && !/^[a-z]+$/.test(s)) return s;

    // youtu.be/<id>
    let m = /youtu\.be\/([a-zA-Z0-9_-]{11})(?:[?&#/]|$)/.exec(s);
    if (m) return m[1];

    // youtube.com/watch?v=<id> (ou /shorts/<id>, /embed/<id>)
    m = /[?&]v=([a-zA-Z0-9_-]{11})(?:[?&#/]|$)/.exec(s)
      || /\/embed\/([a-zA-Z0-9_-]{11})(?:[?&#/]|$)/.exec(s)
      || /\/shorts\/([a-zA-Z0-9_-]{11})(?:[?&#/]|$)/.exec(s);
    if (m) return m[1];

    return null;
  }

  function extractResultVideoId(item) {
    if (!item) return '';
    // extractVideoId applique déjà le rejet des mots tout-minuscules :
    // on passe par lui pour TOUTES les sources (pas de raccourci regex).
    const candidates = [item.videoId, item.id, item.url];
    for (let i = 0; i < candidates.length; i++) {
      const id = extractVideoId(candidates[i]);
      if (id) return id;
    }
    return '';
  }

  // Lit la clé API depuis localStorage
  function getApiKey() {
    try { return localStorage.getItem(CFG.STORAGE_KEYS.API_KEY) || ''; }
    catch (e) { return ''; }
  }

  // Écrit / supprime la clé API dans localStorage
  function setApiKey(key) {
    try {
      if (key) localStorage.setItem(CFG.STORAGE_KEYS.API_KEY, key);
      else localStorage.removeItem(CFG.STORAGE_KEYS.API_KEY);
    } catch (e) { /* localStorage indisponible */ }
  }

  // Mode PipedSearch : forcer la recherche via l'API Piped même si une clé
  // API YouTube est configurée. Utile pour préserver le quota Google ou quand
  // l'API officielle est bloquée. Persisté en localStorage (global, pas par voie).
  function isPipedForced() {
    try { return localStorage.getItem(CFG.STORAGE_KEYS.FORCE_PIPED) === '1'; }
    catch (e) { return false; }
  }

  function setPipedForced(forced) {
    try {
      if (forced) localStorage.setItem(CFG.STORAGE_KEYS.FORCE_PIPED, '1');
      else localStorage.removeItem(CFG.STORAGE_KEYS.FORCE_PIPED);
    } catch (e) { /* ignore */ }
  }

  // Sauvegarde une valeur dans localStorage (best-effort)
  function persist(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (e) { /* ignore */ }
  }

  // ===== Rendu =====

  // Construit le DOM d'un résultat (bouton cliquable : vignette + titre + durée)
  function explicitSource(input) {
    try {
      const host = new URL(input).hostname;
      if (host === 'soundcloud.com' || host.endsWith('.soundcloud.com')) return 'soundcloud';
      if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) return 'youtube';
    } catch (_) {}
    return '';
  }

  function soundCloudResult(track) {
    if (!track || typeof track.id !== 'string' || !/^\d{1,20}$/.test(track.id)
      || explicitSource(track.url) !== 'soundcloud' || !track.url.startsWith('https://soundcloud.com/')) return null;
    const duration = Math.floor(track.duration || 0);
    return { ...track, provider: 'soundcloud', uploaderName: track.uploader,
      thumbnails: { medium: { url: track.thumbnailUrl } },
      duration: duration > 0 ? Math.floor(duration / 60) + ':' + String(duration % 60).padStart(2, '0') : '' };
  }

  function buildResultEl(video, onPick) {
    const card = document.createElement('div');
    card.className = 'search-result' + (video.isLive ? ' search-result-is-live' : '');
    card.dataset.videoId = video.id;
    if (video.provider === 'soundcloud') card.dataset.provider = 'soundcloud';

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'search-result-select';

    const thumbs = video.thumbnails || {};
    const thumb = thumbs.medium || thumbs.high || thumbs.default || {};
    const thumbUrl = safeImgUrl(thumb.url);
    if (window.I18n) window.I18n.bindAttribute(selectBtn, 'aria-label', 'tooltips.search.loadTrack', { track: video.title || '' });

    let html = thumbUrl
      ? '<img class="search-result-thumb" src="' + thumbUrl + '" alt="" loading="lazy" />'
      : '<div class="search-result-thumb search-result-thumb-empty" aria-hidden="true">🎵</div>';
    html += '<div class="search-result-info">';
    html += '<span class="search-result-title">' + escapeHtml(video.title) + '</span>';
    if (video.uploaderName) html += '<span class="search-result-uploader">' + escapeHtml(video.uploaderName) + '</span>';
    if (video.isLive) html += '<span class="search-result-live">🔴 EN DIRECT</span>';
    else if (video.duration) html += '<span class="search-result-duration">' + escapeHtml(video.duration) + '</span>';
    html += '</div>';
    selectBtn.innerHTML = html;

    const isSC = video.provider === 'soundcloud';
    const site = isSC ? 'SoundCloud' : 'YouTube';
    const youtubeLink = document.createElement('a');
    youtubeLink.className = 'search-result-youtube-link';
    youtubeLink.href = isSC ? video.url : 'https://www.youtube.com/watch?v=' + encodeURIComponent(video.id);
    youtubeLink.target = '_blank';
    youtubeLink.rel = 'noopener noreferrer';
    if (window.I18n) {
      window.I18n.bindAttribute(youtubeLink, 'aria-label', 'tooltips.search.openExternal', { site: site, id: video.id });
      window.I18n.bindAttribute(youtubeLink, 'title', 'tooltips.search.openExternal', { site: site, id: video.id });
    }
    youtubeLink.innerHTML = '<span class="youtube-play-icon" aria-hidden="true">▶</span>';

    card.appendChild(selectBtn);
    card.appendChild(youtubeLink);
    if (!isSC) card.addEventListener('pointerenter', function () {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(function () { showPopup(video, card); }, 500);
    });
    card.addEventListener('pointerleave', function () {
      clearTimeout(hoverTimer); hoverTimer = null; scheduleHidePopup();
    });
    if (!isSC) selectBtn.addEventListener('focus', function () { showPopup(video, card); });
    selectBtn.addEventListener('blur', hidePopup);
    youtubeLink.addEventListener('click', function (event) {
      const open = window.confirm('Ouvrir cette piste sur ' + site + ' dans un nouvel onglet ?\n\nID : ' + video.id);
      if (!open) event.preventDefault();
    });
    selectBtn.addEventListener('click', function () { onPick(video, selectBtn); });
    return card;
  }

  // ===== Popup d'info partagé (1 par panneau) =====

  let popupEl = null;       // élément DOM unique réutilisé pour ce panneau
  let popupScrollCleanup = null; // fonction de désabonnement au scroll
  let popupDescCtrl = null;     // AbortController du fetch description en cours
  let popupCurrentId = null;    // videoId affiché dans le popup courant
  let hoverTimer = null;        // timeout du debounce hover (500 ms)
  let popupHideTimer = null;    // délai avant fermeture du popup

  // Ferme immédiatement le popup dès qu'un clic/tap intervient ailleurs.
  // Un clic dans le popup lui-même reste autorisé pour sélectionner/copier
  // sa description ; le délai de fermeture ne sert alors que pour la sortie
  // par survol.
  document.addEventListener('pointerdown', function (event) {
    if (!popupEl || popupEl.hidden || popupEl.contains(event.target)) return;
    hidePopup();
  });

  function ensurePopup() {
    if (!popupEl || !popupEl.parentNode) {
      popupEl = document.createElement('div');
      popupEl.className = 'search-result-popup';
      popupEl.setAttribute('role', 'tooltip');
      popupEl.hidden = true;
      // On l'attache au body pour éviter les conflits d'overflow/position.
      // Le popup reste interactif afin de permettre la sélection/copie du
      // texte ; son survol annule le délai de fermeture.
      popupEl.addEventListener('pointerenter', function () {
        clearTimeout(popupHideTimer);
      });
      popupEl.addEventListener('pointerleave', scheduleHidePopup);
      document.body.appendChild(popupEl);
    }
    return popupEl;
  }

  function populatePopup(video) {
    const el = ensurePopup();
    const viewsStr = video.views ? formatViews(video.views) : '';
    // Date : le champ texte Piped ("3 years ago" en anglais) est ignoré si un
    // timestamp valide existe — formatUploadedDate produit du français fiable
    // et rejette les valeurs aberrantes (ex. -1 → "il y a 56 ans").
    const dateStr = formatUploadedDate(video.uploaded) || (video.uploadedDate || '');

    // Infos du popup servies par le CACHE (backend local /api/streams) :
    // si l'entrée PipedStreams contient déjà vues / date-ISO / description,
    // on les affiche SANS requête réseau supplémentaire (zéro fetch).
    let cachedPopup = null;
    try {
      const entry = window.PipedStreams && window.PipedStreams.getCachedStream
        ? window.PipedStreams.getCachedStream(video.id) : null;
      if (entry) cachedPopup = entry;
    } catch (_) { /* cache indisponible → comportement actuel */ }

    // Pas de doublon avec la carte (vignette/titre/uploader/durée) : on
    // n'affiche que les infos ABSENTES de la carte (vues, date, LIVE) +
    // la description complète YouTube (celle du "more" / "détails").
    let liveBadge = '';
    if (video.isLive) {
      liveBadge = '<span class="popup-live-badge">🔴 EN DIRECT</span>';
    }

    // Vues : cache d'abord, sinon la valeur du résultat de recherche.
    const viewsFinal = (cachedPopup && cachedPopup.views) ? cachedPopup.views : (video.views || 0);
    const viewsStrFinal = viewsFinal ? formatViews(viewsFinal) : '';
    // Date : cache d'abord (label français calculé), sinon la valeur du résultat.
    const dateStrFinal = (cachedPopup && cachedPopup.uploadDateLabel)
      ? cachedPopup.uploadDateLabel
      : (dateStr || ((cachedPopup && cachedPopup.uploadDate) ? cachedPopup.uploadDate : ''));

    let desc = '';
    // 1) Description déjà dans l'entrée cache → affichage direct (zéro fetch).
    if (cachedPopup && cachedPopup.description) {
      desc = '<div class="popup-desc">' + escapeHtml(cachedPopup.description) + '</div>';
      // On mémorise aussi dans descCache : showPopup ne relancera aucun fetch.
      descCache.set(video.id, cachedPopup.description);
    } else if (descCache.has(video.id)) {
      const cached = descCache.get(video.id);
      if (cached) desc = '<div class="popup-desc">' + escapeHtml(cached) + '</div>';
      // cache à '' → aucune description → pas de section
    } else {
      desc = '<div class="popup-desc popup-desc-loading">Description…</div>';
    }

    el.innerHTML = ''
      + '<div class="popup-head">'
      + (viewsStrFinal ? '<span class="popup-views">' + escapeHtml(viewsStrFinal) + '</span>' : '')
      + (dateStrFinal ? '<span class="popup-date">' + escapeHtml(dateStrFinal) + '</span>' : '')
      + liveBadge
      + '</div>'
      + desc;
    return el;
  }

  // Remplit la description dans le popup courant, ou retire le placeholder.
  function updatePopupDescription(text, el) {
    if (!el) return;
    const placeholder = el.querySelector('.popup-desc-loading');
    if (!text) {
      if (placeholder) placeholder.remove(); // pas de description → on n'affiche rien
      return;
    }
    const desc = document.createElement('div');
    desc.className = 'popup-desc';
    desc.textContent = text;
    if (placeholder) placeholder.replaceWith(desc);
    else el.appendChild(desc);
  }

  // Nettoie le HTML de la description Piped → texte brut lisible
  function cleanDescription(html) {
    if (!html) return '';
    const tmp = document.createElement('div');
    tmp.innerHTML = String(html);
    let text = tmp.textContent || '';
    text = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (text.length > 1500) text = text.slice(0, 1500).trimEnd() + '…';
    return text;
  }

  // Cache mémoire des descriptions par videoId (évite les re-fetchs)
  const descCache = new Map();

  // Description YouTube complète (celle qu'on voit sous "more" / "détails").
  // 1) Backend local /api/description/:id (yt-dlp --print description, même
  //    origine, fiable — cache 24 h côté serveur). Prioritaire.
  // 2) YouTube Data API (part=snippet) si une clé est configurée.
  // 3) Fallback : Piped /streams/{videoId} (cascade instances).
  // Renvoie '' si indisponible (le popup n'affiche alors aucune section).
  async function fetchDescription(videoId, signal) {
    if (descCache.has(videoId)) return descCache.get(videoId);

    // 0) Cache d'entrée PipedStreams : si la description y est déjà (servie
    //    par /api/streams — cache disque serveur), on la réutilise SANS
    //    requête réseau.
    try {
      const entry = window.PipedStreams && window.PipedStreams.getCachedStream
        ? window.PipedStreams.getCachedStream(videoId) : null;
      if (entry && entry.description) {
        descCache.set(videoId, entry.description);
        return entry.description;
      }
    } catch (_) { /* cache indisponible → on continue */ }

    // 1) Backend local (same-origin, yt-dlp sur l'IP de l'utilisateur,
    //    fiable — pas de 500 errors comme Piped)
    try {
      const res = await fetchWithTimeout('/api/description/' + encodeURIComponent(videoId), 15000, signal);
      if (res.ok) {
        const data = await res.json();
        const desc = data && data.description;
        if (desc) {
          descCache.set(videoId, desc);
          return desc;
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      // 4xx/5xx → fallback
    }

    // 2) YouTube Data API
    const apiKey = getApiKey();
    if (apiKey) {
      try {
        const url = API_BASE + '/videos?part=snippet&id=' + encodeURIComponent(videoId)
          + '&key=' + encodeURIComponent(apiKey);
        const res = await fetchWithTimeout(url, 8000, signal);
        if (res.ok) {
          const data = await res.json();
          const item = data && data.items && data.items[0];
          const desc = item && item.snippet && cleanDescription(item.snippet.description);
          if (desc) { descCache.set(videoId, desc); return desc; }
        }
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        // clé invalide / quota / réseau → on tente Piped
      }
    }

    // 3) Fallback Piped
    const instances = PIPED_INSTANCES || [];
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      try {
        const url = 'https://' + inst + '/streams/' + encodeURIComponent(videoId);
        const res = await fetchWithTimeout(url, Math.min(PIPED_INSTANCE_TIMEOUT_MS, 6000), signal);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const desc = cleanDescription(data.description);
        if (desc) {
          descCache.set(videoId, desc);
          return desc;
        }
        throw new Error('pas de description');
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        // instance suivante
      }
    }
    descCache.set(videoId, '');
    return '';
  }

  function showPopup(video, cardEl) {
    clearTimeout(popupHideTimer);
    const el = populatePopup(video);
    popupCurrentId = video.id;
    // Mesure avant positionnement
    el.hidden = false;
    const pw = el.offsetWidth;
    const ph = el.offsetHeight;
    const cr = cardEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Position : à droite de la carte, ou à gauche si débordement
    let left = cr.right + 8;
    if (left + pw > vw - 8) left = cr.left - pw - 8;
    // En dernier recours : centré sur la carte
    if (left < 8) left = (cr.left + cr.right - pw) / 2;
    left = Math.max(8, Math.min(left, vw - pw - 8));
    // Vertical : aligné sur le haut de la carte, ou remonté si débordement
    let top = cr.top;
    if (top + ph > vh - 8) top = vh - ph - 8;
    if (top < 8) top = 8;

    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';

    // Fermer au scroll (position fixe → décalage sinon)
    if (popupScrollCleanup) popupScrollCleanup();
    const onScroll = () => { hidePopup(); };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    popupScrollCleanup = () => window.removeEventListener('scroll', onScroll, { capture: true });

    // Description : affichée si déjà en cache (descCache OU entrée
    // PipedStreams — populatePopup les a synchronisées), sinon fetch. Le
    // popup peut changer de carte pendant le fetch → on vérifie l'id au
    // retour. Timeout 3 s : si le fetch est long (yt-dlp ~11 s, Piped
    // cascade ~20 s), on ne laisse pas le placeholder visible indéfiniment.
    if (!descCache.has(video.id)) {
      if (popupDescCtrl) { try { popupDescCtrl.abort(); } catch (_) {} }
      popupDescCtrl = new AbortController();
      const currentId = video.id;

      // Timeout de sécurité : retire le placeholder après 3 s
      const descTimeout = setTimeout(() => {
        if (popupEl && !popupEl.hidden && popupCurrentId === currentId) {
          const pl = popupEl.querySelector('.popup-desc-loading');
          if (pl) pl.remove();
        }
      }, 3000);

      fetchDescription(currentId, popupDescCtrl.signal)
        .then((text) => {
          clearTimeout(descTimeout);
          if (popupEl && !popupEl.hidden && popupCurrentId === currentId) {
            updatePopupDescription(text, popupEl);
          }
        })
        .catch(() => { clearTimeout(descTimeout); /* abort : popup déjà fermé */ });
    }
  }

  function hidePopup() {
    clearTimeout(popupHideTimer);
    popupHideTimer = null;
    clearTimeout(hoverTimer);
    hoverTimer = null;
    if (popupEl) popupEl.hidden = true;
    if (popupScrollCleanup) { popupScrollCleanup(); popupScrollCleanup = null; }
    if (popupDescCtrl) { try { popupDescCtrl.abort(); } catch (_) {} popupDescCtrl = null; }
    popupCurrentId = null;
  }

  // Laisse le popup visible quelques secondes après la sortie de la carte,
  // afin que l'utilisateur puisse déplacer la souris vers le texte et le
  // sélectionner/copier. Le popup reste pointer-events:none comme avant.
  function scheduleHidePopup() {
    clearTimeout(popupHideTimer);
    popupHideTimer = setTimeout(hidePopup, 4000);
  }

  // ===== Confirmation live stream =====

  function showStreamConfirm(el, onConfirm, onCancel) {
    hidePopup();
    el.innerHTML = ''
      + '<span class="confirm-icon">🔴</span>'
      + '<span class="confirm-text">Live stream — le chargement peut être long ou indéfini. Charger quand même ?</span>'
      + '<button class="confirm-btn confirm-yes" type="button">Charger</button>'
      + '<button class="confirm-btn confirm-no" type="button">Annuler</button>';

    el.querySelector('.confirm-no').addEventListener('click', function () {
      el.hidden = true;
      onCancel();
    });
    el.querySelector('.confirm-yes').addEventListener('click', function () {
      onConfirm();
    });
    el.hidden = false;
    el.querySelector('.confirm-no').focus();
  }

  // Rendu du panneau selon l'état UI (data-state sur .deck-results)
  function renderPanel(panelEl, state, payload) {
    panelEl.dataset.state = state;
    panelEl.innerHTML = '';

    switch (state) {
      case UI_STATE.IDLE:
        return;
      case UI_STATE.LOADING:
        panelEl.innerHTML = '<div class="search-state search-state-loading">⏳ Recherche en cours…</div>';
        return;
      case UI_STATE.RESULTS:
        // Les vidéos sont appendChild() après l'appel renderPanel(RESULTS)
        return;
      case UI_STATE.NO_RESULTS:
        panelEl.innerHTML = '<div class="search-state search-state-no-results">'
          + escapeHtml(payload || 'Aucun résultat pour cette recherche.') + '</div>';
        return;
      case UI_STATE.WARNING:
        panelEl.innerHTML = '<div class="search-state search-state-warning">⚠️ '
          + escapeHtml(payload || 'Avertissement.') + '</div>';
        return;
      case UI_STATE.ERROR:
        panelEl.innerHTML = '<div class="search-state search-state-error">⚠️ '
          + escapeHtml(payload || 'Erreur inconnue.') + '</div>';
        return;
    }
  }

  // Message d'avertissement inline (affiché au-dessus des résultats conservés,
  // par exemple quand une page suivante Piped échoue).
  function buildInlineWarning(message) {
    const div = document.createElement('div');
    div.className = 'search-state search-state-warning search-state-inline';
    div.textContent = '⚠️ ' + message;
    return div;
  }

  // ===== Appels API =====

  // /search?part=snippet&type=video&videoCategoryId=10&q=...&key=...
  async function callSearchApi(query, apiKey, signal, pageToken) {
    const params = new URLSearchParams({
      part: 'snippet',
      type: 'video',
      videoCategoryId: '10', // Musique
      q: query,
      // 12 = multiple de 3 : la grille (.deck-results, auto-fit ~190px) affiche
      // 3 colonnes à la largeur du popup ; 10 laissait la 4e ligne à 1 carte.
      maxResults: '12',
      key: apiKey,
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await fetch(API_BASE + '/search?' + params.toString(), { signal });
    if (!res.ok) {
      // On tente de lire le body d'erreur pour classer précisément
      let body = {};
      try { body = await res.json(); } catch (e) { /* body non JSON */ }
      const code = (body.error && body.error.code) || res.status;
      const reason = (body.error && body.error.message) || res.statusText;
      const err = new Error(reason);
      err.code = code;
      err.kind = 'api';
      throw err;
    }
    return res.json();
  }

  // /videos?part=contentDetails&id=ID1,ID2,... — pour les durées
  async function callVideosApi(videoIds, apiKey, signal) {
    if (!videoIds.length) return {};
    const params = new URLSearchParams({
      part: 'contentDetails',
      id: videoIds.join(','),
      key: apiKey,
    });
    const res = await fetch(API_BASE + '/videos?' + params.toString(), { signal });
    if (!res.ok) return {};
    const data = await res.json();
    const map = {};
    (data.items || []).forEach(function (item) {
      const iso = item.contentDetails && item.contentDetails.duration;
      map[item.id] = parseISODuration(iso);
    });
    return map;
  }

  // ===== Recherche sans clé via Piped API =====
  //
  // Piped est un frontend YouTube alternatif qui expose une API JSON publique
  // avec CORS activé. On n'a pas besoin de clé Google. On envoie la requête
  // de l'utilisateur, on récupère une liste de vidéos (videoId, titre,
  // vignette, durée, auteur), et on les affiche comme les résultats YouTube
  // Data API. Essai en cascade sur plusieurs instances (elles tombent souvent).

  // fetch() avec timeout : abandonne après ms millisecondes.
  function fetchWithTimeout(url, ms, signal) {
    // Combiner le signal d'abort externe (nouvelle recherche) avec un timeout
    // propre à cette instance : si le serveur ne répond pas vite, on passe à
    // la suivante plutôt que de bloquer l'utilisateur.
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, ms);
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', function () { ctrl.abort(); });
    }
    var fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
    return fetcher(url, {
      signal: ctrl.signal,
      headers: { 'Accept': 'application/json' },
    }).finally(function () { clearTimeout(timer); });
  }

  // Appelle une instance Piped et renvoie { videos, nextpage }.
  // - Sans nextpageToken : GET /search?q=… (première page)
  // - Avec nextpageToken : GET /nextpage/search?nextpage=…&q=… (page suivante,
  //   le token venant du champ `nextpage` de la page précédente).
  // Ref. OpenAPI Piped : /search et /nextpage/search (paramètres nextpage, q, filter).
  async function callPipedInstance(instance, query, signal, nextpageToken) {
    const url = nextpageToken
      ? 'https://' + instance + '/nextpage/search?nextpage=' + encodeURIComponent(nextpageToken)
        + '&q=' + encodeURIComponent(query) + '&filter=videos'
      : 'https://' + instance + '/search?q=' + encodeURIComponent(query) + '&filter=videos';
    const res = await fetchWithTimeout(url, PIPED_INSTANCE_TIMEOUT_MS, signal);
    if (!res.ok) {
      const err = new Error('Piped ' + instance + ' HTTP ' + res.status);
      err.code = res.status;
      throw err;
    }
    const data = await res.json();
    const items = (data && data.items) || [];
    const videos = items.map(function (it) {
      const id = extractResultVideoId(it);
      // La vignette passe souvent par un proxy Piped (proxy.<instance>/vi/ID/...).
      // On garde l'URL telle quelle (safeImgUrl validera le https://).
      // `duration === 0` (ou `isLive` vrai) = live stream : à signaler dans
      // l'UI (badge + popup) et à confirmer avant chargement (un live n'a pas
      // de fin — l'extraction serveur téléchargerait indéfiniment).
      const isLive = !!(it.isLive) || Number(it.duration) === 0;
      return {
        id: id,
        title: it.title || 'Sans titre',
        uploaderName: it.uploaderName || '',
        uploaderAvatar: it.uploaderAvatar || '',
        views: Number(it.views) || 0,
        uploaded: normalizeUploaded(it.uploaded),  // timestamp secondes (ou 0)
        uploadedDate: it.uploadedDate || '',      // texte déjà formaté par Piped
        isLive: isLive,
        thumbnails: {
          medium: it.thumbnail ? { url: it.thumbnail } : null,
          high: it.thumbnail ? { url: it.thumbnail } : null,
          default: it.thumbnail ? { url: it.thumbnail } : null,
        },
        duration: secondsToDuration(it.duration),
        durationSec: Number(it.duration) || 0,
      };
    }).filter(function (v) { return !!v.id; });
    // Token de page suivante (null sur la dernière page)
    return { videos: videos, nextpage: (data && data.nextpage) || null };
  }

  // Essaie chaque instance Piped en cascade, renvoie le premier résultat non
  // vide : { videos, nextpage, instance }. Si toutes échouent, lance une
  // erreur (kind 'network' ou 'piped-nextpage' si c'est une page suivante).
  // Pour une page suivante (nextpageToken fourni), on retente d'abord
  // l'instance qui a servi la page courante (le token vient d'elle), puis on
  // retombe sur la cascade si elle ne répond plus.
  async function callPipedSearch(query, signal, nextpageToken, preferredInstance) {
    const instances = PIPED_INSTANCES.slice();
    if (preferredInstance) {
      const idx = instances.indexOf(preferredInstance);
      if (idx > 0) {
        instances.splice(idx, 1);
        instances.unshift(preferredInstance);
      } else if (idx === -1) {
        instances.unshift(preferredInstance);
      }
    }
    let lastErr = null;
    for (let i = 0; i < instances.length; i++) {
      const instance = instances[i];
      try {
        const page = await callPipedInstance(instance, query, signal, nextpageToken);
        if (page.videos.length) {
          page.instance = instance; // première instance qui répond + résultats
          return page;
        }
        // instance OK mais 0 résultats → on continue au cas où une autre ait
        // une meilleure indexation (rare, mais coûte peu)
        lastErr = new Error('Piped ' + instance + ' : aucun résultat');
      } catch (err) {
        if (err && err.name === 'AbortError') throw err; // nouvelle recherche/recherche annulée
        lastErr = err;
        // instance suivante
      }
    }
    const err = new Error(lastErr ? lastErr.message : 'Toutes les instances Piped ont échoué.');
    // Kind 'piped*' → messages adaptés dans classifyError :
    // - première page : aucune instance n'a répondu
    // - page suivante : token possiblement invalide d'une instance à l'autre
    err.kind = nextpageToken ? 'piped-nextpage' : 'piped';
    throw err;
  }

  // Transforme une erreur brute en message localisé + type
  function classifyError(err) {
    if (err && err.name === 'AbortError') {
      return { kind: 'abort', message: '' };
    }
    if (err && err.code === 400) {
      return { kind: 'invalid-key', message: 'Clé API invalide. Vérifier la clé dans ⚙️ Paramètres.' };
    }
    if (err && (err.code === 403 || err.code === 429)) {
      return { kind: 'quota', message: 'Quota API dépassé ou clé non autorisée. Réessayer plus tard, '
        + 'ou utiliser une URL YouTube (youtu.be/…).' };
    }
    if (err && err.kind === 'api') {
      return { kind: 'api', message: 'Erreur API YouTube (' + err.code + '). Réessayer plus tard.' };
    }
    // Mode PipedSearch : échec du chargement d'une page suivante (les tokens
    // nextpage sont propres à chaque instance et peuvent expirer).
    if (err && err.kind === 'piped-nextpage') {
      return { kind: 'piped-nextpage', message: 'Page suivante indisponible via Piped '
        + '(instance injoignable ou token expiré). Réessayer avec › ou relancer la recherche.' };
    }
    // Mode PipedSearch : aucune instance publique n'a répondu.
    if (err && err.kind === 'piped') {
      return { kind: 'piped', message: 'Aucune instance publique Piped n\'a répondu (réseau ou CORS). '
        + 'Réessayer plus tard, ou coller directement une URL YouTube (youtu.be/…).' };
    }
    // Erreur réseau / CORS / CSP / fetch a échoué
    return { kind: 'network', message: 'Recherche impossible (réseau, CORS ou blocage CSP). '
      + 'Vérifier la connexion, ou retirer la clé API dans ⚙️ Paramètres pour '
      + 'chercher via Piped, ou coller directement une URL YouTube.' };
  }

  // ===== Factory par voie =====

  function createDeckSearch(deck, callbacks) {
    callbacks = callbacks || {};
    const onSelect = callbacks.onSelect || function () {};
    const onError = callbacks.onError || function () {};

    const panelEl = document.querySelector('.deck-results[data-deck="' + deck + '"]');
    const inputEl = document.querySelector('.search-input[data-deck="' + deck + '"]');
    const btnEl = document.querySelector('.search-btn[data-deck="' + deck + '"]');
    const modeBtnEl = document.querySelector('.search-mode-btn[data-deck="' + deck + '"]');
    const pipedBtnEl = document.querySelector('.search-piped-btn[data-deck="' + deck + '"]');
    const clearResultsBtnEl = document.querySelector('.deck-results-clear[data-deck="' + deck + '"]');

    if (!panelEl || !inputEl || !btnEl) {
      // Pas d'éléments DOM = on ne peut rien faire. Retourne une instance no-op.
      return {
        search: function () {},
        clear: function () {},
        setApiKey: setApiKey,
        getApiKey: getApiKey,
        UI_STATE: UI_STATE,
      };
    }

    let abortController = null;
    let catalog = 'youtube';
    let catalogToggle = false;
    let canPaste = function (source) { return source === catalog; };
    let soundCloudPanel = false;
    const soundCloudPreviews = new Set();
    let previewBatch = 0;
    let previewRequest;
    var prevPageToken = null;
    var nextPageToken = null;
    var lastQuery = '';
    // Pagination Piped : l'API n'offre que /nextpage/search (vers l'avant),
    // donc on garde l'historique des tokens des pages visitées + le cache de
    // leurs résultats pour pouvoir revenir en arrière (bouton ‹).
    // pipedHistory[i] = token permettant de (re)charger la page i (0 = page 1
    // = sentinelle PIPED_FIRST_PAGE, qui se recharge via /search).
    var pipedNextpage = null;
    var pipedInstance = null; // instance qui a servi la dernière page réseau
    var pipedHistory = [];
    var pipedPageIndex = 0;
    var pipedPageCache = []; // pipedPageCache[i] = vidéos de la page i
    var pipedCacheQuery = ''; // requête associée au cache
    var lastWasPiped = false; // les résultats affichés viennent de Piped
    var lastActiveId = null; // dernier videoId sélectionné (badge "En cours")
    const popup = document.createElement('div');
    popup.className = 'deck-results-popup';
    popup.id = 'deck-results-popup-' + deck;
    const anchor = document.createElement('div');
    anchor.className = 'deck-results-anchor';
    panelEl.before(anchor);
    anchor.appendChild(popup);
    popup.appendChild(panelEl);

    const confirmEl = document.createElement('div');
    confirmEl.className = 'search-result-confirm';
    confirmEl.setAttribute('role', 'group');
    if (window.I18n) window.I18n.bindAttribute(confirmEl, 'aria-label', 'tooltips.search.confirmLive');
    confirmEl.hidden = true;
    panelEl.before(confirmEl);

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'deck-results-toggle';
    toggleBtn.dataset.deck = deck;
    toggleBtn.setAttribute('aria-controls', popup.id);
    btnEl.after(toggleBtn);
    toggleBtn.addEventListener('click', function () { setCollapsed(!popup.hidden); });

    if (clearResultsBtnEl) clearResultsBtnEl.addEventListener('click', function () {
      clear();
      inputEl.focus({ preventScroll: true });
    });

    document.addEventListener('pointerdown', function (event) {
      if (popup.hidden || popup.contains(event.target) || popupEl?.contains(event.target)
          || toggleBtn.contains(event.target) || inputEl.contains(event.target)
          || btnEl.contains(event.target)) return;
      setCollapsed(true);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || event.defaultPrevented || popup.hidden) return;
      if (event.target.closest?.('[role="dialog"]')) return;
      setCollapsed(true);
    });

    function setState(state, payload) {
      previewRequest?.abort();
      hidePopup();
      confirmEl.hidden = true;
      renderPanel(panelEl, state, payload);
      popup.scrollTop = 0;
      syncToolbar(state);
      toggleBtn.hidden = state === UI_STATE.IDLE;
      if (state === UI_STATE.IDLE || state === UI_STATE.LOADING) {
        setCollapsed(state === UI_STATE.IDLE);
      }
      if (clearResultsBtnEl) clearResultsBtnEl.hidden = state === UI_STATE.IDLE;
    }

    function markPreviewOnly(id) {
      if (soundCloudPanel && soundCloudPreviews.size < 100) soundCloudPreviews.add(id);
      panelEl.querySelectorAll('.search-result[data-provider="soundcloud"]').forEach(card => {
        if (card.dataset.videoId !== id || card.querySelector('.search-result-preview')) return;
        const badge = document.createElement('span');
        badge.className = 'search-result-preview';
        badge.textContent = 'Extrait uniquement';
        card.querySelector('.search-result-info').appendChild(badge);
        const button = card.querySelector('.search-result-select');
        button.setAttribute('aria-label', button.getAttribute('aria-label') + ' — ' + badge.textContent);
      });
    }

    // Marque un résultat comme "en cours de lecture" (badge ▶).
    // Appelé après chaque sélection et au reload si lastVideoId est connu.
    function markActive(videoId) {
      if (!videoId) return;
      lastActiveId = videoId;
      panelEl.querySelectorAll('.search-result.is-active').forEach(function (el) {
        el.classList.remove('is-active');
        const badge = el.querySelector('.search-result-badge');
        if (badge) badge.remove();
      });
      const el = panelEl.querySelector('.search-result[data-video-id="' + videoId + '"]');
      if (!el) return;
      el.classList.add('is-active');
      // Ajoute un badge "▶ En cours" si pas déjà présent
      if (!el.querySelector('.search-result-badge')) {
        const badge = document.createElement('span');
        badge.className = 'search-result-badge';
        badge.textContent = '▶ En cours';
        el.appendChild(badge);
      }
    }

    // Barre d'outils du popup : pagination ‹ ›.
    var SVG_PREV = '<svg viewBox="0 0 12 12" width="12" height="12" fill="currentColor"><polygon points="10,1 2,6 10,11"/></svg>';
    var SVG_NEXT = '<svg viewBox="0 0 12 12" width="12" height="12" fill="currentColor"><polygon points="2,1 10,6 2,11"/></svg>';

    function createToolbar() {
      const toolbar = document.createElement('div');
      toolbar.className = 'deck-results-toolbar';
      toolbar.dataset.deck = deck;
      toolbar.hidden = true;

      var prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'deck-nav-btn deck-nav-prev';
      if (window.I18n) {
        window.I18n.bindAttribute(prevBtn, 'aria-label', 'tooltips.search.previous');
        window.I18n.bindAttribute(prevBtn, 'title', 'tooltips.search.previous');
      }
      prevBtn.innerHTML = SVG_PREV;
      prevBtn.addEventListener('click', function () { loadPage('prev'); });

      var nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'deck-nav-btn deck-nav-next';
      if (window.I18n) {
        window.I18n.bindAttribute(nextBtn, 'aria-label', 'tooltips.search.next');
        window.I18n.bindAttribute(nextBtn, 'title', 'tooltips.search.next');
      }
      nextBtn.innerHTML = SVG_NEXT;
      nextBtn.addEventListener('click', function () { loadPage('next'); });

      toolbar.appendChild(prevBtn);
      toolbar.appendChild(nextBtn);
      popup.prepend(toolbar);
      return toolbar;
    }

    const toolbar = createToolbar();

    function setCollapsed(collapsed) {
      if (collapsed && popup.contains(document.activeElement)) {
        (toggleBtn.hidden ? inputEl : toggleBtn).focus({ preventScroll: true });
      }
      if (collapsed) {
        previewRequest?.abort();
        hidePopup();
        confirmEl.hidden = true;
      }
      popup.hidden = collapsed;
      toggleBtn.textContent = collapsed ? '▼' : '▲';
      toggleBtn.setAttribute('aria-expanded', String(!collapsed));
      if (window.I18n) {
        var toggleTooltipKey = collapsed ? 'tooltips.search.showResults' : 'tooltips.search.hideResults';
        window.I18n.bindAttribute(toggleBtn, 'title', toggleTooltipKey, { deck: deck });
        window.I18n.bindAttribute(toggleBtn, 'aria-label', toggleTooltipKey, { deck: deck });
      }
    }

    function syncToolbar(state) {
      toolbar.hidden = state !== UI_STATE.RESULTS;
      var prevBtn = toolbar.querySelector('.deck-nav-prev');
      var nextBtn = toolbar.querySelector('.deck-nav-next');
      if (prevBtn) prevBtn.disabled = !prevPageToken;
      if (nextBtn) nextBtn.disabled = !nextPageToken;
    }

    // Charge la page précédente ou suivante.
    // - API YouTube : pageToken officiel (prev/next fournis par l'API).
    // - Piped : l'API ne va que vers l'avant (/nextpage/search), mais on
    //   conserve l'historique des tokens des pages visitées pour pouvoir
    //   revenir en arrière.
    function loadPage(direction) {
      if (!lastQuery) return;

      if (soundCloudPanel) {
        const page = direction === 'next' ? nextPageToken : prevPageToken;
        if (page) void searchSoundCloud(lastQuery, false, Number(page));
        return;
      }

      if (lastWasPiped) {
        var idx = pipedPageIndex + (direction === 'next' ? 1 : -1);
        var token = pipedHistory[idx];
        // Page suivante jamais visitée → token fourni par la page courante
        if (!token && direction === 'next' && pipedNextpage) token = pipedNextpage;
        if (!token) return;
        // (la sentinelle PIPED_FIRST_PAGE est convertie en page 1 par performSearch)
        performSearch(lastQuery, token);
        return;
      }

      var ytToken = (direction === 'next') ? nextPageToken : prevPageToken;
      if (!ytToken) return;
      performSearch(lastQuery, ytToken);
    }

    // Persistance de la dernière requête (par voie)
    function persistQuery(q) {
      const key = (deck === 'A') ? CFG.STORAGE_KEYS.LAST_QUERY_A : CFG.STORAGE_KEYS.LAST_QUERY_B;
      persist(key, q);
    }

    // Recherche via l'API YouTube Data officielle (clé utilisateur).
    // Retourne la liste de vidéos normalisées (peut être vide = aucun
    // résultat). Met à jour les tokens de pagination officiels.
    // Lève une erreur typée en cas d'échec : le caller décide s'il affiche
    // l'erreur ou s'il retombe sur Piped.
    async function searchViaYtApi(query, apiKey, signal, pageToken) {
      const data = await callSearchApi(query, apiKey, signal, pageToken);
      if (signal.aborted) return [];
      const items = (data && data.items) || [];
      const videoIds = items
        .map(function (i) { return i.id && i.id.videoId; })
        .filter(Boolean);
      if (!videoIds.length) return [];

      // Durées — best-effort (échec toléré)
      let durations = {};
      try {
        durations = await callVideosApi(videoIds, apiKey, signal);
      } catch (e) {
        if (e && e.name === 'AbortError') throw e; // nouvelle recherche
        // autre erreur → on continue sans les durées
      }

      if (signal.aborted) return [];
      nextPageToken = data.nextPageToken || null;
      prevPageToken = data.prevPageToken || null;
      return items
        .filter(function (i) { return i.id && i.id.videoId; })
        .map(function (i) {
          const id = i.id.videoId;
          const snip = (i.snippet) || {};
          const isLive = snip.liveBroadcastContent === 'live'
            || snip.liveBroadcastContent === 'upcoming';
          return {
            id: id,
            title: snip.title || 'Sans titre',
            uploaderName: snip.channelTitle || '',
            uploaderAvatar: '',
            views: 0, // non fourni par /search (uniquement /videos stats)
            uploaded: snip.publishedAt ? Math.floor(new Date(snip.publishedAt).getTime() / 1000) : 0,
            uploadedDate: '',
            isLive: isLive,
            thumbnails: snip.thumbnails || {},
            duration: durations[id] || '',
            durationSec: 0,
          };
        });
    }

    async function enrichPreviews(tracks) {
      if (!previewBatch || popup.hidden) return;
      const ids = [...new Set(tracks.map(track => track.id))].slice(0, previewBatch);
      const { signal } = previewRequest = new AbortController();
      try {
        const res = await window.LocalAPI.fetch('/api/sc/prefetch-flags', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }), signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (signal.aborted || !Array.isArray(data.previewOnly)) return;
        for (const id of data.previewOnly) if (ids.includes(id)) markPreviewOnly(id);
      } catch (_) { /* L’enrichissement ne doit pas bloquer la recherche. */ }
    }

    async function searchSoundCloud(query, direct, page = 1) {
      if (!soundCloudPanel || query !== lastQuery || direct) soundCloudPreviews.clear();
      lastQuery = direct ? '' : query;
      if (abortController) abortController.abort();
      abortController = new AbortController();
      const signal = abortController.signal;
      prevPageToken = nextPageToken = null;
      soundCloudPanel = true;
      setState(UI_STATE.LOADING);
      const url = direct ? '/api/sc/resolve?url=' + encodeURIComponent(query)
        : '/api/sc/search?q=' + encodeURIComponent(query) + (page === 1 ? '' : '&page=' + page);
      try {
        const res = await window.LocalAPI.fetch(url, { signal });
        const data = await res.json();
        if (signal.aborted) return;
        if (!res.ok) throw new Error(data.error || 'Recherche SoundCloud indisponible.');
        if (direct) {
          const track = soundCloudResult(data.track);
          if (!track) throw new Error('Piste SoundCloud introuvable.');
          setState(UI_STATE.IDLE);
          pickResult(track);
        } else {
          const tracks = (data.results || []).map(soundCloudResult).filter(Boolean);
          prevPageToken = page > 1 ? String(page - 1) : null;
          nextPageToken = data.nextCursor === String(page + 1) ? data.nextCursor : null;
          if (tracks.length || prevPageToken) {
            renderResults(tracks);
            if (tracks.length) void enrichPreviews(tracks);
            else panelEl.insertAdjacentElement('beforeend', buildInlineWarning('Aucun résultat supplémentaire.'));
          }
          else setState(UI_STATE.NO_RESULTS, 'Aucun résultat SoundCloud.');
        }
      } catch (err) {
        if (!signal.aborted) setState(UI_STATE.ERROR, err.message || 'Recherche SoundCloud indisponible.');
      }
    }

    async function performSearch(query, pageToken) {
      query = String(query || '').trim();
      // Sentinelle "page 1 Piped" → pas de token (on repasse par /search)
      if (pageToken === PIPED_FIRST_PAGE) pageToken = null;
      if (!query) {
        if (abortController) abortController.abort();
        setState(UI_STATE.IDLE);
        return;
      }

      const explicit = explicitSource(query);
      if (explicit && !canPaste(explicit)) {
        if (abortController) abortController.abort();
        setState(UI_STATE.ERROR, 'Ce lien ne peut pas être lu dans ce mode.');
        return;
      }
      if (explicit === 'soundcloud' || (catalog === 'soundcloud' && explicit !== 'youtube')) {
        return searchSoundCloud(query, explicit === 'soundcloud' || /^\d{1,20}$/.test(query));
      }
      soundCloudPanel = false;
      // 1) Fallback URL / ID brut : pas besoin de clé API (pas de pagination)
      const directId = extractVideoId(query);
      if (directId) {
        if (abortController) abortController.abort();
        persistQuery(query);
        prevPageToken = null;
        nextPageToken = null;
        pipedNextpage = null;
        pipedInstance = null;
        pipedHistory = [];
        pipedPageCache = [];
        pipedPageIndex = 0;
        lastWasPiped = false;
        setState(UI_STATE.IDLE);
        onSelect(directId);
        return;
      }

      // 2) Sinon, recherche par mot-clé.
      //    - Si l'utilisateur a configuré une clé API YouTube Data ET n'a pas
      //      basculé en mode PipedSearch → on utilise l'API officielle
      //      (résultats les plus pertinents pour la musique, pagination officielle).
      //    - Sinon (pas de clé OU mode PipedSearch activé) → API publique Piped
      //      (CORS activé, JSON propre, pas de quota). On obtient quand même
      //      videoId + titre + vignette + durée, comme avec l'API officielle.
      const apiKey = getApiKey();
      const forcePiped = isPipedForced();

      // Annuler une recherche précédente en cours
      if (abortController) abortController.abort();
      abortController = new AbortController();
      const signal = abortController.signal;

      setState(UI_STATE.LOADING);
      lastQuery = query;
      persistQuery(query);

      try {
        let videos = null;
        if (apiKey && !forcePiped) {
          // Recherche via l'API YouTube Data officielle (résultats musique,
          // pagination par pageToken).
          try {
            videos = await searchViaYtApi(query, apiKey, signal, pageToken);
            if (signal.aborted) return;
            lastWasPiped = false;
            if (!videos.length) {
              setState(UI_STATE.NO_RESULTS, 'Aucun résultat pour « ' + query + ' ».');
              return;
            }
          } catch (e) {
            if (signal.aborted) return;
            if (e && e.name === 'AbortError') throw e;
            // Clé invalide / quota / erreur explicite de l'API → message dédié.
            if (e && (e.code === 400 || e.code === 403 || e.code === 429 || e.kind === 'api')) throw e;
            // Réseau, CSP ou proxy bloquant googleapis : on ne laisse pas la
            // recherche dans une impasse, on retombe sur Piped.
            videos = null;
          }
        }
        if (!videos) {
          // Pas de clé API, OU mode PipedSearch activé par l'utilisateur :
          // API publique Piped. Pagination via /nextpage/search, uniquement
          // vers l'avant côté API → l'historique pipedHistory permet le ‹.
          lastWasPiped = true;

          // Nouvelle recherche (page 1) : réinitialiser historique + cache
          if (!pageToken) {
            pipedHistory = [PIPED_FIRST_PAGE];
            pipedPageCache = [];
            pipedCacheQuery = query;
          }

          // Page déjà visitée ET en cache → restitution immédiate, pas d'appel réseau
          const visitedIdx = pageToken ? pipedHistory.indexOf(pageToken) : 0;
          if (visitedIdx >= 0 && pipedPageCache[visitedIdx] && pipedCacheQuery === query) {
            pipedPageIndex = visitedIdx;
            // Le token "page suivante" : celui historisé si on a déjà avancé
            // depuis cette page, sinon celui renvoyé lors de sa première charge
            nextPageToken = pipedHistory[visitedIdx + 1] || pipedNextpage;
            prevPageToken = visitedIdx > 0 ? pipedHistory[visitedIdx - 1] : null;
            renderResults(pipedPageCache[visitedIdx]);
            return;
          }

          const page = await callPipedSearch(query, signal, pageToken, pipedInstance);
          if (signal.aborted) return;
          pipedNextpage = page.nextpage;
          pipedInstance = page.instance;
          videos = page.videos;

          if (!videos.length) {
            setState(UI_STATE.NO_RESULTS, 'Aucun résultat pour « ' + query + ' ».');
            return;
          }

          // Historique : index de la page chargée + token pour la suivante
          if (pageToken) {
            pipedPageIndex = visitedIdx >= 0 ? visitedIdx : pipedHistory.length;
          } else {
            pipedPageIndex = 0;
          }
          pipedHistory[pipedPageIndex] = pageToken || PIPED_FIRST_PAGE;
          pipedPageCache[pipedPageIndex] = videos;
          if (pipedNextpage && !pipedHistory[pipedPageIndex + 1]) {
            pipedHistory[pipedPageIndex + 1] = pipedNextpage;
          }
          prevPageToken = pipedPageIndex > 0 ? pipedHistory[pipedPageIndex - 1] : null;
          nextPageToken = pipedHistory[pipedPageIndex + 1] || null;
        }

        if (!videos.length) {
          setState(UI_STATE.NO_RESULTS, 'Aucun résultat pour « ' + query + ' ».');
          return;
        }

        if (signal.aborted) return;
        renderResults(videos);
        const local = window.LocalAPI;
        if (local && local.available()) {
          // Envoyer les IDs par lots, sans attendre le serveur ni transmettre la clé API.
          for (let offset = 0; offset < videos.length; offset += 20) {
            const ids = videos.slice(offset, offset + 20).map(v => v.id);
            void local.fetch('/api/prefetch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids }),
              signal: signal,
            }).catch(() => {});
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        const info = classifyError(err);
        if (info.kind === 'abort') return; // silencieux, une nouvelle requête a pris le relais
        // Quota / rate limiting : non bloquant. L'utilisateur peut retenter
        // ou coller une URL directement. On affiche un warning, pas une erreur.
        if (info.kind === 'quota') {
          setState(UI_STATE.WARNING, info.message);
          onError(info);
          return;
        }
        // Échec d'un changement de page en mode Piped : on ne perd pas les
        // résultats déjà affichés, on affiche juste un avertissement au-dessus.
        if (info.kind === 'piped-nextpage' && panelEl.querySelectorAll('.search-result').length) {
          panelEl.insertAdjacentElement('afterbegin', buildInlineWarning(info.message));
          syncToolbar(UI_STATE.RESULTS); // toolbar reste visible, ‹ › reflètent l'état courant
          onError(info);
          return;
        }
        // Échec Piped sur la première page : ce n'est pas une erreur de
        // lecture du deck. Le panneau de recherche doit rester le seul endroit
        // qui informe l'utilisateur, sous forme d'avertissement non bloquant.
        if (info.kind === 'piped') {
          setState(UI_STATE.WARNING, info.message);
          onError(info);
          return;
        }
        setState(UI_STATE.ERROR, info.message);
        onError(info);
      }
    }

    // Affiche une page Piped (du cache, sans appel réseau)
    function renderResults(videos) {
      setState(UI_STATE.RESULTS);
      videos.forEach(function (v) {
        panelEl.appendChild(buildResultEl(v, pickResult));
      });
      if (soundCloudPanel) soundCloudPreviews.forEach(markPreviewOnly);
      if (lastActiveId) markActive(lastActiveId);
    }

    function pickResult(video, button) {
      if (video.provider === 'soundcloud') {
        setCollapsed(true);
        onSelect(video.id, { provider: 'soundcloud', title: video.title, uploader: video.uploaderName,
          url: video.url, thumbnailUrl: video.thumbnailUrl });
        return;
      }
      if (!extractVideoId(video.id)) return;
      function select() {
        setCollapsed(true);
        onSelect(video.id, {
          title: video.title,
          uploader: video.uploaderName,
          thumbnailUrl: safeImgUrl(video.thumbnails.medium?.url),
        });
        markActive(video.id);
      }
      if (video.isLive) {
        showStreamConfirm(confirmEl, select, function () { button.focus({ preventScroll: true }); });
      } else {
        select();
      }
    }

    function clear(keepQuery) {
      if (abortController) abortController.abort();
      prevPageToken = null;
      nextPageToken = null;
      pipedNextpage = null;
      pipedInstance = null;
      pipedHistory = [];
      pipedPageCache = [];
      pipedPageIndex = 0;
      pipedCacheQuery = '';
      lastWasPiped = false;
      lastQuery = '';
      soundCloudPanel = false;
      soundCloudPreviews.clear();
      setState(UI_STATE.IDLE);
      if (!keepQuery) inputEl.value = '';
    }

    // Wire input + bouton
    inputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        performSearch(inputEl.value);
      }
    });
    btnEl.addEventListener('click', function () {
      performSearch(inputEl.value);
    });

    // ===== Bouton bascule mode PipedSearch =====
    //
    // Deux boutons distincts dans la rangée recherche :
    //  - `.search-mode-btn`  = catalogue YT ↔ SC (DJ uniquement) ;
    //  - `.search-piped-btn` = forcer la recherche via l'API Piped même quand
    //    une clé API YouTube est configurée. Visible seulement avec une clé
    //    (sans clé, Piped est déjà le seul chemin) et en catalogue YouTube.
    // Ils coexistent en DJ : le catalogue ne doit pas voler le choix Piped.
    function syncCatalogButton() {
      if (!modeBtnEl) return;
      modeBtnEl.hidden = !catalogToggle;
      if (!catalogToggle) return;
      modeBtnEl.textContent = catalog === 'soundcloud' ? 'SC' : 'YT';
      var catalogName = catalog === 'soundcloud' ? 'SoundCloud' : 'YouTube';
      if (window.I18n) window.I18n.bindAttribute(modeBtnEl, 'title', 'tooltips.search.catalogToggle', { catalog: catalogName });
      modeBtnEl.setAttribute('aria-pressed', catalog === 'soundcloud' ? 'true' : 'false');
      if (window.I18n) window.I18n.bindAttribute(modeBtnEl, 'aria-label', 'tooltips.search.catalogToggle', { catalog: catalogName });
    }

    function syncPipedButton() {
      if (!pipedBtnEl) return;
      const hasKey = catalog === 'youtube' && !!getApiKey();
      const forced = isPipedForced();
      pipedBtnEl.hidden = !hasKey;
      pipedBtnEl.setAttribute('aria-pressed', forced ? 'true' : 'false');
      if (!hasKey) return;
      if (window.I18n) {
        const label = pipedBtnEl.querySelector('.piped-mode-label');
        if (label) window.I18n.bindText(label, forced ? 'search.pipedModeEnabled' : 'search.youtubeMode');
        var pipedTooltipKey = forced ? 'tooltips.search.pipedApi' : 'tooltips.search.youtubeApi';
        window.I18n.bindAttribute(pipedBtnEl, 'title', pipedTooltipKey);
        window.I18n.bindAttribute(pipedBtnEl, 'aria-label', pipedTooltipKey);
      }
    }

    // Nom historique conservé : `app.js` et les tests appellent syncModeButton().
    function syncModeButton() {
      syncCatalogButton();
      syncPipedButton();
    }

    if (modeBtnEl) {
      modeBtnEl.addEventListener('click', function () {
        if (!catalogToggle) return;
        setCatalog(catalog === 'soundcloud' ? 'youtube' : 'soundcloud', true, canPaste);
      });
    }
    if (pipedBtnEl) {
      pipedBtnEl.addEventListener('click', function () {
        setPipedForced(!isPipedForced());
        syncPipedButton();
      });
    }
    syncModeButton();

    function setCatalog(source, toggle, accepts, batch = previewBatch) {
      clear(true);
      previewBatch = batch;
      lastActiveId = null;
      catalog = source;
      catalogToggle = toggle;
      canPaste = accepts || function (value) { return value === catalog; };
      inputEl.placeholder = catalog === 'soundcloud' ? 'Rechercher sur SoundCloud ou coller un lien…' : originalPlaceholder;
      syncModeButton();
    }
    const originalPlaceholder = inputEl.placeholder;

    // État initial = idle (data-state pour le CSS)
    setState(UI_STATE.IDLE);

    return {
      search: performSearch,
      setCatalog: setCatalog,
      clear: clear,
      markActive: markActive,
      markPreviewOnly: markPreviewOnly,
      setApiKey: setApiKey,
      getApiKey: getApiKey,
      syncModeButton: syncModeButton,
      UI_STATE: UI_STATE,
    };
  }

  // ===== API publique =====
  window.YTSearch = {
    create: createDeckSearch,
    extractVideoId: extractVideoId,
    parseISODuration: parseISODuration,
    getApiKey: getApiKey,
    setApiKey: setApiKey,
    isPipedForced: isPipedForced,
    setPipedForced: setPipedForced,
    UI_STATE: UI_STATE,
  };
})();
