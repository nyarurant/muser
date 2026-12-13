'use strict';
// Command handling shared by `muser overnight` (bin/muser.js) and `/overnight`
// (src/ui/controller.mjs): both feed word arrays in and print/note the lines
// that come back, so the two surfaces can never drift apart in wording.
// Options are key=value words (max-tokens=, max-tasks=, at=, account=, cwd=,
// wait=1) — bin/muser.js' global flag parser stays untouched that way.
const path = require('node:path');
const {t} = require('../i18n');
const Q = require('./queue');
const R = require('./run');

const OPTIONS = {
  add: ['account', 'cwd'],
  start: ['max-tokens', 'max-tasks', 'at', 'account', 'wait', 'approval'],
  config: ['approval'],
};
const OPTION_NAMES = new Set(Object.values(OPTIONS).flat());

function splitOpts(words, sub) {
  const opts = {}, rest = [];
  // Only LEADING key=value words are options. Once the first non-option
  // word starts the prompt, every remaining word is prompt text verbatim
  // — 'add write the at=22:30 report' must queue that sentence whole, not
  // strip at= (which add never reads) or apply account=/cwd= mid-sentence.
  let inOpts = true;
  for (const w of words) {
    if (inOpts) {
      const m = /^([a-z][a-z-]*)=(.*)$/.exec(w);
      if (m && OPTION_NAMES.has(m[1])) {
        const [, key, value] = m;
        // A misspelled or dropped constraint must not turn into an
        // immediate, unpinned or differently authorised night run.
        if ((sub && !OPTIONS[sub].includes(key)) || Object.hasOwn(opts, key))
          throw new Error(t('{flag} はこの使い方では使えません。使い方: muser --help', {flag: key + '='}));
        if (!value.trim() && !key.startsWith('max-'))
          throw new Error(t('{flag} には値が必要です。使い方: muser --help', {flag: key + '='}));
        opts[key] = value;
        continue;
      }
      inOpts = false;
    }
    rest.push(w);
  }
  return {opts, rest};
}
function parseAt(v, now = Date.now()) {
  if (!v) return null;
  const hm = /^(\d{1,2}):(\d{2})$/.exec(v);
  if (hm) { const h = Number(hm[1]), m = Number(hm[2]); if (h > 23 || m > 59) throw new Error(t('at= の時刻が読めません: {v}（例: at=22:30）', {v})); const d = new Date(now); d.setHours(h, m, 0, 0); if (d.getTime() <= now) d.setDate(d.getDate() + 1); return d.getTime(); }
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) throw new Error(t('at= の時刻が読めません: {v}（例: at=22:30）', {v}));
  // A full ISO date-time names ONE moment, unlike HH:MM (a time of day,
  // which rolls to tomorrow above): a past ISO moment returning as-is
  // made run.js's `at > now` check skip the wait and start at once, the
  // opposite of what was asked (audit wave 9). Say so instead.
  if (ms <= now) throw new Error(t('過去の時刻です: {v}', {v}));
  return ms;
}
// start caps arrive as key=value strings: accept only what bin's valued
// flags accept (/^\d+$/), so spellings Number() would silently reinterpret
// — 0x10 -> 16, 1e3 -> 1000, -1, 1.5, and '' -> 0 (which even reads as
// "unlimited") — are refused in words instead of becoming a different cap.
function parseCap(raw, flag) {
  const bad = () => new Error(t('{flag} には 0 以上の整数を指定してください（0 で無制限）。', {flag}));
  if (!/^\d+$/.test(raw)) throw bad();
  const n = Number(raw);
  if (!Number.isFinite(n)) throw bad(); // an absurdly long digit string overflows to Infinity
  return n;
}
function usageError() { return new Error(t('使い方: muser overnight [add <頼み> | list | remove <id> | start [max-tokens=N] [max-tasks=N] [at=HH:MM] [wait=1] | report | estimate | config [approval=edit-auto|confirm-all|bypass]]')); }

