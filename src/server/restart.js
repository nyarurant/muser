'use strict';
// A restart is not "stop && serve": never signal a process, never start a
// second copy on an ambiguous stop, and never infer idle from !busy alone.
const fs = require('node:fs');
const path = require('node:path');
const {t} = require('../i18n');
const {ensureServer, PROTOCOL} = require('./ensure-server');

const positive = n => Number.isSafeInteger(n) && n > 0;
const identity = live => ({pid: live.pid, startedAt: live.startedAt});
const sameProcess = (a, b) => a.pid === b.pid && a.startedAt === b.startedAt;
const sameTarget = (a, b) => b && a.pid === b.pid && a.port === b.port && a.token === b.token;
const unknown = () => ({ok: false, reason: 'unknown-state', message: t('サーバーが待機中か確認できないため、再起動しませんでした。')});
const busy = () => ({ok: false, reason: 'busy', message: t('作業中または入力待ちです。作業がすべて終わってからもう一度試してください。')});
const changed = () => ({ok: false, reason: 'changed', message: t('対象のサーバーが変わりました。状態を確認し直してください。')});
const stopFailed = () => ({ok: false, reason: 'stop-failed', message: t('サーバーの終了を確認できませんでした。強制終了や別プロセスの起動はしていません。')});
const startFailed = () => ({ok: false, reason: 'start-failed', message: t('新しい Muser Server の起動を確認できませんでした。')});

function checkSummary(live) {
  if (!positive(live?.pid) || !positive(live.startedAt) || live.protocol !== PROTOCOL ||
      live.setup?.phase !== 'done' || live.service || !Array.isArray(live.sessions)) return unknown();
  if (live.sessions.some(s => s?.busy || s?.approval) || live.canStopForUpdate === false) return busy();
  if (live.sessions.some(s => s?.busy !== false || s?.approval !== false)) return unknown();
  if (live.canStopForUpdate === true) return null;
  // This exception is for the known v6 legacy schema only, not a new or
  // malformed server, and never overrides an explicit refusal.
  if ('canStopForUpdate' in live || live.version !== '0.3.9') return unknown();
  return null;
}

// Legacy servers have no conditional stop. Even explicit confirmation cannot
// override work we CAN see. Require a complete snapshot of each conversation.
async function checkLegacy(info, live, discovery) {
  const results = await Promise.all(live.sessions.map(async row => {
    if (typeof row.id !== 'string' || !row.id) return unknown();
    const path = '/api/s/' + encodeURIComponent(row.id) + '/state';
    const res = await discovery.request(info, 'GET', path, undefined, 3000).catch(() => null);
    const s = res?.status === 200 && res.json;
    if (!s || typeof s.busy !== 'boolean' || !Array.isArray(s.queue) ||
        !Array.isArray(s.agents) || !Array.isArray(s.shells) || !s.live || typeof s.live !== 'object' || Array.isArray(s.live) ||
        !Number.isSafeInteger(s.approvalQueue) || !('question' in s) || !('approval' in s)) return unknown();
    if (s.busy || s.approval || s.approvalQueue || s.question || s.menu || s.reasonFor || s.prompt ||
        s.limitInput || s.addFlow || s.queue.length || s.focus?.status === 'needs_input' ||
        s.live.running || s.live.bangRunning || s.shells.some(sh => sh?.running !== false) ||
        s.agents.some(a => !a?.state || a.state === 'working' || a.state === 'starting')) return busy();
    return null;
  }));
  return results.find(Boolean);
}

