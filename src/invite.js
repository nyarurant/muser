'use strict';
// Invite-code redemption by requests only, with an account's saved web login:
//   POST /api/hatch/invite-code/redeem {code, supportsRedemptionStatus: true}
// (the muse.ai settings dialog's own call, read from its bundle 2026-12-13).
// The answer carries success / redemptionStatus ("redeemed" | "pending") or a
// reason ("rate_limited", "unknown", ...). The code itself is never logged.
const web = require('./web');
const {t} = require('./i18n');

async function redeemInviteCode({jarFile, code, fetchImpl = fetch} = {}) {
  const trimmed = String(code || '').trim();
  if (!trimmed) throw new Error(t('招待コードが空です。'));
  const jar = web.loadJar(jarFile);
  if (!jar.length) throw new Error(t('ログインしていません（`muser account add <名前>` で追加できます）'));
  const url = 'https://muse.ai/api/hatch/invite-code/redeem';
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: 'https://muse.ai', Referer: 'https://muse.ai/',
      'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty',
      Cookie: web.cookieHeader(jar, url),
    },
    body: JSON.stringify({code: trimmed, supportsRedemptionStatus: true}),
  });
  web.absorb(jar, url, res);
  web.saveJar(jar, jarFile);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (json?.success === true) return {ok: true, status: json.redemptionStatus || 'redeemed'};
  const reason = typeof json?.reason === 'string' ? json.reason : null;
  throw Object.assign(
    new Error(t('招待コードを入力できませんでした (HTTP {status})。', {status: res.status}) + (reason ? ' ' + reason : '')),
    {status: res.status, reason});
}

module.exports = {redeemInviteCode};
