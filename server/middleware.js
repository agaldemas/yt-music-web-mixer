/* English summary: Apply private-network restrictions, local-token checks, security headers, and request logging. */
/* server/middleware.js — Middlewares Express communs à toutes les routes
 *
 * Ordre imposé par `createApp()` :
 *   1. restrictToPrivateNetwork → 403 si la source n'est pas privée
 *   2. requireLocalToken       → 403 sans X-Local-Token (routes /api)
 *   3. securityHeaders         → CSP et en-têtes défensifs
 *   4. requestLogger           → une ligne de log par requête
 */

'use strict';

const { LOCAL_TOKEN } = require('./config');

// Adresse source autorisée : loopback, LAN privé (RFC1918), lien-local ou ULA.
// L'écoute reste sur 0.0.0.0 pour le téléphone du salon, mais rien hors du
// réseau domestique ne peut parler au serveur.
function isPrivateAddress(ip) {
  if (!ip) return false;
  let addr = String(ip).trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  if (mapped) addr = mapped[1];
  addr = addr.replace(/%.*$/, ''); // zone id IPv6 (fe80::1%en0)
  if (addr === '::1') return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr)) {
    const parts = addr.split('.').map(Number);
    if (parts.some(n => n > 255)) return false;
    const [a, b] = parts;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true; // lien-local IPv4
    return false;
  }
  const low = addr.toLowerCase();
  if (low.startsWith('fe80') || low.startsWith('fec0')) return true; // lien-local IPv6
  if (/^f[cd][0-9a-f]{0,2}:/.test(low)) return true; // ULA fc00::/7
  return false;
}

// Accès restreint aux appareils du réseau local (plus de filtrage Host :
// l'IP littérale du Mac n'est pas localhost et doit passer).
function restrictToPrivateNetwork(req, res, next) {
  const remote = (req.socket && (req.socket.remoteAddress || req.socket.remoteIPv6)) || '';
  if (isPrivateAddress(remote)) return next();
  res.status(403).json({ error: 'Accès réservé au réseau local privé.', code: 'private-network-only' });
}

// Backend same-origin, protégé par un jeton de session gardé en mémoire.
function requireLocalToken(req, res, next) {
  // Le flux SSE ne peut pas porter d'en-tête (contrainte EventSource) : il se
  // protège lui-même via ?t=<jeton>, comparé dans sa route. Idem pour
  // /api/library/file, chargé par un élément <audio>.
  if (req.path === '/health' || req.path === '/ready' || req.path === '/session'
      || req.path === '/msg/events' || req.path === '/library/file') return next();
  if (req.get('X-Local-Token') !== LOCAL_TOKEN) {
    return res.status(403).json({ error: 'Accès local non autorisé.', code: 'local-auth-required' });
  }
  next();
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "base-uri 'self'", "object-src 'none'",
    "script-src 'self' https://www.youtube.com https://s.ytimg.com https://w.soundcloud.com", "style-src 'self' 'unsafe-inline'",
    // Tone.js (séquenceur) crée un Worker interne pour son horloge via blob: URL.
    // worker-src hérite de script-src par défaut, on l'autorise explicitement.
    "worker-src 'self' blob:",
    "img-src 'self' data: blob: https://*.ytimg.com https://*.googleusercontent.com https://*.private.coffee https://i1.sndcdn.com",
    "media-src 'self' blob: https:", "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://w.soundcloud.com",
    // googleapis : recherche via l'API YouTube Data v3 quand l'utilisateur a
    // saisi sa clé dans les Paramètres (appel direct navigateur, CORS OK).
    "connect-src 'self' blob: data: https://www.youtube.com https://www.googleapis.com https://*.private.coffee", "form-action 'self'"
  ].join('; '));
  next();
}

// ===== Logging des requêtes (console) =====
function requestLogger(req, res, next) {
  var t0 = Date.now();
  res.on('finish', function () {
    if (req.path === '/favicon.ico') return;
    var ms = Date.now() - t0;
    var tag = (req.path.indexOf('/api/') === 0) ? 'API ' : 'HTTP';
    console.log(tag + ' ' + req.method + ' ' + res.statusCode
      + '  ' + String(ms).padStart(5) + 'ms  ' + req.originalUrl);
  });
  next();
}

module.exports = { isPrivateAddress, restrictToPrivateNetwork, requireLocalToken, securityHeaders, requestLogger };
