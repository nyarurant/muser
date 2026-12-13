'use strict';
// muser service mode (opt-in, Windows): the Muser Server starts at boot as a dedicated local
// account, so Muse, Codex, Claude and agy are reachable from the phone before anyone signs in.
// When the user signs in, their own `muser serve` (the logon autostart) asks that server to hand
// over (POST /api/server/handover): it stops once nothing is in progress, and the user's server
// takes its place.
//
//   muser service install [--account NAME]   one UAC prompt: account, rights, folder access, task
//   muser service uninstall [--remove-account]
//   muser service status
// Logins are read by the service account in the shared form (`muser server share-login`, which
// install turns on). Without service mode nothing here runs: no account, no task, no admin.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');

const TASK = 'muser-service';
const DEFAULT_ACCOUNT = 'MuserSvc';
const ACCOUNT_RE = /^[A-Za-z][A-Za-z0-9_-]{0,19}$/;

function muserDir() { return path.join(os.homedir(), '.muser'); }
function startScriptPath() { return path.join(muserDir(), 'service-start.cmd'); }
function binFile() { return path.join(__dirname, '..', '..', 'bin', 'muser.js'); }

// What the task runs: the server on the user's profile, marked as the service one.
function startScript({home = os.homedir(), node = process.execPath, bin = binFile()} = {}) {
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return [
    '@echo off',
    'rem muser service mode (src/server/service.js): the Muser Server before sign-in, on this profile.',
    `set "USERPROFILE=${home}"`,
    `set "HOME=${home}"`,
    `set "LOCALAPPDATA=${local}"`,
    `set "APPDATA=${roaming}"`,
    'set "MUSER_SERVICE=1"',
    'set "MUSER_BACKGROUND=1"',
    `cd /d "${home}"`,
    `"${node}" "${bin}" serve`,
    '',
  ].join('\r\n');
}

function writeStartScript(opts) {
  fs.mkdirSync(muserDir(), {recursive: true});
  fs.writeFileSync(startScriptPath(), startScript(opts));
  return startScriptPath();
}

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
// Run src/server/service-install.ps1 elevated (one UAC prompt) and read its result file.
function runElevated(args, {exec = execFile} = {}) {
  const script = path.join(__dirname, 'service-install.ps1');
  const resultFile = path.join(os.tmpdir(), 'muser-service-' + process.pid + '-' + Date.now() + '.json');
  const inner = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args, '-ResultFile', resultFile].map(psQuote).join(',');
  const outer = `$p = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @(${inner}); exit $p.ExitCode`;
  return new Promise(resolve => {
    exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', outer], {windowsHide: true, timeout: 15 * 60 * 1000}, err => {
      let result = null;
      try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch {}
      try { fs.unlinkSync(resultFile); } catch {}
      if (!result) result = {status: 'failed', message: err ? (/canceled|キャンセル|1223/i.test(String(err.message)) ? 'UAC was cancelled' : String(err.message).split('\n')[0]) : 'no result'};
      resolve(result);
    });
  });
}

async function install({account = DEFAULT_ACCOUNT, dryRun = false, elevate = runElevated} = {}) {
  if (process.platform !== 'win32') throw new Error('service mode is for Windows');
  if (!ACCOUNT_RE.test(account)) throw new Error('invalid account name: ' + account);
  const plan = {account, task: TASK, profile: os.homedir(), startScript: startScriptPath()};
  if (dryRun) return {status: 'dry-run', plan, script: startScript()};
  // The service account reads the logins in the shared (LocalMachine) form.
  const store = require('../secure-store');
  if (!store.sharingEnabled()) store.setSharing(true);
  writeStartScript();
  const r = await elevate(['-Action', 'Install', '-UserProfile', os.homedir(), '-Account', account, '-StartCmd', startScriptPath()]);
  return {...r, plan};
}

async function uninstall({account = DEFAULT_ACCOUNT, removeAccount = false, elevate = runElevated} = {}) {
  if (process.platform !== 'win32') throw new Error('service mode is for Windows');
  if (!ACCOUNT_RE.test(account)) throw new Error('invalid account name: ' + account);
  const r = await elevate(['-Action', 'Uninstall', '-UserProfile', os.homedir(), '-Account', account, ...(removeAccount ? ['-RemoveAccount'] : [])]);
  if (r.status === 'uninstalled') { try { fs.unlinkSync(startScriptPath()); } catch {} }
  return r;
}

function status({exec = execFile} = {}) {
  return new Promise(resolve => {
    exec('schtasks.exe', ['/query', '/tn', TASK, '/fo', 'csv', '/nh'], {windowsHide: true, timeout: 15000}, (err, stdout, stderr) => {
      if (err) {
        // The task runs as the service account, so a non-elevated query is refused ("Access is
        // denied") even when it is installed. Only "not found" means not installed; otherwise the
        // start script install wrote (uninstall removes it) says whether it is there.
        const text = String(stderr || '') + String(stdout || '') + String(err.message || '');
        const script = fs.existsSync(startScriptPath()) ? startScriptPath() : null;
        if (/cannot find|見つかりません/i.test(text) || !script) return resolve({installed: false});
        return resolve({installed: true, task: TASK, state: null, hidden: true, startScript: script});
      }
      const cols = String(stdout).trim().split(/\r?\n/)[0]?.split('","').map(x => x.replace(/^"|"$/g, '')) || [];
      resolve({installed: true, task: TASK, state: cols[2] || null, startScript: fs.existsSync(startScriptPath()) ? startScriptPath() : null});
    });
  });
}

