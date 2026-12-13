'use strict';
// Send HTTP from Node through the Muse browser proxy (museproxy). No dependencies.
// Needs muser on PATH (or MUSER_BIN). CORS rules of the cloud browser still apply.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const {execFileSync} = require('node:child_process');

function env(account) {
  const url = process.env.MUSER_PROXY_URL, ca = process.env.MUSER_PROXY_CA;
  if (url && ca && account === undefined) return {proxy: url, caFile: ca, account: null, noProxy: 'localhost,127.0.0.1,::1'};
  const args = ['proxy', 'env'];
  if (account !== undefined) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(account))) throw Error('invalid account name');
    args.push('--account', String(account));
  }
  const exe = process.env.MUSER_BIN || 'muser';
  // muser is a .cmd shim on Windows; cmd.exe gets only fixed words and a checked account name.
  const [file, argv] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', exe, ...args]] : [exe, args];
  let out;
  try { out = execFileSync(file, argv, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true}); }
  catch (e) { throw Error('muser proxy env failed: ' + String(e.stderr || e.message).trim()); }
  const line = out.split(/\r?\n/).filter(l => l.startsWith('{')).pop();
  if (!line) throw Error('muser proxy env printed nothing');
  return JSON.parse(line);
}

function proxyEnv(e) { return {HTTP_PROXY: e.proxy, HTTPS_PROXY: e.proxy, NO_PROXY: e.noProxy}; }

// Agents for http.request / https.request (and libraries that take an agent, e.g. axios).
function agents(account) {
  const e = env(account), ca = [...tls.rootCertificates, fs.readFileSync(e.caFile, 'utf8')];
  return {http: new http.Agent({proxyEnv: proxyEnv(e)}), https: new https.Agent({proxyEnv: proxyEnv(e), ca})};
}

// Process-wide: global fetch, http and https go through the proxy and trust its CA from now on.
function install(account) {
  const e = env(account);
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), fs.readFileSync(e.caFile, 'utf8')]);
  http.setGlobalProxyFromEnv(proxyEnv(e));
  return e;
}

module.exports = {env, agents, install};
