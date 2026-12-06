'use strict';
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/calendar.events';

// Service-account JWT -> access token (cached). The key is only ever read from the env var; never logged.
function createAuth({ keyJson, fetchImpl, now = () => Date.now() }) {
  let key = null;
  try { key = typeof keyJson === 'string' ? JSON.parse(keyJson) : keyJson; } catch (e) { key = null; }
  if (!key || !key.client_email || !key.private_key) return null;
  let cached = null;

  async function getToken(force) {
    if (!force && cached && cached.exp - 60000 > now()) return cached.token;
    const iat = Math.floor(now() / 1000);
    const b = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b({ alg: 'RS256', typ: 'JWT', kid: key.private_key_id });
    const claim = b({ iss: key.client_email, scope: SCOPE, aud: key.token_uri || 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 });
    const sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(key.private_key).toString('base64url');
    const r = await fetchImpl(key.token_uri || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      const e = new Error('token exchange failed: ' + (j.error || r.status));
      e.status = r.status; e.reason = 'auth';
      throw e;
    }
    cached = { token: j.access_token, exp: now() + (j.expires_in || 3600) * 1000 };
    return cached.token;
  }
  return { email: key.client_email, getToken, invalidate() { cached = null; } };
}

module.exports = { createAuth, SCOPE };