// --- the handover at sign-in ------------------------------------------------------------------
const isService = () => process.env.MUSER_SERVICE === '1';
// A user's `muser serve` found a live server: when that one is the service-mode server, ask it to
// hand over and wait for it to go (it stops once nothing is in progress), so this process can
// start the user's own. Returns true when the way is clear.
async function takeOver(info, live, {discovery = require('./discovery'), waitMs = 30 * 60 * 1000, everyMs = 3000, log = () => {}} = {}) {
  if (!live?.service || isService()) return false;
  // Only a service with the idle-check contract can safely wait for work to
  // finish. Older builds would miss a question, queued message or live shell.
  if (typeof live.canStopForUpdate !== 'boolean') return false;
  try { await discovery.request(info, 'POST', '/api/server/handover', {}); } catch {}
  log('service');
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, everyMs));
    const still = await discovery.probeServer(info).catch(() => null);
    if (!still) return true;
  }
  return false;
}

// Is the profile's own Windows user signed in (any session, active or disconnected)? Read from
// `quser`. null when that can't be told (not Windows, quser missing or refused): callers then
// keep the old behaviour. 2026-12-11: the service-mode server came up 13 minutes after the user
// had signed in, nobody asked it to hand over, and every window ran as the service account
// (agy, rg and the user's logins missing there).
function userSignedIn({profile = os.homedir(), platform = process.platform, run} = {}) {
  if (platform !== 'win32') return null;
  const name = path.basename(String(profile || '')).toLowerCase();
  if (!name) return null;
  let out;
  try {
    out = run ? run() : require('node:child_process').execFileSync('quser.exe', [], {encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
  } catch (e) {
    // quser exits 1 with nothing on stdout when nobody is signed in.
    if (e && e.status === 1 && !String(e.stdout || '').trim()) return false;
    return null;
  }
  const users = String(out || '').split(/\r?\n/).slice(1).map(l => l.replace(/^[>\s]+/, '').split(/\s+/)[0]).filter(Boolean).map(u => u.toLowerCase());
  // quser cuts long names to 20 characters.
  return users.some(u => u === name || (u.length >= 20 && name.startsWith(u)));
}

// A window of the signed-in user found the service-mode server answering. Idle → ask it to hand
// over now and wait (briefly) for it to go, so the caller can start the user's own server before
// attaching. Busy → leave it running (stopping would cut a turn) and say so.
async function handOverNow(info, live, {discovery = require('./discovery'), waitMs = 15000, everyMs = 250} = {}) {
  if (!live?.service || isService()) return {handedOver: false, reason: 'not-service'};
  if (typeof live.canStopForUpdate !== 'boolean') return {handedOver: false, reason: 'unsupported'};
  const sessions = Array.isArray(live.sessions) ? live.sessions : [];
  if (!live.canStopForUpdate || sessions.some(s => s && (s.busy || s.approval))) return {handedOver: false, reason: 'busy'};
  try { await discovery.request(info, 'POST', '/api/server/handover', {}); } catch { return {handedOver: false, reason: 'request-failed'}; }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    const still = await discovery.probeServer(info).catch(() => null);
    if (!still) return {handedOver: true};
    await new Promise(r => setTimeout(r, everyMs));
  }
  return {handedOver: false, reason: 'still-running'};
}

// Busy service server: a hidden `muser serve` of this user waits for it (takeOver) and starts the
// user's own server once it has gone, like the logon autostart does. One waiter at a time.
function handoverLockFile() { return require('./discovery').serverFile() + '.handover'; }
function lockHandover(file = handoverLockFile(), pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }) {
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeFileSync(fd, JSON.stringify({pid: process.pid, at: Date.now()})); fs.closeSync(fd);
    return () => { try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file); } catch {} };
  } catch {
    try {
      const held = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (held.pid && pidAlive(held.pid)) return null;
      fs.unlinkSync(file);
    } catch { try { fs.unlinkSync(file); } catch {} }
    try { return lockHandover(file, () => true); } catch { return null; }
  }
}
function handOverInBackground({file = handoverLockFile(), spawnFn = require('node:child_process').spawn} = {}) {
  try {
    const held = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (held.pid) { try { process.kill(held.pid, 0); return false; } catch (e) { if (e.code === 'EPERM') return false; } }
  } catch {}
  const child = spawnFn(process.execPath, [binFile(), 'serve'], {detached: true, stdio: 'ignore', windowsHide: true, env: {...process.env, MUSER_BACKGROUND: '1'}});
  child.unref?.();
  return true;
}

module.exports = {TASK, DEFAULT_ACCOUNT, startScript, startScriptPath, writeStartScript, install, uninstall, status, takeOver, isService, runElevated, userSignedIn, handOverNow, lockHandover, handoverLockFile, handOverInBackground};
