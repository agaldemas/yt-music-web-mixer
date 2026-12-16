/* English summary: Render and handle per-deck transport controls and now-playing information. */
/* deck-controls.js — UI de transport par voie (lecture/pause, seek, temps,
 * now-playing) pour le mode Piped Audio ET le mode IFrame.
 *
 * Pourquoi ce module : en mode Piped, l'élément <audio> est invisible
 * (display:none, pas de controls natifs). Il n'y a donc AUCUN chrome de
 * lecteur — l'utilisateur ne peut ni voir la progression ni reprendre/mettre
 * en pause. Ce module fournit une UI de transport commune aux deux modes,
 * pilotée par l'interface unifiée du lecteur (playVideo/pauseVideo/seekTo,
 * getCurrentTime/getDuration/getPlayerState).
 *
 * API :
 *   DeckTransport.bind(deck, { getPlayer, getReady })
 *     Rattache les éléments DOM du deck (cherchés via [data-deck="<deck>"]),
 *     câble le bouton play/pause + le slider de seek, et stocke les accesseurs.
 *       - getPlayer() : retourne le wrapper lecteur courant (Piped ou IFrame),
 *                       ou null. Comme le wrapper change à chaque bascule de
 *                       mode, on lit toujours l'accesseur plutôt que la valeur.
 *       - getReady()  : true si le lecteur courant est prêt à jouer.
 *   DeckTransport.onStateChange(deck, state)
 *     Notifié par app.js à chaque transition d'état (PLAYING/PAUSED/…).
 *     Met à jour l'icône play/pause + le spinner de buffering immédiatement.
 *   DeckTransport.setNowPlaying(deck, info)
 *     Affiche les métadonnées du morceau courant : { title, uploader,
 *     thumbnailUrl, modeLabel }. Cache le bloc si info est null.
 *   DeckTransport.start()
 *     Lance la boucle de rafraîchissement (requestAnimationFrame throttlé à
 *     ~7 Hz) qui met à jour la barre de seek + les temps, sauf pendant que
 *     l'utilisateur fait glisser le curseur.
 *
 * Conventions : IIFE, vanilla JS, camelCase, window.DeckTransport exposé.
 */

