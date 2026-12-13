'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {constants} = require('node:os');

function parseRun(args) {
  const at = args.indexOf('--');
  if (at < 0 || !args[at + 1]) throw Error('Usage: muser proxy run [--account <name>] -- python script.py [args...]');
  const flags = args.slice(0, at);
  if (flags.length && (flags.length !== 2 || flags[0] !== '--account' || !flags[1] || flags[1].startsWith('-'))) {
    throw Error('run accepts only one --account <name> before --');
  }
  const [command, ...argv] = args.slice(at + 1);
  if (/\.(cmd|bat)$/i.test(command)) throw Error('run requires an executable such as python.exe, not a batch file');
  return {flags, command, argv};
}

// The values a script needs, after checking the helper really serves this account on loopback.
function checkedStatus(status, account) {
  if (!status?.ready || status.account !== account || status.switchingTo ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(status.proxy) || !status.caFile ||
      !path.isAbsolute(status.caFile) || !fs.statSync(status.caFile, {throwIfNoEntry: false})?.isFile()) {
    throw Error('Proxy or temporary CA unavailable. Check muser proxy status');
  }
  return {proxy: status.proxy, caFile: status.caFile, account: status.account, noProxy: 'localhost,127.0.0.1,::1'};
}

function scriptEnv(status, account) {
  const s = checkedStatus(status, account);
  // Windows treats environment keys case-insensitively. Avoid competing spellings
  // and keep the helper itself and the calling shell out of the proxy environment.
  const env = {...process.env};
  for (const name of Object.keys(env)) {
    if (/^((http|https|all|no)_proxy|(requests|curl)_ca_bundle|muser_proxy_(url|ca)|node_use_env_proxy)$/i.test(name)) delete env[name];
  }
  env.HTTP_PROXY = env.HTTPS_PROXY = s.proxy;
  env.NO_PROXY = s.noProxy;
  if (process.platform !== 'win32') {
    env.http_proxy = env.https_proxy = s.proxy;
    env.no_proxy = env.NO_PROXY;
  }
  env.REQUESTS_CA_BUNDLE = env.CURL_CA_BUNDLE = s.caFile;
  // The museproxy SDKs (tools/browser-proxy/sdk) read these first instead of calling muser again.
  env.MUSER_PROXY_URL = s.proxy;
  env.MUSER_PROXY_CA = s.caFile;
  // Node 24+ honours the proxy variables for fetch/http only with this switch; the CA is added, not replaced.
  env.NODE_USE_ENV_PROXY = '1';
  if (!env.NODE_EXTRA_CA_CERTS) env.NODE_EXTRA_CA_CERTS = s.caFile;
  return env;
}

function runScript({command, argv}, status, account) {
  const env = scriptEnv(status, account);
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, {env, stdio: 'inherit', shell: false, windowsHide: true});
    child.once('error', reject);
    child.once('close', (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] || 1) : 1)));
  });
}

module.exports = {parseRun, checkedStatus, scriptEnv, runScript};
