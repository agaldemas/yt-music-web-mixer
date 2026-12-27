/* English summary: Wire the settings modal and the crossfade step / auto-crossfade controls. */
/* js/settings-modal.js — Fenêtre « ⚙️ Paramètres » et réglages de crossfade
 *
 * Surface extraite de `app.js` (étape 1 de `improve-app.js.md`). Trois blocs,
 * une seule fenêtre :
 *   - onglets Client / Serveur : clé API YouTube Data, clés AcoustID, limites
 *     d'extraction du backend (`GET`/`POST /api/config`) ;
 *   - crossfade progressif : palier (%) et intervalle (ms), poussés vers
 *     `Mixer.setStepOptions` ;
 *   - case « 🔄 Auto XF », poussée vers `Mixer.setAutoXf` ;
 *   - durée du fondu du mix automatique (`PlaylistMix.setFadeSec`).
 *
 * Dépendances lues sur `window` au moment de l'appel (elles existent toutes au
 * boot, ce module est chargé avant `app.js`) : `YT_CONFIG`, `YTSearch`,
 * `I18n`, `LocalAPI`, `Mixer`, `PlaylistMix`, `state`.
 *
 * `state` n'est touché que pour rafraîchir les boutons de mode de recherche des
 * deux voies quand la clé API change.
 *
 * Contrat : `window.SettingsModal = { init }`. `init` reçoit
 * `{ syncModeSelect }` — la synchronisation du `<select>` de mode de lecture
 * reste dans `app.js` (elle appartient au mode, pas à cette fenêtre).
 */

'use strict';