(function () {
  // États unifiés (mêmes valeurs que YTWrapper.STATE / AudioPlayer.STATE).
  var STATE = (window.YTWrapper && window.YTWrapper.STATE) || {
    UNSTARTED: -1,
    ENDED: 0,
    PLAYING: 1,
    PAUSED: 2,
    BUFFERING: 3,
    CUED: 5,
  };

  var POLL_MS = 140;            // ~7 Hz : fluide pour la seek bar sans lourdeur
  var controllers = { A: null, B: null };
  var rafId = null;

  // Formats audio locaux qui ouvrent le popup d'identification. La liste vit
  // dans `js/audio-info.js` ; sans ce module, on retombe sur le MP3.
  function isLocalAudio(name) {
    if (window.AudioInfo && typeof window.AudioInfo.isAudioFile === 'function') return window.AudioInfo.isAudioFile(name);
    return /\.mp3$/i.test(String(name || ''));
  }

  // Formate des secondes en "M:SS" ou "H:MM:SS".
  function fmtTime(sec) {
    var s = Number(sec);
    if (!isFinite(s) || s < 0) s = 0;
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec2 = Math.floor(s % 60);
    var mm = (h > 0 ? String(m).padStart(2, '0') : String(m));
    var ss = String(sec2).padStart(2, '0');
    return h > 0 ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
  }

  function $(sel, deck) {
    return document.querySelector(sel + '[data-deck="' + deck + '"]');
  }

  // Rattache les éléments + écouteurs pour un deck.
  function bind(deck, opts) {
    opts = opts || {};
    var getPlayer = opts.getPlayer || function () { return null; };
    var getReady = opts.getReady || function () { return false; };

    var root = $('.deck-transport', deck);
    var playBtn = root ? root.querySelector('.dt-play') : null;
    var seek = root ? root.querySelector('.dt-seek') : null;
    var currentEl = root ? root.querySelector('.dt-current') : null;
    var durationEl = root ? root.querySelector('.dt-duration') : null;
    var iconEl = playBtn ? playBtn.querySelector('.dt-icon') : null;

    var npRoot = $('.deck-nowplaying', deck);
    var npThumb = npRoot ? npRoot.querySelector('.np-thumb') : null;
    var npTitle = npRoot ? npRoot.querySelector('.np-title') : null;
    var npMeta = npRoot ? npRoot.querySelector('.np-meta') : null;
    var npActions = npRoot ? npRoot.querySelector('.np-actions') : null;
    var npInfoBtn = npRoot ? npRoot.querySelector('.np-info-btn') : null;

    var c = {
      deck: deck,
      getPlayer: getPlayer,
      getReady: getReady,
      els: {
        root: root, playBtn: playBtn, seek: seek,
        currentEl: currentEl, durationEl: durationEl, iconEl: iconEl,
        npRoot: npRoot, npThumb: npThumb, npTitle: npTitle, npMeta: npMeta,
        npInfoBtn: npInfoBtn, npActions: npActions,
      },
      dragging: false,    // vrai pendant que l'utilisateur glisse le curseur
      lastState: STATE.UNSTARTED,
    };
    controllers[deck] = c;

    // --- Bouton play / pause ---
    // On bascule entre lecture et pause selon l'état courant. Pour éviter que
    // l'icône reste désynchronisée (ex: play() rejeté par autoplay, ou
    // transition PLAYING→BUFFERING→PLAYING qui lisse mal), on met à jour
    // l'icône de façon optimiste juste après le clic, puis l'événement réel
    // (onStateChange) confirmera/rectifiera.
    if (playBtn) {
      playBtn.addEventListener('click', function () {
        var p = getPlayer();
        if (!p || !getReady()) return;
        var st = (typeof p.getPlayerState === 'function') ? p.getPlayerState() : STATE.UNSTARTED;
        if (st === STATE.PLAYING || st === STATE.BUFFERING) {
          if (typeof p.pauseVideo === 'function') p.pauseVideo();
          // Optimiste : on affiche 'play' (PAUSED) tout de suite, y compris
          // si on était en BUFFERING (sinon le spinner restait bloqué tant
          // que l'événement 'pause' réel n'arrivait pas — or un <audio> en
          // attente de buffer peut tarder à émettre 'pause' après pause()).
          c.lastState = STATE.PAUSED;
          renderState(c);
        } else {
          if (typeof p.playVideo === 'function') {
            var ret = p.playVideo();
            // Optimiste : on passe en BUFFERING (icône pause + spinner)
            // pendant que le play() se résout. Si ça échoue (autoplay
            // bloqué), playVideo() re-signale PAUSED → onStateChange
            // rectifiera l'icône.
            c.lastState = STATE.BUFFERING;
            renderState(c);
            if (ret && typeof ret.catch === 'function') {
              ret.catch(function () {
                // play() rejeté : on revient à PAUSED.
                c.lastState = STATE.PAUSED;
                renderState(c);
              });
            }
          }
        }
      });
    }    // --- Slider de seek ---
    // 'input' = glisser en cours (on prévisualise le temps sans appliquer),
    // 'change' = relâchement (on applique le seek). On ignore les mises à jour
    // automatiques de la valeur tant que l'utilisateur glisse (sinon le curseur
    // saute sous son doigt).
    if (seek) {
      seek.addEventListener('input', function () {
        c.dragging = true;
        var val = Number(seek.value) || 0;
        if (currentEl) currentEl.textContent = fmtTime(val);
      });
      seek.addEventListener('change', function () {
        var val = Number(seek.value) || 0;
        var p = getPlayer();
        if (p && getReady() && typeof p.seekTo === 'function') {
          p.seekTo(val);
        }
        // On relâche après un court délai pour laisser le seek s'appliquer
        // (sinon la loop remet la vieille position avant que currentTime ait bougé).
        setTimeout(function () { c.dragging = false; }, 220);
      });
      // Sécurité : si l'utilisateur quitte le slider en glissant (blur), on débloque.
      seek.addEventListener('blur', function () { c.dragging = false; });
    }

    // Échap ferme le popup description s'il est ouvert (geste global).
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeAllDescPopups();
    });

    // Initialise l'icône.
    renderState(c);
  }

  // Met à jour l'icône play/pause + le spinner selon l'état.
  function renderState(c) {
    if (!c.els.iconEl) return;
    var icon = '▶';            // lecture (click = play)
    var buffering = false;
    if (c.lastState === STATE.PLAYING) { icon = '⏸'; }         // click = pause
    else if (c.lastState === STATE.BUFFERING) { buffering = true; icon = '⏸'; }
    else if (c.lastState === STATE.ENDED) { icon = '↻'; }      // click = replay
    c.els.iconEl.textContent = icon;
    if (c.els.root) c.els.root.classList.toggle('is-buffering', buffering);
  }

  // Notifié par app.js à chaque changement d'état du lecteur.
  // On accepte Toutes les transitions y compris vers le même état que le
  // précédent (utile quand l'état optimiste posé au clic diffère de l'état
  // réel confirmé par l'<audio>).
  function onStateChange(deck, st) {
    var c = controllers[deck];
    if (!c) return;
    c.lastState = (typeof st === 'number') ? st : STATE.UNSTARTED;
    renderState(c);
  }

  // Affiche / cache le bloc now-playing.
  function setNowPlaying(deck, info) {
    var c = controllers[deck];
    if (!c || !c.els.npRoot) return;
    if (!info) {
      c.els.npRoot.hidden = true;
      return;
    }
    c.els.npRoot.hidden = false;
    var prev = c.nowPlaying;
    if (prev && ['id', 'title', 'uploader', 'thumbnailUrl', 'modeLabel', 'sourceKind', 'fileName'].every(function (key) {
      return prev[key] === info[key];
    })) return;
    c.nowPlaying = info;
    // Popup description : attaché au <body> (overlay global), recréé à
    // chaque morceau. Un descendant du deck serait piégé dans le contexte
    // d'empilement du deck (platine/analyser plus hauts) → mauvais z-order.
    if (c.npDesc) c.npDesc.remove();
    var npDesc = document.createElement('div');
    npDesc.className = 'np-desc';
    npDesc.setAttribute('role', 'dialog');
    npDesc.style.position = 'fixed';
    npDesc.style.zIndex = '1000';

    // En-tête du popup : bouton "X" de fermeture (aligné à droite).
    var npDescHead = document.createElement('div');
    npDescHead.className = 'np-desc-head';
    var npDescClose = document.createElement('button');
    npDescClose.type = 'button';
    npDescClose.className = 'np-desc-close';
    npDescClose.textContent = '✕';
    if (window.I18n) {
      window.I18n.bindAttribute(npDescClose, 'aria-label', 'tooltips.nowPlaying.closeDescriptionAria');
      window.I18n.bindAttribute(npDescClose, 'title', 'tooltips.nowPlaying.closeDescription');
    }
    npDescClose.addEventListener('click', function () { hideDesc(c); });
    npDescHead.appendChild(npDescClose);

    // Corps : texte de la description (scrollable si trop long).
    var npDescBody = document.createElement('div');
    npDescBody.className = 'np-desc-body';

    npDesc.appendChild(npDescHead);
    npDesc.appendChild(npDescBody);
    // Fiche technique du flux, sous la description (remplie à l'ouverture).
    var npDescTech = document.createElement('div');
    npDescTech.className = 'np-desc-tech';
    npDescTech.hidden = true;
    npDesc.appendChild(npDescTech);
    document.body.appendChild(npDesc);
    c.npDesc = npDesc;
    c.npDescBody = npDescBody;
    c.npDescTech = npDescTech;
    c._npDescId = info.id || '';
    c._npDescText = '';
    c._npDescFailed = false;
    c._npTechId = '';
    // Titre : texte (ellipsis). Le bouton YouTube est dans .np-actions,
    // au-dessus du bouton info "!" (colonne alignée à droite).
    if (c.els.npTitle) {
      var titleSpan = c.els.npTitle.querySelector('.np-title-text');
      if (!titleSpan) {
        c.els.npTitle.innerHTML = '';
        titleSpan = document.createElement('span');
        titleSpan.className = 'np-title-text';
        c.els.npTitle.appendChild(titleSpan);
      }
      titleSpan.textContent = info.title || '—';
    }
    // Boutons d'action alignés à droite : YouTube (haut) + info "!" (dessous).
    if (c.els.npActions) {
      var act = c.els.npActions;
      act.innerHTML = '';
      c.els.npInfoBtn = null;
      const isSoundCloud = info.provider === 'soundcloud';
      const site = isSoundCloud ? 'SoundCloud' : 'YouTube';
      if (info.id && (!isSoundCloud || /^https:\/\/soundcloud\.com\//.test(info.url))) {
        var ytBtn = document.createElement('a');
        ytBtn.className = 'search-result-youtube-link';
        ytBtn.href = isSoundCloud ? info.url : 'https://www.youtube.com/watch?v=' + encodeURIComponent(info.id);
        ytBtn.target = '_blank';
        ytBtn.rel = 'noopener noreferrer';
        if (window.I18n) {
          window.I18n.bindAttribute(ytBtn, 'aria-label', 'tooltips.search.openExternal', { site: site, id: info.id });
          window.I18n.bindAttribute(ytBtn, 'title', 'tooltips.search.openExternal', { site: site, id: info.id });
        }
        ytBtn.innerHTML = '<span class="youtube-play-icon" aria-hidden="true">▶</span>';
        if (!isSoundCloud) ytBtn.addEventListener('click', function (e) {
          if (!window.confirm('Ouvrir cette vidéo YouTube dans un nouvel onglet ?\n\nID : ' + info.id)) {
            e.preventDefault();
          }
        });
        act.appendChild(ytBtn);
        c.npYtBtn = ytBtn;
        if (!isSoundCloud) {
          var infoBtn = document.createElement('button');
          infoBtn.type = 'button';
          infoBtn.className = 'np-info-btn';
          infoBtn.textContent = '!';
          if (window.I18n) {
            window.I18n.bindAttribute(infoBtn, 'aria-label', 'tooltips.nowPlaying.showDescription');
            window.I18n.bindAttribute(infoBtn, 'title', 'tooltips.nowPlaying.showDescription');
          }
          infoBtn.addEventListener('click', function () { toggleDesc(c); });
          act.appendChild(infoBtn);
          c.els.npInfoBtn = infoBtn;
        }
      } else {
        c.npYtBtn = null;
        c.els.npInfoBtn = null;
      }
      if (info.sourceKind === 'local' && isLocalAudio(info.fileName) && c.els.npActions) {
        var identifyBtn = document.createElement('button');
        identifyBtn.type = 'button';
        identifyBtn.id = 'deck-identify-song-' + c.deck.toLowerCase();
        identifyBtn.dataset.deck = c.deck;
        identifyBtn.className = 'np-identify-btn';
        identifyBtn.textContent = '🔎';
        identifyBtn.setAttribute('aria-haspopup', 'dialog');
        if (window.I18n) {
          window.I18n.bindAttribute(identifyBtn, 'aria-label', 'tooltips.deck.identifySongAria');
          window.I18n.bindAttribute(identifyBtn, 'title', 'tooltips.deck.identifySong');
        }
        identifyBtn.addEventListener('click', function () {
          if (window.IdentifySong && typeof window.IdentifySong.identify === 'function') window.IdentifySong.identify(c.deck);
        });
        c.els.npActions.appendChild(identifyBtn);
      }
    }
    if (c.els.npMeta) {
      c.els.npMeta.textContent = info.uploader || '';
      if (info.uploader && info.modeLabel) c.els.npMeta.appendChild(document.createElement('br'));
      if (info.modeLabel) c.els.npMeta.append(info.modeLabel);
    }
    if (c.els.npThumb) {
      if (info.thumbnailUrl) {
        c.els.npThumb.src = info.thumbnailUrl;
        c.els.npThumb.hidden = false;
      } else {
        c.els.npThumb.hidden = true;
      }
    }

  }

  // Bascule le popup description ouvert/fermé, et charge la description
  // une seule fois par morceau (cache sur c). Le texte va dans le corps
  // (.np-desc-body) pour préserver l'en-tête avec le bouton "X".
  // Traduction locale : I18n si présent, clé brute sinon (dégradation lisible).
  function tr(key, values) {
    var text = (window.I18n && typeof window.I18n.t === 'function') ? window.I18n.t(key) : key;
    if (values) Object.keys(values).forEach(function (name) {
      text = String(text).split('{{' + name + '}}').join(String(values[name]));
    });
    return text;
  }

  // Fiche technique du flux : MP3 du cache local si présent (mêmes champs que
  // le popup d'identification), sinon mention explicite qu'aucun fichier local
  // n'existe. Lu une seule fois par morceau, à l'ouverture du popup.
  function renderTech(c) {
    var box = c.npDescTech;
    if (!box) return;
    var np = c.nowPlaying || {};
    var id = String(np.id || c._npDescId || '');
    if (!id || np.sourceKind === 'local') { box.hidden = true; return; }
    box.hidden = false;
    if (c._npTechId === id && box.childNodes.length) return;
    c._npTechId = id;
    box.textContent = '';
    var heading = document.createElement('h4');
    heading.className = 'np-desc-tech-title';
    heading.textContent = tr('deck.streamInfo');
    box.appendChild(heading);
    var note = document.createElement('p');
    note.className = 'np-desc-tech-note';
    note.textContent = tr('deck.streamInfoLoading');
    box.appendChild(note);

    function finish(text) {
      if (c._npTechId !== id) return;
      box.textContent = '';
      box.appendChild(heading);
      var line = document.createElement('p');
      line.className = 'np-desc-tech-note';
      line.textContent = text;
      box.appendChild(line);
    }

    var src = np.provider === 'soundcloud' ? 'sc' : 'yt';
    var url = '/api/audio-info/' + encodeURIComponent(id) + '?src=' + src;
    var fetchImpl = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
    fetchImpl(url)
      .then(function (response) { return response.ok ? response.json() : Promise.reject(new Error('HTTP ' + response.status)); })
      .then(function (data) {
        if (c._npTechId !== id) return;
        if (!data || !data.cached || !data.info) {
          finish(tr('deck.streamInfoNotCached'));
          return;
        }
        box.textContent = '';
        box.appendChild(heading);
        // Les libellés techniques vivent sous `identify.*` (partagés avec le
        // popup d'identification).
        var rows = window.AudioInfo && typeof window.AudioInfo.format === 'function'
          ? window.AudioInfo.format(data.info, function (key) { return tr('identify.' + key); }, { tags: false }).rows
          : [];
        if (data.fileName) {
          var file = document.createElement('p');
          file.className = 'np-desc-tech-note';
          file.textContent = tr('deck.streamInfoFile', { file: data.fileName });
          box.appendChild(file);
        }
        var list = document.createElement('dl');
        list.className = 'np-desc-tech-list';
        rows.forEach(function (row) {
          var label = document.createElement('dt');
          label.textContent = row[0];
          var value = document.createElement('dd');
          value.textContent = row[1];
          list.appendChild(label);
          list.appendChild(value);
        });
        box.appendChild(list);
      })
      .catch(function () { finish(tr('deck.streamInfoUnavailable')); });
  }

  function showDesc(c) {
    var el = c.npDesc;
    if (!el || el.classList.contains('np-desc-visible')) return;
    var id = c._npDescId;
    var body = c.npDescBody;
    // Le popup est attaché au <body> (overlay global, z-index 1000) :
    // il passe TOUJOURS au-dessus de l'analyser et de la platine.
    // Positionne près du bouton "!" de la voie concernée.
    var btn = c.els.npInfoBtn;
    if (btn) {
      var r = btn.getBoundingClientRect();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      // Largeur connue via le CSS (min(420px, 100vw-16px)) : pas besoin
      // de toggler display pour mesurer (le style inline display:none
      // écraserait la classe .np-desc-visible et cacherait le popup).
      var w = Math.min(420, vw - 16);
      var left = Math.min(Math.max(8, r.right - w), vw - w - 8);
      var top = r.bottom + 8;
      if (top + 500 > vh - 8) top = Math.max(8, r.top - 500 - 8);
      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(top) + 'px';
    }
    if (id && !c._npDescText && !c._npDescFailed) {
      if (body) body.textContent = 'Description…';
      el.classList.add('np-desc-visible');
      ((window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch)('/api/description/' + encodeURIComponent(id))
        .then(function (r) { return r.ok ? r.json() : Promise.reject(); })
        .then(function (data) {
          if (data && data.description) {
            c._npDescText = data.description;
            if (body) body.textContent = c._npDescText;
          } else {
            c._npDescFailed = true;
            if (body) body.textContent = 'Description indisponible.';
          }
        })
        .catch(function () {
          c._npDescFailed = true;
          if (body) body.textContent = 'Description indisponible.';
        });
    } else {
      if (body) body.textContent = c._npDescText || 'Description indisponible.';
      el.classList.add('np-desc-visible');
    }
    renderTech(c);
    if (c.els.npInfoBtn) c.els.npInfoBtn.classList.add('is-active');
  }

  // Ferme le popup description s'il est ouvert.
  function hideDesc(c) {
    if (!c) return;
    var el = c.npDesc;
    if (el && el.classList.contains('np-desc-visible')) {
      el.classList.remove('np-desc-visible');
    }
    if (c.els.npInfoBtn) c.els.npInfoBtn.classList.remove('is-active');
  }

  // Bascule la visibilité du popup description.
  function toggleDesc(c) {
    var el = c.npDesc;
    if (!el) return;
    if (el.classList.contains('np-desc-visible')) hideDesc(c);
    else showDesc(c);
  }

  // Ferme tous les popups description (gestes globaux : Échap).
  function closeAllDescPopups() {
    ['A', 'B'].forEach(function (deck) {
      var c = controllers[deck];
      if (c) hideDesc(c);
    });
  }

  // Met à jour la seek bar + les temps d'un deck (appelé par la loop).
  function tickDeck(c) {
    var p = c.getPlayer();
    if (!p || !c.getReady()) return;
    var dur = (typeof p.getDuration === 'function') ? p.getDuration() : 0;
    var cur = (typeof p.getCurrentTime === 'function') ? p.getCurrentTime() : 0;
    if (!isFinite(dur) || dur <= 0) dur = 0;
    if (!isFinite(cur) || cur < 0) cur = 0;
    if (cur > dur) cur = dur;

    if (c.els.durationEl) c.els.durationEl.textContent = fmtTime(dur);
    if (c.els.currentEl && !c.dragging) c.els.currentEl.textContent = fmtTime(cur);

    if (c.els.seek && !c.dragging) {
      // Ajuste le max quand la durée devient connue (ou change).
      var maxAttr = Number(c.els.seek.max) || 0;
      if (Math.abs(maxAttr - dur) > 0.5) c.els.seek.max = dur || 0;
      c.els.seek.value = cur;
    }
  }

  // Boucle de rafraîchissement unique pour les deux decks, throttlée.
  function start() {
    if (rafId) return;
    var last = 0;
    function loop(t) {
      rafId = requestAnimationFrame(loop);
      if (t - last < POLL_MS) return;
      last = t;
      tickDeck(controllers.A);
      tickDeck(controllers.B);
    }
    rafId = requestAnimationFrame(loop);
  }

  // La progression est séparée du titre : une opération en cours ne le masque jamais.
  function setDownloadStatus(deck, text, isError) {
    var c = controllers[deck];
    var status = c && c.els.npRoot && c.els.npRoot.querySelector('.np-download-status');
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('is-error', !!isError);
    status.hidden = !text;
  }

  function setDownloadProgress(deck, percent, loaded, total, customLabel) {
    if (percent >= 100) return clearDownloadStatus(deck);
    var text = customLabel || '⏳ Préparation…';
    if (!customLabel && percent > 0) {
      text = '⏳ Téléchargement… ' + Math.round(percent) + '%';
    } else if (!customLabel && loaded > 0) {
      text = '⏳ Téléchargement… ' + (total > 0
        ? Math.min(99, Math.round((loaded / total) * 100)) + '%'
        : Math.round(loaded / 1024) + ' KB');
    }
    setDownloadStatus(deck, text, false);
  }

  function setDownloadError(deck, msg) {
    setDownloadStatus(deck, '⚠️ ' + (msg || 'Erreur de téléchargement'), true);
  }

  function clearDownloadStatus(deck) {
    setDownloadStatus(deck, '', false);
  }

  // `data` est soit un AudioBuffer (séquenceur), soit une série de pics
  // précalculés (Float32Array) produite par AudioEngine.decodePeaksProgressive.
  function setWaveform(deck, data) {
    var root = $('.deck-transport', deck);
    var path = root && root.querySelector('.dt-waveform path');
    if (!path || !window.TrackWaveform) return;
    if (data && (data instanceof Float32Array || Array.isArray(data))) {
      window.TrackWaveform.renderPeaks(path, data);
    } else {
      window.TrackWaveform.render(path, data);
    }
  }

  window.DeckTransport = {
    bind: bind,
    onStateChange: onStateChange,
    setNowPlaying: setNowPlaying,
    setDownloadProgress: setDownloadProgress,
    setDownloadError: setDownloadError,
    clearDownloadStatus: clearDownloadStatus,
    setWaveform: setWaveform,
    start: start,
    fmtTime: fmtTime,
  };
})();
