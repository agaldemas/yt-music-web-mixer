/* English summary: Load static FR/EN catalogs and apply keyed interface copy and accessibility attributes. */
'use strict';
(function () {
  const SUPPORTED = ['fr', 'en'];
  const STORAGE_KEY = (window.YT_CONFIG && window.YT_CONFIG.STORAGE_KEYS && window.YT_CONFIG.STORAGE_KEYS.LANGUAGE) || 'ytwm.language';
  const loaded = {};
  let language = 'fr';
  let initialized = false;

  function normalizeLanguage(value) {
    const code = String(value || '').trim().toLowerCase().split(/[-_]/)[0];
    return SUPPORTED.includes(code) ? code : '';
  }

  function preferredLanguage() {
    try {
      const saved = normalizeLanguage(window.localStorage.getItem(STORAGE_KEY));
      if (saved) return saved;
    } catch (_) {}
    const browser = normalizeLanguage(window.navigator && (window.navigator.language || window.navigator.userLanguage));
    return browser || 'fr';
  }

  function loadCatalog(code) {
    if (loaded[code]) return Promise.resolve(loaded[code]);
    if (window.location && window.location.protocol === 'file:') {
      const registry = window.YTWM_I18N_CATALOGS || {};
      if (registry[code]) {
        loaded[code] = registry[code];
        return Promise.resolve(loaded[code]);
      }
      return new Promise(function (resolve, reject) {
        const script = document.createElement('script');
        script.src = new URL('locales/web/generated/' + code + '.js', window.location.href).href;
        script.onload = function () {
          const catalog = (window.YTWM_I18N_CATALOGS || {})[code];
          if (!catalog) return reject(new Error('Generated locale registry is empty: ' + code));
          loaded[code] = catalog;
          resolve(catalog);
        };
        script.onerror = function () { reject(new Error('Unable to load generated locale registry: ' + code)); };
        document.head.appendChild(script);
      });
    }
    return window.fetch('/locales/web/' + code + '.json', { cache: 'no-cache' })
      .then(function (response) {
        if (!response.ok) throw new Error('Locale HTTP ' + response.status);
        return response.json();
      })
      .then(function (catalog) {
        loaded[code] = catalog;
        return catalog;
      });
  }

  function translate(key, params) {
    const parts = String(key || '').split('.');
    function lookup(catalog) {
      return parts.reduce(function (value, part) { return value && value[part]; }, catalog);
    }
    const value = lookup(loaded[language]) || lookup(loaded.fr);
    if (typeof value !== 'string') return String(key || '');
    return value.replace(/{{\s*([\w.-]+)\s*}}/g, function (match, name) {
      return params && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
    });
  }

  function paramsFor(node, target) {
    const raw = node.getAttribute('data-i18n-' + target + '-params');
    if (!raw) return undefined;
    try {
      const params = JSON.parse(raw);
      return params && typeof params === 'object' && !Array.isArray(params) ? params : undefined;
    } catch (_) { return undefined; }
  }

  function apply(root) {
    const scope = root || document;
    const selector = '[data-i18n], [data-i18n-title], [data-i18n-aria-label], [data-i18n-placeholder], [data-i18n-tooltip]';
    const nodes = [];
    if (scope.nodeType === 1 && scope.matches(selector)) nodes.push(scope);
    if (scope.querySelectorAll) nodes.push.apply(nodes, scope.querySelectorAll(selector));
    nodes.forEach(function (node) {
      const textKey = node.getAttribute('data-i18n');
      if (textKey) node.textContent = translate(textKey, paramsFor(node, 'text'));
      [['title', 'title'], ['aria-label', 'aria-label'], ['placeholder', 'placeholder'], ['data-tooltip', 'tooltip']].forEach(function (pair) {
        const key = node.getAttribute('data-i18n-' + pair[1]);
        if (key) node.setAttribute(pair[0], translate(key, paramsFor(node, pair[1])));
      });
    });
  }

  function bindText(node, key, params) {
    if (!node || !normalizeLanguage(language) || typeof key !== 'string' || !key) return false;
    node.setAttribute('data-i18n', key);
    const paramsAttribute = 'data-i18n-text-params';
    if (params && typeof params === 'object' && Object.keys(params).length) {
      node.setAttribute(paramsAttribute, JSON.stringify(params));
    } else {
      node.removeAttribute(paramsAttribute);
    }
    apply(node);
    return true;
  }

  function bindAttribute(node, attribute, key, params) {
    const target = { title: 'title', 'aria-label': 'aria-label', placeholder: 'placeholder', 'data-tooltip': 'tooltip' }[attribute];
    if (!node || !target || !normalizeLanguage(language) || typeof key !== 'string' || !key) return false;
    const keyAttribute = 'data-i18n-' + target;
    node.setAttribute(keyAttribute, key);
    const paramsAttribute = keyAttribute + '-params';
    if (params && typeof params === 'object' && Object.keys(params).length) {
      node.setAttribute(paramsAttribute, JSON.stringify(params));
    } else {
      node.removeAttribute(paramsAttribute);
    }
    apply(node);
    return true;
  }

  function persist(code) {
    try { window.localStorage.setItem(STORAGE_KEY, code); } catch (_) {}
  }

  function setLanguage(value) {
    const code = normalizeLanguage(value);
    if (!code) return Promise.resolve(false);
    return loadCatalog(code).then(function () {
      language = code;
      persist(code);
      document.documentElement.lang = code;
      const select = document.getElementById('language-select');
      if (select) select.value = code;
      apply(document);
      window.dispatchEvent(new CustomEvent('i18n:change', { detail: { language: code } }));
      return true;
    });
  }

  function init() {
    if (initialized) return Promise.resolve(language);
    initialized = true;
    const select = document.getElementById('language-select');
    if (select) {
      select.addEventListener('change', function () { void setLanguage(select.value); });
    }
    const preferred = preferredLanguage();
    return setLanguage(preferred).catch(function () {
      if (preferred === 'fr') throw new Error('Unable to load the French locale');
      return setLanguage('fr');
    }).then(function () { return language; });
  }

  window.I18n = {
    init: init,
    t: translate,
    setLanguage: setLanguage,
    getLanguage: function () { return language; },
    apply: apply,
    bindText: bindText,
    bindAttribute: bindAttribute,
  };
})();