// Returns {lines} (and {report} for start). Throws Error on bad input.
async function overnightCli(words, inj = {}) {
  const base = inj.baseDir ? {baseDir: inj.baseDir} : {};
  const [sub = 'list', ...tail] = words;
  const settings = inj.settings || require('../settings');
  if (sub === 'add') {
    const {opts, rest} = splitOpts(tail, sub);
    // Through updateQueue (wave 15): the load-add-save happens under the
    // queue lock, so two adds at once — or an add while a run is saving —
    // can no longer erase each other.
    // The folder's git check spawns git. Do it before taking the queue lock, so the lock is held
    // only for load-add-save; when it fails, addItem repeats it under the lock and reports it.
    const fields = {prompt: rest.join(' '), cwd: opts.cwd || '.', relativeTo: inj.cwd,
      account: opts.account || inj.account || null, ...(inj.runGit ? {runGit: inj.runGit} : {})};
    // The prompt's own checks first, with no git run and no lock (an empty queue: no duplicates yet).
    Q.addItem({version: 1, items: []}, fields, {skipGitCheck: true});
    let checked = false;
    try { checked = require('../worktree-pool.js').isGitRepo({repoDir: path.resolve(inj.cwd || process.cwd(), String(fields.cwd)), ...(inj.runGit ? {runGit: inj.runGit} : {})}); } catch {}
    const item = Q.updateQueue(queue => Q.addItem(queue, fields, checked ? {skipGitCheck: true} : {}), base);
    return {lines: [t('夜間作業に積みました: {id}', {id: item.id}), oneQueueLine(item)]};
  }
  if (sub === 'list') {
    if (tail.length) throw usageError();
    return {lines: R.formatQueue(Q.loadQueue(base))};
  }
  if (sub === 'remove') {
    if (tail.length !== 1 || typeof tail[0] !== 'string' || !tail[0].trim()) throw usageError();
    let item;
    try { item = Q.updateQueue(queue => { const found = Q.removeItem(queue, tail[0]); if (!found) throw new Error(t('その ID の頼みはありません: {id}', {id: tail[0]})); return found; }, base); }
    catch (e) { if (e.code === 'ambiguous') throw new Error(t('その ID にあてはまる頼みが複数あります。もう少し長く指定してください。')); throw e; }
    return {lines: [t('夜間作業から外しました: {id}', {id: item.id})]};
  }
  if (sub === 'clear') {
    if (tail.length) throw usageError();
    const cleared = Q.updateQueue(queue => { const before = queue.items.length; queue.items = queue.items.filter(i => !['done', 'failed', 'skipped'].includes(i.status)); return before - queue.items.length; }, base);
    return {lines: [t('終わった頼みを {n} 件片付けました。', {n: cleared})]};
  }
  if (sub === 'estimate') {
    if (tail.length) throw usageError();
    const queue = Q.loadQueue(base);
    // Without an injected reader the real account pool answers, so the
    // estimate names the accounts like the design's common rule asks
    // (features-debug #37: bin passed nothing and the line vanished).
    const statuses = await R.readStatuses(inj.statusesFn || R.defaultStatuses, inj.statusesTimeoutMs);
    if (!statuses) throw new Error(t('アカウント候補を確認できません。'));
    return {lines: R.formatEstimate(Q.estimate(queue, {statuses}), {maxTokens: settings.numberValue('overnightTokenCap'), maxTasks: settings.numberValue('overnightMaxTasks')})};
  }
  if (sub === 'report') {
    if (tail.length) throw usageError();
    return {lines: R.formatReport(R.loadLatestReport(base))};
  }
  if (sub === 'config') {
    const {opts, rest} = splitOpts(tail, sub);
    if (rest.length) throw usageError();
    if (opts.approval) {
      R.approvalMode(opts.approval);
      settings.setOvernightApproval(opts.approval);
    }
    return {lines: [t('夜間作業の設定: 承認={approval} / トークン上限={tokens} / 件数上限={tasks}', {approval: settings.overnightApproval(), tokens: settings.numberValue('overnightTokenCap') || t('なし'), tasks: settings.numberValue('overnightMaxTasks') || t('なし')})]};
  }
  if (sub === 'start') {
    const {opts, rest} = splitOpts(tail, sub);
    if (rest.length) throw usageError();
    if (opts.wait !== undefined && !['0', '1'].includes(opts.wait))
      throw new Error(t('{flag} は {choices} のいずれかを指定してください。', {flag: 'wait=', choices: '0 / 1'}));
    const caps = {maxTokens: opts['max-tokens'] !== undefined ? parseCap(opts['max-tokens'], 'max-tokens=') : settings.numberValue('overnightTokenCap'), maxTasks: opts['max-tasks'] !== undefined ? parseCap(opts['max-tasks'], 'max-tasks=') : settings.numberValue('overnightMaxTasks')};
    if (!Number.isFinite(caps.maxTokens) || !Number.isFinite(caps.maxTasks)) throw usageError();
    const report = await R.runOvernight({...base, ...(inj.statusesFn ? {statusesFn: inj.statusesFn} : {}), ...inj.run, approval: opts.approval || settings.overnightApproval(), account: opts.account || inj.account || null, maxTokens: caps.maxTokens, maxTasks: caps.maxTasks, at: parseAt(opts.at), waitForReset: opts.wait === '1'});
    // The run already took its estimate before dispatch. Do not perform a
    // second unbounded inventory outside the run lock just for the header.
    return {lines: [...R.formatEstimate(report.estimate, caps), ...R.formatReport(report)], report};
  }
  throw usageError();
}
function oneQueueLine(i) { return i.id.slice(0, 10) + '  [' + R.statusLabel(i.status) + '] ' + R.oneLine(i.prompt, 100); }

module.exports = {overnightCli, splitOpts, parseAt};