(function () {
  const CFG = window.YT_CONFIG;

  // Accès localStorage tolérant : la fenêtre doit s'ouvrir même si le stockage
  // est bloqué (navigation privée, quota).
  function read(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch (_) { return fallback; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (_) { /* ignore */ }
  }
  function remove(key) {
    try { localStorage.removeItem(key); } catch (_) { /* ignore */ }
  }

  // ===== Crossfade progressif : palier / intervalle =====

  function loadStepOptions() {
    var percent = CFG.CROSSFADE_STEP_PERCENT;
    var intervalMs = CFG.CROSSFADE_STEP_INTERVAL_MS;
    var p = read(CFG.STORAGE_KEYS.CROSSFADE_STEP_PERCENT, null);
    var i = read(CFG.STORAGE_KEYS.CROSSFADE_STEP_INTERVAL_MS, null);
    if (p !== null) percent = parseInt(p, 10);
    if (i !== null) intervalMs = parseInt(i, 10);
    return {
      percent: Math.max(1, Math.min(100, isNaN(percent) ? 100 : percent)),
      intervalMs: Math.max(0, isNaN(intervalMs) ? 0 : intervalMs),
    };
  }

  function saveStepOptions(percent, intervalMs) {
    write(CFG.STORAGE_KEYS.CROSSFADE_STEP_PERCENT, percent);
    write(CFG.STORAGE_KEYS.CROSSFADE_STEP_INTERVAL_MS, intervalMs);
    if (window.Mixer) window.Mixer.setStepOptions(percent, intervalMs);
  }

  function initStepControls() {
    var pSlider = document.getElementById('xf-step-percent');
    var pNum = document.getElementById('xf-step-percent-num');
    var iSlider = document.getElementById('xf-step-interval');
    var iNum = document.getElementById('xf-step-interval-num');
    if (!pSlider || !iSlider) return;

    var opts = loadStepOptions();
    pSlider.value = opts.percent;
    pNum.value = opts.percent;
    iSlider.value = opts.intervalMs;
    iNum.value = opts.intervalMs;
    if (window.Mixer) window.Mixer.setStepOptions(opts.percent, opts.intervalMs);

    function clampPercent(v) {
      v = parseInt(v, 10);
      if (isNaN(v)) v = 100;
      return Math.max(1, Math.min(100, v));
    }
    function clampInterval(v) {
      v = parseInt(v, 10);
      if (isNaN(v)) v = 0;
      return Math.max(0, Math.min(5000, v));
    }

    // Slider palier → met à jour le champ numérique + persistance
    pSlider.addEventListener('input', function () {
      var percent = clampPercent(pSlider.value);
      var intervalMs = clampInterval(iNum.value);
      pNum.value = percent;
      saveStepOptions(percent, intervalMs);
    });

    // Champ numérique palier → met à jour le slider + persistance
    pNum.addEventListener('input', function () {
      var percent = clampPercent(pNum.value);
      var intervalMs = clampInterval(iNum.value);
      pSlider.value = percent;
      saveStepOptions(percent, intervalMs);
    });
    pNum.addEventListener('blur', function () {
      var percent = clampPercent(pNum.value);
      pNum.value = percent;
      pSlider.value = percent;
    });

    // Slider intervalle → met à jour le champ numérique + persistance
    iSlider.addEventListener('input', function () {
      var intervalMs = clampInterval(iSlider.value);
      var percent = clampPercent(pNum.value);
      iNum.value = intervalMs;
      saveStepOptions(percent, intervalMs);
    });

    // Champ numérique intervalle → met à jour le slider + persistance
    iNum.addEventListener('input', function () {
      var intervalMs = clampInterval(iNum.value);
      var percent = clampPercent(pNum.value);
      iSlider.value = intervalMs;
      saveStepOptions(percent, intervalMs);
    });
    iNum.addEventListener('blur', function () {
      var intervalMs = clampInterval(iNum.value);
      iNum.value = intervalMs;
      iSlider.value = intervalMs;
    });
  }

  // ===== Auto crossfade — case « 🔄 Auto XF » =====

  function loadAutoXf() {
    var arm = CFG.AUTO_XF_DEFAULT;
    var v = read(CFG.STORAGE_KEYS.AUTO_XF, null);
    if (v !== null) arm = v === '1' || v === 'true';
    return !!arm;
  }

  function saveAutoXf(arm) {
    write(CFG.STORAGE_KEYS.AUTO_XF, arm ? '1' : '0');
    if (window.Mixer) window.Mixer.setAutoXf(arm);
  }

  function initAutoXf() {
    var chk = document.getElementById('auto-xf');
    if (!chk) return;
    var arm = loadAutoXf();
    chk.checked = arm;
    if (window.Mixer) window.Mixer.setAutoXf(arm);
    chk.addEventListener('change', function () {
      saveAutoXf(chk.checked);
    });
  }

  // ===== Durée du fondu du mix automatique =====

  function initPlaylistMixFade() {
    var input = document.getElementById('playlist-mix-fade');
    if (!input || !window.PlaylistMix) return;
    input.value = String(window.PlaylistMix.getFadeSec());
    input.addEventListener('change', function () {
      input.value = String(window.PlaylistMix.setFadeSec(input.value));
    });
  }

  // ===== Fenêtre Paramètres =====

  function init(deps) {
    var options = deps || {};
    var syncModeSelect = typeof options.syncModeSelect === 'function' ? options.syncModeSelect : function () {};

    const btn = document.getElementById('settings-btn');
    const modal = document.getElementById('settings-modal');
    const input = document.getElementById('api-key-input');
    const saveBtn = document.getElementById('api-key-save');
    const clearBtn = document.getElementById('api-key-clear');
    const status = document.getElementById('api-key-status');
    const acoustidInput = document.getElementById('acoustid-app-key-input');
    const acoustidUserInput = document.getElementById('acoustid-user-key-input');
    const acoustidSaveBtn = document.getElementById('acoustid-app-key-save');
    const acoustidClearBtn = document.getElementById('acoustid-app-key-clear');
    const acoustidStatus = document.getElementById('acoustid-app-key-status');
    if (!btn || !modal || !input || !saveBtn || !clearBtn || !status) return;

    const SEARCH = window.YTSearch;

    function updateButtonIndicator() {
      btn.classList.toggle('has-api-key', !!SEARCH.getApiKey());
      // Le bouton PipedSearch n'est visible que si une clé API est présente.
      syncAllModeButtons();
    }

    // Met à jour l'état des boutons de mode de recherche (visibilité + label)
    // sur les deux voies. Appelé quand la clé API change.
    function syncAllModeButtons() {
      ['A', 'B'].forEach(function (deck) {
        const s = window.state && window.state.searches[deck];
        if (s && typeof s.syncModeButton === 'function') s.syncModeButton();
      });
    }
    updateButtonIndicator();

    function showStatus(key, ok) {
      if (window.I18n) window.I18n.bindText(status, key);
      else status.textContent = '';
      status.className = 'modal-status ' + (ok ? 'modal-status-ok' : 'modal-status-err');
      status.hidden = false;
    }
    function hideStatus() {
      status.textContent = '';
      status.removeAttribute('data-i18n');
      status.removeAttribute('data-i18n-text-params');
      status.className = 'modal-status';
      status.hidden = true;
    }
    function showAcoustidStatus(key, ok) {
      if (!acoustidStatus) return;
      if (window.I18n) window.I18n.bindText(acoustidStatus, key);
      else acoustidStatus.textContent = '';
      acoustidStatus.className = 'modal-status ' + (ok ? 'modal-status-ok' : 'modal-status-err');
      acoustidStatus.hidden = false;
    }
    function hideAcoustidStatus() {
      if (!acoustidStatus) return;
      acoustidStatus.textContent = '';
      acoustidStatus.removeAttribute('data-i18n');
      acoustidStatus.removeAttribute('data-i18n-text-params');
      acoustidStatus.className = 'modal-status';
      acoustidStatus.hidden = true;
    }

    // Gestion des onglets Client / Serveur
    const tabBtns = modal.querySelectorAll('.modal-tab-btn');
    const tabPanes = modal.querySelectorAll('.modal-tab-pane');
    const cfgMaxDuration = document.getElementById('cfg-max-duration');
    const cfgYtdlpTimeout = document.getElementById('cfg-ytdlp-timeout');
    const cfgScratchMaxDuration = document.getElementById('cfg-scratch-max-duration');
    const btnSaveServerCfg = document.getElementById('btn-save-server-config');
    const serverCfgStatus = document.getElementById('server-config-status');

    function showServerStatus(key, ok, params) {
      if (!serverCfgStatus) return;
      if (window.I18n) window.I18n.bindText(serverCfgStatus, key, params);
      else serverCfgStatus.textContent = '';
      serverCfgStatus.style.color = ok ? '#2ecc71' : '#e74c3c';
    }

    async function loadServerConfig() {
      if (!cfgMaxDuration || !cfgYtdlpTimeout || !cfgScratchMaxDuration) return;
      try {
        const fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
        const res = await fetcher('/api/config');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (typeof data.maxTrackDurationSec === 'number') cfgMaxDuration.value = data.maxTrackDurationSec;
        if (typeof data.ytdlpBinTimeoutMs === 'number') cfgYtdlpTimeout.value = data.ytdlpBinTimeoutMs;
        if (typeof data.scratchMaxDurationSec === 'number') cfgScratchMaxDuration.value = data.scratchMaxDurationSec;
      } catch (err) {
        showServerStatus('settings.server.loadFailed', false);
      }
    }

    tabBtns.forEach(function (tabBtn) {
      tabBtn.addEventListener('click', function () {
        const targetId = tabBtn.dataset.tab;
        tabBtns.forEach(function (b) { b.classList.remove('active'); });
        tabPanes.forEach(function (p) {
          p.classList.remove('active');
          p.hidden = true;
        });

        tabBtn.classList.add('active');
        const targetPane = document.getElementById(targetId);
        if (targetPane) {
          targetPane.classList.add('active');
          targetPane.hidden = false;
        }

        if (targetId === 'tab-server') {
          loadServerConfig();
        }
      });
    });

    // Android : les limites d'extraction vivent dans le serveur embarqué, qui ne
    // les lit pas (`AudioCache` n'a ni durée maximale ni délai yt-dlp). L'onglet
    // « Serveur » n'y ferait qu'annoncer un réglage sans effet : il n'est pas
    // proposé du tout, plutôt que de laisser croire à un enregistrement.
    if (window.ReactNativeWebView) {
      const serverTabBtn = modal.querySelector('.modal-tab-btn[data-tab="tab-server"]');
      const serverPane = document.getElementById('tab-server');
      if (serverTabBtn && serverTabBtn.parentNode) serverTabBtn.parentNode.removeChild(serverTabBtn);
      if (serverPane && serverPane.parentNode) serverPane.parentNode.removeChild(serverPane);
    }

    if (btnSaveServerCfg) {
      btnSaveServerCfg.addEventListener('click', async function () {
        const dur = Number(cfgMaxDuration ? cfgMaxDuration.value : 0);
        const timeout = Number(cfgYtdlpTimeout ? cfgYtdlpTimeout.value : 0);
        const scratch = Number(cfgScratchMaxDuration ? cfgScratchMaxDuration.value : 0);

        try {
          const fetcher = (window.LocalAPI && window.LocalAPI.fetch) ? window.LocalAPI.fetch : fetch;
          const res = await fetcher('/api/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              maxTrackDurationSec: dur,
              ytdlpBinTimeoutMs: timeout,
              scratchMaxDurationSec: scratch
            })
          });
          if (!res.ok) {
            const error = new Error('Server settings request failed');
            error.httpStatus = res.status;
            throw error;
          }
          const saved = await res.json();
          if (cfgMaxDuration && typeof saved.maxTrackDurationSec === 'number') cfgMaxDuration.value = saved.maxTrackDurationSec;
          if (cfgYtdlpTimeout && typeof saved.ytdlpBinTimeoutMs === 'number') cfgYtdlpTimeout.value = saved.ytdlpBinTimeoutMs;
          if (cfgScratchMaxDuration && typeof saved.scratchMaxDurationSec === 'number') cfgScratchMaxDuration.value = saved.scratchMaxDurationSec;
          showServerStatus('settings.server.saveSuccess', true);
          setTimeout(function () {
            if (serverCfgStatus && serverCfgStatus.getAttribute('data-i18n') === 'settings.server.saveSuccess') {
              serverCfgStatus.textContent = '';
              serverCfgStatus.removeAttribute('data-i18n');
              serverCfgStatus.removeAttribute('data-i18n-text-params');
            }
          }, 3000);
        } catch (err) {
          showServerStatus(err && err.httpStatus ? 'settings.server.saveFailedHttp' : 'settings.server.saveFailed', false,
            err && err.httpStatus ? { status: String(err.httpStatus) } : undefined);
        }
      });
    }

    function openModal() {
      input.value = SEARCH.getApiKey() || '';
      if (acoustidInput) acoustidInput.value = read(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY, '');
      if (acoustidUserInput) acoustidUserInput.value = read(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY, '');
      hideStatus();
      hideAcoustidStatus();
      syncModeSelect();
      modal.hidden = false;
      // Petit délai pour laisser le focus avant transition
      setTimeout(function () { input.focus(); input.select(); }, 0);
    }

    function closeModal() {
      modal.hidden = true;
      hideStatus();
      hideAcoustidStatus();
    }

    btn.addEventListener('click', openModal);

    // Fermeture (backdrop, croix, Escape)
    modal.addEventListener('click', function (e) {
      const t = e.target;
      if (t && t.dataset && t.dataset.closeModal === 'settings') {
        closeModal();
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !modal.hidden) closeModal();
    });

    // Enregistrer
    saveBtn.addEventListener('click', function () {
      const value = input.value.trim();
      // Format basique : commence par AIza (clé publique Google)
      if (value && !/^AIza[0-9A-Za-z_-]{30,}$/.test(value)) {
        showStatus('settings.apiKey.invalidFormat', false);
        return;
      }
      SEARCH.setApiKey(value);
      updateButtonIndicator();
      if (value) showStatus('settings.apiKey.saved', true);
      else showStatus('settings.apiKey.deletedSearchDisabled', true);
      // Fermer après un court délai pour laisser lire
      setTimeout(closeModal, 1100);
    });

    // Supprimer
    clearBtn.addEventListener('click', function () {
      input.value = '';
      SEARCH.setApiKey('');
      updateButtonIndicator();
      showStatus('settings.apiKey.deleted', true);
    });

    if (acoustidSaveBtn && acoustidInput) {
      acoustidSaveBtn.addEventListener('click', function () {
        const appKey = String(acoustidInput.value || '').trim();
        const userKey = String(acoustidUserInput && acoustidUserInput.value || '').trim();
        try {
          if (appKey) localStorage.setItem(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY, appKey);
          else localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY);
          if (userKey) localStorage.setItem(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY, userKey);
          else localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY);
          const messageKey = appKey ? 'settings.acoustid.saved'
            : userKey ? 'settings.acoustid.savedWithoutAppKey' : 'settings.acoustid.deleted';
          showAcoustidStatus(messageKey, !!appKey);
        } catch (_) {
          showAcoustidStatus('settings.acoustid.invalid', false);
        }
      });
    }
    if (acoustidClearBtn && acoustidInput) {
      acoustidClearBtn.addEventListener('click', function () {
        acoustidInput.value = '';
        if (acoustidUserInput) acoustidUserInput.value = '';
        try {
          localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_APP_KEY);
          localStorage.removeItem(CFG.STORAGE_KEYS.ACOUSTID_USER_KEY);
          showAcoustidStatus('settings.acoustid.deleted', true);
        } catch (_) {
          showAcoustidStatus('settings.acoustid.invalid', false);
        }
      });
    }
    [acoustidInput, acoustidUserInput].forEach(function (keyInput) {
      if (!keyInput || !acoustidSaveBtn) return;
      keyInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          acoustidSaveBtn.click();
        }
      });
    });

    // Enter dans l'input enregistre
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveBtn.click();
      }
    });
  }

  // Point d'entrée unique : la fenêtre puis les contrôles qui vivent dedans.
  // L'ordre reprend celui qu'avait `app.js` avant l'extraction.
  function initAll(deps) {
    init(deps);
    initStepControls();
    initAutoXf();
    initPlaylistMixFade();
  }

  window.SettingsModal = { init: initAll };
})();
