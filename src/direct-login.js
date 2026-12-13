'use strict';
// Direct (windowless) muse.ai login by requests only: the native OTP flow the
// muse.ai login page itself uses (measured 2026-12-11/13 in muse-signup):
//   POST /api/auth/native/restart {} -> csrf_token
//   POST /api/auth/native/send-otp {contact_point}
//   POST /api/auth/native/confirm-otp {otp_code, ...} -> hatch_sess cookie
//   POST /api/hatch/accept-tos (first login only; harmless to repeat)
// No Edge window, no mouse, no focus. The code arrives by email/SMS and is asked
// through ui.ask (or supplied by a codeProvider for programmatic callers — the
// "back window" other tools on this PC can drive). The resulting jar is the same
// web.enc the Edge login saves, so everything downstream (pc-login, pool) is
// unchanged. What this cannot do: an account that still needs registration
// completion (name/DOB) or an identity check — those come back as a named error
// instead of a half-login.
const crypto = require('node:crypto');
const web = require('./web');
const {t} = require('./i18n');

const MUSE = 'https://muse.ai';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeClient({jar = [], fetchImpl = fetch} = {}) {
  const waterfall = crypto.randomUUID();
  let csrfToken = null;
  async function req(method, route, body) {
    const url = MUSE + route;
    const headers = {
      'User-Agent': UA, Accept: 'application/json', 'Accept-Language': 'ja,en;q=0.9',
      Origin: MUSE, Referer: MUSE + '/', 'x-hatch-waterfall-id': waterfall,
      'sec-ch-ua': '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
      'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Windows"',
      'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (csrfToken) { headers['x-hatch-csrf-token'] = csrfToken; headers['x-hatch-caa-reg-entry-point'] = 'login_home'; }
    const cookie = web.cookieHeader(jar, url);
    if (cookie) headers.Cookie = cookie;
    const res = await fetchImpl(url, {method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual'});
    web.absorb(jar, url, res);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json?.csrf_token) csrfToken = json.csrf_token;
    return {status: res.status, json, text};
  }
  return {jar, req};
}

// ui: {ask(question, opts) -> string, info?(msg)} — same shape pc-login uses.
// contact: email/phone to send the code to (asked when omitted).
// codeProvider: async () => code, for callers that read the inbox themselves;
//   without it the code is asked through ui.ask.
async function directLogin({ui, log = () => {}, jarFile, contact, codeProvider, fetchImpl, probeImpl, sleepImpl = sleep} = {}) {
  const client = makeClient({fetchImpl});
  const jar = client.jar;
  if (!contact) {
    if (!ui?.ask) throw new Error(t('直接ログインにはメールアドレスが必要です。'));
    contact = String(await ui.ask(t('Muse にログインしているメールアドレス'), {placeholder: 'you@example.com'})).trim();
  }
  if (!contact) throw new Error(t('メールアドレスが空です。'));
  await client.req('GET', '/');
  const restart = await client.req('POST', '/api/auth/native/restart', {});
  if (restart.status >= 400) throw new Error(t('直接ログインを開始できませんでした (HTTP {status})。', {status: restart.status}));
  const send = await client.req('POST', '/api/auth/native/send-otp', {contact_point: contact});
  if (send.status >= 400) throw new Error(t('認証コードを送れませんでした (HTTP {status})。', {status: send.status}));
  log(t('{contact} にコードを送りました。', {contact}));
  const rawCode = codeProvider ? await codeProvider() : await ui.ask(t('届いた認証コード'), {placeholder: '123456', secret: true}); 
  const code = String(rawCode || '').replace(/[^0-9]/g, '');
  if (!/^\d{6}$/.test(code)) throw new Error(t('認証コードは6桁の数字で入力してください。'));
  const confirm = await client.req('POST', '/api/auth/native/confirm-otp', {
    otp_code: code,
    remember_device: true,
    supports_muse_link_transparency: true,
    security_key_related_origins: true,
  });
  if (confirm.status >= 400) throw new Error(t('認証コードを確認できませんでした (HTTP {status})。', {status: confirm.status}));
  let state = confirm.json?.registration_state;
  if (state === 'account_selection_required') {
    // The contact point maps to Meta account(s); the page shows a chooser and
    // posts the pick to select-account, which is what sets hatch_sess
    // (measured 2026-12-13: confirm-otp alone sets no session cookie).
    const accounts = Array.isArray(confirm.json?.accounts) ? confirm.json.accounts : [];
    if (!accounts.length) throw new Error(t('選べるアカウントが返ってきませんでした。'));
    let picked = accounts[0];
    if (accounts.length > 1 && ui?.pick) {
      const items = accounts.map(a => ({label: String(a.display_name ?? a.name ?? a.account_id ?? a.id ?? '?')}));
      picked = accounts[await ui.pick(t('ログインするアカウント'), items)] || accounts[0];
    }
    const accountId = picked.account_id ?? picked.id ?? picked.frl_account_id;
    if (!accountId) throw new Error(t('アカウントの識別子が返ってきませんでした。'));
    const select = await client.req('POST', '/api/auth/native/select-account', {account_id: accountId});
    if (select.status >= 400) throw new Error(t('アカウントを選べませんでした (HTTP {status})。', {status: select.status}));
    state = select.json?.registration_state;
  }
  if (state === 'completion_required') {
    const e = new Error(t('このアカウントは登録の続き（名前・生年月日）が必要です。ブラウザで一度ログインして完了させてください。'));
    e.reasonKind = 'completion-required';
    throw e;
  }
  if (!jar.some(c => c.name === 'hatch_sess')) throw new Error(t('ログインは通りましたが、セッションが発行されませんでした。'));
  // First-login disclosure consent; without it /api/session stays in activation.
  // A repeat login may refuse it — that refusal is not a login failure.
  try {
    await client.req('POST', '/api/hatch/accept-tos', {
      saw_meta_ai_tos: false,
      client_request_timestamp: String(Math.floor(Date.now() / 1000)),
      entry_point: 'web_onboarding_flow',
      nux_type: 'ROW',
      disclosure_version: 'HATCH_ROW_v0',
      disclosure_text: '次に進むことで、Muse利用規約およびMetaのAI利用規約に同意するものとします。これには利用者の権利と責任に関する重要な情報が含まれています。プライバシーに関するMuseのアプローチについて、詳しくはMuseプライバシーポリシーをご覧ください。',
    });
  } catch {}
  // A brand-new account has no VM until the home page is first loaded
  // (measured 2026-12-13: /api/session said status "none" with no vm_id, and
  // one GET / later the session carried vm_id/endpoint_url). Without this the
  // device registration's SDK-token prepare answers HTTP 400.
  try { await client.req('GET', '/'); } catch {}
  web.saveJar(jar, jarFile); 
  try { require('./login').rememberLoginContact(jarFile, contact); } catch {}
  // Best-effort readiness: a brand-new account's VM can take a while to appear.
  // The login itself has landed either way; device registration is next.
  const probe = probeImpl || web.probe;
  let stage = 'session';
  for (let i = 0; i < 24; i++) {
    stage = await probe(jar, jarFile).catch(() => 'error');
    if (stage === 'ready') break;
    await sleepImpl(5000);
  }
  log(stage === 'ready' ? t('ログインできました。') : t('ログインできました（VM の準備はまだのようです）。'));
  return {jar, contact, stage};
}

module.exports = {directLogin, makeClient};