async function restartServer(options = {}, deps = {}) {
  const discovery = deps.discovery || require('./discovery');
  const ensure = deps.ensure || ensureServer;
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const expected = {pid: Number(options.expectPid), startedAt: Number(options.expectStartedAt)};
  const bound = options.expectPid !== undefined || options.expectStartedAt !== undefined;
  if ((bound || options.confirmLegacyIdle) && ![options.expectPid, options.expectStartedAt]
      .every(n => /^[1-9]\d*$/.test(String(n)) && positive(Number(n)))) {
    return {ok: false, reason: 'invalid-arguments', message: t('使い方: muser server restart [--json] [--confirm-legacy-idle --expect-pid PID --expect-started-at MS]')};
  }

  const info = discovery.readServer();
  // A broken discovery record is not evidence that no server exists.
  if (!info) {
    if (bound) return changed();
    // readServer() returns null for both absent and unreadable records. Only
    // ENOENT permits a first start; its spawn lock needs a parent directory.
    try { fs.statSync(discovery.serverFile()); return unknown(); }
    catch (e) { if (e.code !== 'ENOENT') return unknown(); }
    try { fs.mkdirSync(path.dirname(discovery.serverFile()), {recursive: true}); }
    catch { return startFailed(); }
  } else if (!positive(info.pid) || !positive(info.port) || !info.token) return unknown();

  let previousPid;
  if (info && discovery.pidAlive(info.pid)) {
    if (bound && expected.pid !== info.pid) return changed();
    const live = await discovery.probeServer(info).catch(() => null);
    if (!live) return unknown();
    if (live.pid !== info.pid || (bound && !sameProcess(live, expected)) ||
        (info.startedAt != null && info.startedAt !== live.startedAt)) return changed();
    const denied = checkSummary(live);
    if (denied) return denied;
    const target = identity(live);
    const legacy = live.canStopForUpdate !== true;
    if (legacy) {
      const blocked = await checkLegacy(info, live, discovery);
      if (blocked) return blocked;
      if (!options.confirmLegacyIdle) {
        return {ok: false, reason: 'legacy-confirmation-required', ...target,
          version: live.version, message: t('旧版は停止直前の作業確認に未対応です。すべての作業が終わったことを確認した場合のみ実行してください: muser server restart --confirm-legacy-idle --expect-pid {pid} --expect-started-at {startedAt}', target)};
      }
      // Confirm the same server still hosts the same conversations. The old
      // route cannot close the last race; the operator explicitly owns that gap.
      const latest = await discovery.probeServer(info).catch(() => null);
      if (!latest) return unknown();
      if (!sameProcess(target, latest) || latest.version !== live.version || 'canStopForUpdate' in latest) return changed();
      const veto = checkSummary(latest);
      if (veto) return veto;
      if (latest.sessions.length !== live.sessions.length ||
          latest.sessions.some((s, i) => s.id !== live.sessions[i].id)) return changed();
      // The summary cannot show a question, queued work or a shell begun since the first
      // read, so read every conversation's state again right before the stop.
      const late = await checkLegacy(info, latest, discovery);
      if (late) return late;
    } else if (options.confirmLegacyIdle) return changed();
    if (!sameTarget(info, discovery.readServer())) return changed();

    const route = legacy ? '/api/server/stop' : '/api/server/stop-if-idle';
    const res = await discovery.request(info, 'POST', route, target, 5000).catch(() => null);
    if (res?.status === 409) return busy();
    if (res?.status !== 200 || res.json?.ok !== true) return stopFailed();
    // A silent socket is not proof of exit. Require the old process to be
    // gone before the normal discovery/spawn lock can start a replacement.
    for (let n = 0; n < 40 && discovery.pidAlive(info.pid); n++) await sleep(250);
    if (discovery.pidAlive(info.pid)) return stopFailed();
    previousPid = info.pid;
  } else if (bound) return changed();

  const ready = await ensure({lockFile: discovery.serverFile() + '.spawnlock'}).catch(() => null);
  if (!['ready', 'setup'].includes(ready?.status) || !ready.info || !ready.live ||
      !sameTarget(ready.info, discovery.readServer())) return startFailed();
  const now = await discovery.probeServer(ready.info).catch(() => null);
  if (!positive(now?.pid) || !positive(now.startedAt) || now.pid === previousPid ||
      !sameProcess(now, ready.live) || now.protocol !== PROTOCOL) return startFailed();
  const result = {ok: true, reason: previousPid ? 'restarted' : 'started', previousPid, ...identity(now), version: now.version};
  result.message = previousPid ? t('Muser Server を再起動しました（pid {previousPid} → {pid}）。', result) : t('Muser Server を起動しました（pid {pid}）。', result);
  return result;
}

module.exports = {restartServer};
