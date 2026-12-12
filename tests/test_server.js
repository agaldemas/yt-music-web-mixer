/* English summary: Verify Express app isolation, API routes, security, and readiness behavior. */
'use strict';
const http = require('http');
const { createApp } = require('../server/server');

(async function () {
  if (typeof createApp !== 'function') throw new Error('createApp absent');
  const appA = createApp();
  const appB = createApp();
  if (appA === appB) throw new Error('createApp doit retourner une nouvelle application');
  const server = appA.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    let r = await fetch(base + '/api/health');
    if (!r.ok) throw new Error('health');
    const health = await r.json();
    if (health.host !== (process.env.HOST || '0.0.0.0')) throw new Error('host');
    r = await fetch(base + '/package-lock.json');
    if (r.status !== 404) throw new Error('package exposé');
    r = await fetch(base + '/cache/meta/x.json');
    if (r.status !== 404) throw new Error('cache exposé');
    r = await fetch(base + '/locales/web/fr.json');
    if (r.status !== 200 || !(r.headers.get('content-type') || '').includes('application/json')) throw new Error('locale web non servie comme JSON');
    const webLocale = await r.json();
    if (webLocale.common.language !== 'Langue') throw new Error('catalogue web incomplet');
    r = await fetch(base + '/server/locales/en.json');
    if (r.status !== 404) throw new Error('catalogue serveur exposé');
    r = await fetch(base + '/api/meta/bad');
    if (r.status !== 403) throw new Error('api non protégée');
    const session = await (await fetch(base + '/api/session')).json();
    r = await fetch(base + '/api/meta/bad', { headers: { 'X-Local-Token': session.token } });
    if (r.status !== 400) throw new Error('jeton refusé');

    // Vérification de la protection et du fonctionnement de /api/config
    r = await fetch(base + '/api/config');
    if (r.status !== 403) throw new Error('GET /api/config sans token devrait renvoyer 403');

    r = await fetch(base + '/api/config', { headers: { 'X-Local-Token': session.token } });
    if (r.status !== 200) throw new Error('GET /api/config avec token devrait renvoyer 200');
    const cfg = await r.json();
    if (typeof cfg.maxTrackDurationSec !== 'number' || typeof cfg.ytdlpBinTimeoutMs !== 'number' || typeof cfg.scratchMaxDurationSec !== 'number') {
      throw new Error('GET /api/config données invalides: ' + JSON.stringify(cfg));
    }

    r = await fetch(base + '/api/config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Local-Token': session.token
      },
      body: JSON.stringify({
        maxTrackDurationSec: 7200,
        ytdlpBinTimeoutMs: 300000,
        scratchMaxDurationSec: 900
      })
    });
    if (r.status !== 200) throw new Error('POST /api/config avec token devrait renvoyer 200');
    const updatedCfg = await r.json();
    if (!updatedCfg.ok || updatedCfg.maxTrackDurationSec !== 7200 || updatedCfg.ytdlpBinTimeoutMs !== 300000 || updatedCfg.scratchMaxDurationSec !== 900) {
      throw new Error('POST /api/config mise à jour invalide: ' + JSON.stringify(updatedCfg));
    }
    r = await fetch(base + '/api/ready');
    if (r.status !== 503) throw new Error('readiness attendue');
    const hostStatus = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/', headers: { Host: '192.168.1.21:5400' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    if (hostStatus !== 200) throw new Error('Host LAN refusé: ' + hostStatus);

    // Filtre réseau privé : unitaire + bout-en-bout (le pair vient de 127.0.0.1).
    const { isPrivateAddress } = require('../server/server');
    const priv = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.168.1.21', '10.0.0.5', '172.16.4.9', '172.31.255.254', '169.254.3.4', 'fe80::1%en0', 'fd12:3456::1', 'fc00::9'];
    const pub = ['8.8.8.8', '172.32.0.1', '11.0.0.1', '192.169.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '', 'garbage'];
    for (const ip of priv) if (!isPrivateAddress(ip)) throw new Error('IP privée refusée à tort: ' + ip);
    for (const ip of pub) if (isPrivateAddress(ip)) throw new Error('IP publique acceptée à tort: ' + ip);
    console.log('Server factory: isolation, sécurité et readiness passées.');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(e => { console.error(e); process.exit(1); });
