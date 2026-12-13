'use strict';
// The overnight run itself (design new-features.md §8): queued tasks run one
// by one, each in its own git worktree + branch through `muser exec`, on the
// account with the most allowance left. Judgement calls do not stop the
// night: a runner may report questions (it picked the likeliest answer and
// went on) and they are saved on the item for the morning. Approvals follow
// the overnight setting — default 'edit-auto': edits run automatically,
// commands that need confirmation are declined by the headless exec, and a
// task that hits one is DEFERRED to the morning instead of being approved
// blind. Usage caps (tokens / tasks) stop the run cleanly between tasks.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {StringDecoder} = require('node:string_decoder');
const {renameRetry} = require('../config');
const {t, lang} = require('../i18n');
const {formatTokens} = require('../turn-usage');
const Q = require('./queue');
const W = require('./worktree');
const WL = require('./worklog-read');

const APPROVAL_TO_MODE = Object.freeze({'edit-auto': 'auto-edit', 'confirm-all': 'default', 'bypass': 'bypass'});
function approvalMode(approval) {
  if (typeof approval !== 'string' || !Object.hasOwn(APPROVAL_TO_MODE, approval))
    throw new Error(t('{flag} は {choices} のいずれかを指定してください。', {flag: 'approval=', choices: Object.keys(APPROVAL_TO_MODE).join(' / ')}));
  return APPROVAL_TO_MODE[approval];
}
const oneLine = (s, n = 200) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

// Consume JSONL as it arrives. Retain only one bounded line, the final
// result and a few declined commands, never a whole night's tool traffic.
// A lost record could be a declined command, so overflow fails closed.
function execOutput(maxLineChars) {
  const decoder = new StringDecoder('utf8');
  let tail = '', skipping = false, overflow = false, started = false, session = null, result = null;
  const declined = [];
  function record(line) {
    if (!line.trim()) return;
    let e;
    try { e = JSON.parse(line); } catch { started = true; return; }
    if (e?.type === 'result') {
      if (result) started = true;
      result = e;
      return;
    }
    // exec emits start before the first turn. Any intervening output
    // also rules out a safe automatic pre-connect retry.
    started = true;
    if (e?.type === 'start') session = e.session || null;
    if (e?.type === 'tool' && e.declined && declined.length < 20) {
      declined.push(oneLine((e.command || '') + ' ' + (e.summary || ''), 120));
    }
  }
  function consume(text) {
    for (let i = 0; i < text.length;) {
      const end = text.indexOf('\n', i);
      const part = text.slice(i, end < 0 ? undefined : end);
      if (tail.length + part.length > maxLineChars) { overflow = skipping = true; tail = ''; }
      if (!skipping) tail += part;
      if (end < 0) break;
      if (!skipping) record(tail);
      tail = ''; skipping = false; i = end + 1;
    }
  }
  return {
    write(chunk) { consume(typeof chunk === 'string' ? chunk : decoder.write(chunk)); },
    finish({code, signal, timedOut, err}) {
      consume(decoder.end());
      if (tail && !skipping) record(tail);
      const focusStatus = result?.focus?.status || (result?.completed === false ? 'incomplete' : null);
      // Exit 2 is exec's intentional "Focus incomplete", not a crash.
      const validExit = !signal && (code === 0 || (code === 2 && focusStatus && focusStatus !== 'complete'));
      const ok = !!(result?.ok === true && validExit && !timedOut && !overflow);
      const u = result?.turnUsage || result?.usage || {};
      const tokens = (Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0);
      const exit = 'muser exec exited ' + (signal || code);
      const error = timedOut ? 'muser exec timed out' : overflow ? 'muser exec JSON line too long'
        : !result?.ok ? oneLine(result?.error || err || exit, 300) : exit;
      return {ok, error: ok ? undefined : error, timedOut, session: result?.session || session,
        beforeStart: !started && !timedOut && !overflow && !signal && code === 1 && result?.ok === false && !result.session,
        reply: oneLine(result?.reply, 500), tokens, needsConfirmation: declined.length > 0,
        declinedCommands: declined, focusStatus, questions: []};
    },
  };
}

// One exec per worktree. Even when a descendant holds a pipe open or a
// child ignores termination, the timeout must settle without a close event.
function makeExecRunner({binFile = path.join(__dirname, '..', '..', 'bin', 'muser.js'), spawnFn = spawn,
  timeoutMs = 2 * 60 * 60 * 1000, killGraceMs = 5000, maxLineChars = 8 * 1024 * 1024} = {}) {
  return function execRunner({item, cwd, account, mode}) {
    return new Promise((resolve, reject) => {
      const args = [binFile, 'exec', '--json', '--cd', cwd, '--mode', mode, ...(account ? ['--account', account] : []), '--', item.prompt];
      const child = spawnFn(process.execPath, args, {cwd, windowsHide: true});
      const output = execOutput(maxLineChars);
      let err = '', timedOut = false, settled = false, grace;
      function finish(code, signal, error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(grace);
        if (error) reject(error);
        else resolve(output.finish({code, signal, timedOut, err}));
      }
      const timer = setTimeout(() => {
        timedOut = true;
        grace = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          for (const stream of [child.stdin, child.stdout, child.stderr]) {
            try { stream?.destroy?.(); } catch {}
          }
          try { child.unref?.(); } catch {}
          finish(null, null);
        }, killGraceMs);
        try { child.kill(); } catch {}
      }, timeoutMs);
      child.stdout?.on('data', d => { if (!settled) output.write(d); });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', d => { if (!settled) err = (err + d).slice(-4000); });
      child.on('error', e => { if (!timedOut) finish(null, null, e); });
      child.once('close', (code, signal) => finish(code, signal));
    });
  };
}

async function defaultStatuses() {
  const rows = await require('../account-pool').statuses();
  // The real registry always has at least the default account. Explicit
  // no-pool callers can still inject a successful empty array.
  return rows.length ? rows : null;
}

// A whole inventory is several asynchronous reads. Bound the total wait,
// not just each individual HTTP request. An outage is not free allowance.
async function readStatuses(statusesFn, timeoutMs = 60000) {
  let timer;
  try {
    const rows = await Promise.race([
      Promise.resolve().then(statusesFn),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (!Array.isArray(rows) || !rows.every(s => s && typeof s.id === 'string' && s.id.trim() && typeof s.available === 'boolean')) return null;
    return rows;
  } catch { return null; }
  finally { clearTimeout(timer); }
}
const realSleep = ms => new Promise(r => setTimeout(r, ms));

// Waits are slept in small chunks, re-reading the wall clock after every
// chunk (wave 11): one long sleep computed from a single clock reading
// ends at the wrong wall moment when the clock jumps — too early when it
// is set back, too late when it leaps forward past the target. The chunk
// count is capped generously past the planned number of chunks (a clock
// setback legitimately needs a few extra), so a fake sleep that never
// moves the clock cannot spin this loop forever.
const SLEEP_CHUNK_MS = 1000;
async function sleepUntil(targetMs, now, sleep) {
  const planned = targetMs - now();
  if (!(planned > 0)) return;
  // The chunk budget is RE-COMPUTED while a remainder is left (wave 15):
  // whenever the remaining time grows — the clock was set back, so the
  // wait legitimately got longer — the budget is extended from the new
  // remainder instead of the run waking at the old cap. A clock that
  // never moves and never grows the remainder still exhausts the budget,
  // so a fake sleep that does not advance time cannot spin forever.
  let maxChunks = Math.ceil(planned / SLEEP_CHUNK_MS) + 120;
  let prevRemaining = planned;
  for (let i = 0; i < maxChunks; i++) {
    const remaining = targetMs - now();
    if (!(remaining > 0)) return;
    if (remaining > prevRemaining) maxChunks = i + Math.ceil(remaining / SLEEP_CHUNK_MS) + 120;
    prevRemaining = remaining;
    await sleep(Math.min(remaining, SLEEP_CHUNK_MS));
  }
}

// Saving the queue mid-run is a three-way merge (wave 15, on top of the
// wave-11 re-read): the state this run loaded at the start (the baseline
// closure in runOvernight), the queue on disk now, and this run's memory
// are merged under the queue lock via updateQueue — items another process
// added survive, items it removed are dropped from the run's copy too,
// and the run's own item states win for the items it touched. Never bypass
// the lock or advance the baseline after a failed save: dispatching a task
// whose identity is not on disk could replay it after a crash.

class QueueSaveError extends Error {}

async function runOvernight(opts = {}) {
  // An explicit but invalid policy is not the default. Reject it before
  // taking the lock or touching any queued or interrupted tasks.
  const {approval = 'edit-auto'} = opts;
  const mode = approvalMode(approval);
  // One run at a time across processes (wave 15): the run lock is held for
  // the whole night and released whatever happens; a live holder refuses
  // the second start in words, a dead holder's lock is reclaimed inside
  // acquireRunLock. opts.runLock === false is the test seam for a caller
  // that already serialises runs itself.
  const releaseRunLock = opts.runLock === false ? null : Q.acquireRunLock(opts);
  try { return await runOvernightLocked(opts, approval, mode); }
  finally { if (releaseRunLock) releaseRunLock(); }
}

async function runOvernightLocked(opts, approval, mode) {
  const now = opts.now || (() => Date.now());
  const sleep = opts.sleep || realSleep;
  const runner = opts.runner || makeExecRunner();
  const statusesFn = opts.statusesFn || defaultStatuses;
  const checkPower = opts.checkPower || Q.defaultCheckPower;
  const maxTokens = Number(opts.maxTokens) || 0;
  const maxTasks = Number(opts.maxTasks) || 0;
  const queue = Q.loadQueue(opts);
  // The three-way merge baseline: the queue exactly as this run loaded it.
  // Every save during the run merges against the disk state and then
  // re-baselines to what was actually written.
  let baseline = Q.snapshotQueue(queue);
  const saveRunQueue = (claim = null) => {
    try {
      Q.updateQueue(disk => {
        // A prompt can be removed or changed while waiting for an account.
        // Check the exact version again under the write lock before claiming.
        if (claim) {
          const current = disk.items.find(i => i.id === claim.id);
          if (current && baseline.get(claim.id) !== JSON.stringify(current)) {
            throw new Error(t('夜間作業のキューの内容が変わりました。確認してからもう一度実行してください。'));
          }
        }
        Q.mergeQueueForRun(queue, baseline, disk);
        disk.items = queue.items;
      }, opts);
    } catch (e) { throw new QueueSaveError(e.message, {cause: e}); }
    baseline = Q.snapshotQueue(queue);
    return !claim || queue.items.includes(claim);
  };
  // The dead run may already have made edits or issued commands. Never
  // replay a running item (even a legacy one without a worktree path).
  // Keep its identity intact and let independent queued work continue.
  const interrupted = queue.items.filter(i => i.status === 'running');
  for (const item of interrupted) {
    item.status = 'blocked';
    item.note = [item.note, t('前回の実行が中断されました。重複を避けるため再実行していません。成果を確認し、必要なら積み直してください。')].filter(Boolean).join(' ');
  }
  if (interrupted.length) saveRunQueue();
  const recovered = interrupted.filter(i => queue.items.includes(i)).length;
  const runId = 'run-' + new Date(now()).toISOString().replace(/[:.]/g, '-');
  const report = {version: 1, runId, startedAt: now(), endedAt: null, approval, mode, power: null, estimate: null, caps: {maxTokens, maxTasks}, totalTokens: 0, items: [], stoppedReason: null, recovered};
  const emit = r => { report.items.push(r); if (opts.onEvent) { try { opts.onEvent(r); } catch {} } };

  for (const item of interrupted) {
    if (!queue.items.includes(item)) continue;
    emit({id: item.id, prompt: oneLine(item.prompt, 120), status: 'blocked', interrupted: true,
      runId: item.runId || null, branch: item.branch || null, worktree: item.worktree || null, session: item.session || null,
      tokens: 0, badge: 'no-log', questions: [], note: item.note, error: null});
  }
  if (opts.at && opts.at > now()) { const waitStart = now(); await sleepUntil(opts.at, now, sleep); report.waitedMs = Math.max(0, now() - waitStart); }
  try { report.power = checkPower(); } catch { report.power = null; }
  const pending = queue.items.filter(i => i.status === 'queued' || i.status === 'deferred');
  // Even a slash-rooted Windows path can depend on the current drive.
  const pinnedFolder = i => typeof i.cwd === 'string' && path.isAbsolute(i.cwd)
    && (process.platform !== 'win32' || path.parse(i.cwd).root.length > 1);
  const lookup = () => readStatuses(statusesFn, opts.statusesTimeoutMs);
  let statuses = pending.some(pinnedFolder) ? await lookup() : [];
  report.estimate = Q.estimate(queue, {statuses});
  // mergeQueueForRun intentionally mutates surviving objects in place.
  // Keep a separate snapshot of the original tasks selected for this run.
  const selected = Q.snapshotQueue({items: pending});
  // The task cap counts items whose processing was ATTEMPTED, not items
  // that reached the runner (wave 11): a task that fails before the runner
  // starts — not a git repo, a worktree that cannot be made, a runner that
  // throws — still consumed one of the night's tries, so the next task
  // must not silently take its place under the same cap.
  const skipped = (item, note = t('開始前にキューから外されていたため実行しませんでした')) =>
    emit({id: item.id, prompt: oneLine(item.prompt, 120), status: 'skipped', branch: item.branch || null,
      worktree: null, session: null, tokens: 0, badge: 'no-log', questions: [], note, error: null});
  let attempted = 0;
  // A task pinned to its own account that cannot be used is reported and
  // left queued; the independent tasks after it still run. Only a run-wide
  // pin (opts.account) stops the night, since every task shares it.
  let accountBlocked = null;
  const accountSkip = (item, reason, name, waitUntil) => {
    attempted--;
    accountBlocked = reason;
    if (waitUntil && !(report.earliestReset <= waitUntil)) report.earliestReset = waitUntil;
    const note = reason === 'accounts-exhausted'
      ? t('アカウント「{account}」が上限に達しているため、この頼みは実行しませんでした。キューに残っています。', {account: name})
      : t('アカウント「{account}」を使えないため、この頼みは実行しませんでした。キューに残っています。', {account: name});
    emit({id: item.id, prompt: oneLine(item.prompt, 120), status: 'deferred', branch: item.branch || null, worktree: null,
      session: null, tokens: 0, badge: 'no-log', questions: [], note, error: null});
  };
  for (const item of pending) {
    // Right before an item starts, the queue is re-read from disk (wave
    // 15): an item removed while the night was running must not run after
    // all. It leaves the run's copy as well, is reported as skipped (so
    // it is not listed as merely unrun either), and consumes no cap.
    const current = Q.loadQueue(opts).items.find(i => i.id === item.id);
    if (!current) {
      const ix = queue.items.indexOf(item); if (ix >= 0) queue.items.splice(ix, 1);
      skipped(item);
      continue;
    }
    if (selected.get(item.id) !== JSON.stringify(current) || selected.get(item.id) !== JSON.stringify(item)) {
      skipped(item, t('夜間作業のキューの内容が変わりました。確認してからもう一度実行してください。'));
      continue;
    }
    // An item loadQueue parked as deferred because its stored status was
    // missing or unknown (wave 18, see queue.js) is reported, not run: its
    // real state is unknowable here (it may already have run under the
    // version that wrote it), so running it blind could do the work twice.
    // It gets a deferred record carrying loadQueue's reason, stays deferred
    // in the queue for the morning, and consumes no cap — like the skipped
    // case above, nothing was attempted. Being in `pending` (deferred is
    // pending) it is also counted by the estimate, and this record keeps it
    // out of `unrun` only because it IS in the report, with its reason.
    if ('invalidStatus' in item) {
      emit({id: item.id, prompt: oneLine(item.prompt, 120), status: 'deferred', branch: item.branch || null, worktree: null, session: null, tokens: 0, badge: 'no-log', questions: [], note: typeof item.note === 'string' && item.note ? item.note : null, error: null});
      continue;
    }
    // Legacy relative paths have lost their original base. Never guess
    // the repository from the directory of the process starting the run.
    if (!pinnedFolder(item)) {
      item.status = 'blocked';
      item.note = [item.note, t('作業フォルダーを特定できないため保留しました。この頼みをキューから外し、正しいフォルダーで積み直してください。')].filter(Boolean).join(' ');
      if (!saveRunQueue(item)) { skipped(item); continue; }
      emit({id: item.id, prompt: oneLine(item.prompt, 120), status: item.status, branch: item.branch || null,
        worktree: item.worktree || null, session: item.session || null, tokens: 0, badge: 'no-log', questions: [], note: item.note, error: null});
      continue;
    }
    if (maxTasks && attempted >= maxTasks) { report.stoppedReason = 'task-cap'; break; }
    if (maxTokens && report.totalTokens >= maxTokens) { report.stoppedReason = 'token-cap'; break; }
    // Refresh before the next actual attempt, never after the last one
    // or after reaching a cap. Do not spend a previously seen allowance
    // if a refresh failed or a populated registry disappeared.
    if (attempted) {
      const fresh = await lookup();
      statuses = statuses?.length && !fresh?.length ? null : fresh;
    }
    if (!statuses) { report.stoppedReason = 'accounts-unavailable'; break; }
    attempted++;
    // A named account narrows the candidates, not the allowance checks.
    // Resolve once with the normal CLI rules and keep that ID through any
    // reset wait; a subsequent label change must not send work elsewhere.
    const namedAccount = item.account || opts.account || null;
    let pinnedId = null, account = null;
    if (namedAccount) {
      const inventory = statuses.map(s => ({id: s.id, label: typeof s.label === 'string' ? s.label : s.id}));
      pinnedId = require('../accounts').resolveDetailed(namedAccount, inventory).account?.id;
      if (!pinnedId) {
        if (item.account && !opts.account) { accountSkip(item, 'accounts-unavailable', namedAccount); continue; }
        report.stoppedReason = 'accounts-unavailable'; break;
      }
    }
    if (statuses.length) {
      const candidates = () => pinnedId ? statuses.filter(s => s.id === pinnedId) : statuses;
      let pick = Q.pickAccount(candidates());
      // A reset already in the past may be a stale plan. Refresh once
      // before concluding that every candidate is exhausted.
      if (!pick.account && !(pick.waitUntil > now())) {
        statuses = await lookup();
        if (!statuses?.length) { report.stoppedReason = 'accounts-unavailable'; break; }
        pick = Q.pickAccount(candidates());
      }
      if (!pick.account && opts.waitForReset && pick.waitUntil > now()) {
        const waitStart = now();
        const waitTarget = Math.min(pick.waitUntil, waitStart + (opts.maxWaitMs || (pick.waitUntil - waitStart)));
        await sleepUntil(waitTarget, now, sleep);
        statuses = await lookup();
        if (!statuses?.length) { report.stoppedReason = 'accounts-unavailable'; break; }
        pick = Q.pickAccount(candidates());
      }
      if (!pick.account) {
        const available = candidates().some(s => s.available && s.hasLogin !== false);
        if (pinnedId && item.account && !opts.account) { accountSkip(item, available ? 'accounts-exhausted' : 'accounts-unavailable', namedAccount, pick.waitUntil); continue; }
        report.stoppedReason = available ? 'accounts-exhausted' : 'accounts-unavailable';
        if (pick.waitUntil) report.earliestReset = pick.waitUntil;
        break;
      }
      account = pick.account.id;
    }
    const baseDir = path.join(Q.worktreesDir(opts), runId);
    const planned = W.planWorktree({baseDir, taskId: item.id});
    Object.assign(item, {status: 'running', startedAt: now(), account, runId, branch: planned.branch, worktree: planned.dir, session: null});
    if (!saveRunQueue(item)) { attempted--; skipped(item); continue; }
    // The report's questions are only this run's increase (wave 11): the
    // item keeps its earlier questions for the morning, but re-reporting
    // them every run made a re-run look like it asked everything again.
    if (!Array.isArray(item.questions)) item.questions = [];
    const questionsBefore = item.questions.length;
    const rec = {id: item.id, prompt: oneLine(item.prompt, 120), status: null, branch: null, worktree: null, session: null, tokens: 0, badge: 'no-log', questions: [], note: null, error: null};
    let wt = null;
    try {
      if (!W.isGitRepo({repoDir: item.cwd, runGit: opts.runGit})) throw new Error(t('git リポジトリではないため夜間作業を始められません: {dir}', {dir: item.cwd}));
      wt = W.createWorktree({repoDir: item.cwd, baseDir, taskId: item.id, branch: planned.branch, runGit: opts.runGit});
      let r = await runner({item, cwd: wt.dir, account, mode});
      // A reset after a tool call may report no usage. Fail over only
      // when exec explicitly failed before start, not on a bare error.
      if (!r.ok && r.beforeStart === true && !r.session && !r.reply && !r.needsConfirmation && !namedAccount
          && !(Number(r.tokens) > 0) && /接続できませんでした|HTTP 5\d\d|ECONNREFUSED|ECONNRESET/i.test(String(r.error || '')) && statuses.length > 1) {
        const other = Q.pickAccount(statuses.filter(st => st.id !== account));
        if (other.account) {
          rec.note = t('アカウント {a} が接続できなかったため、{b} でやり直しました', {a: account, b: other.account.id});
          account = other.account.id; item.account = account;
          if (!saveRunQueue(item)) throw new Error(t('開始前にキューから外されていたため実行しませんでした'));
          r = await runner({item, cwd: wt.dir, account, mode});
        }
      }
      item.session = rec.session = r.session || null; rec.tokens = Number(r.tokens) || 0;
      report.totalTokens += rec.tokens;
      // A surviving child might still be editing. Neither snapshot nor
      // remove its worktree, even if the last JSON event looked successful.
      if (r.timedOut) throw new Error(r.error || 'muser exec timed out');
      if (Array.isArray(r.questions)) for (const q of r.questions) { const qq = typeof q === 'string' ? {text: oneLine(q, 300)} : {text: oneLine(q.text || q.question, 300), ...(q.chosen ? {chosen: oneLine(q.chosen, 120)} : {})}; if (qq.text) { item.questions.push(qq); rec.questions.push(qq); } }
      // Whatever the run produced is snapshotted onto the branch before the
      // folder goes away; a folder holding un-committable (secret-shaped)
      // files is kept and named in the report instead.
      let kept = false;
      let commitError = null, committed = false, sensitiveCount = 0, committedFiles = 0;
      try { const c = W.commitWorktree({dir: wt.dir, message: 'muser overnight: ' + oneLine(item.prompt, 80), runGit: opts.runGit}); committed = !!c.committed; sensitiveCount = Number(c.sensitive) || 0; committedFiles = Number(c.files) || 0; if (sensitiveCount) { kept = true; rec.note = t('秘密らしいファイルが {n} 件あるため、作業フォルダーを残しました（ブランチには入れていません）', {n: sensitiveCount}); } } catch (e) { commitError = e; kept = true; }
      // A task whose results did not land on the branch is NOT done (wave
      // 15, W1-12): a failed commit, or files kept back (secret-shaped),
      // makes it 'uncommitted' below — the worktree is kept and its path
      // goes into the report so the morning can still reach the results.
      // A clean tree is different again: nothing was produced, and the
      // report says so as 変更なし instead of implying a snapshot exists.
      const hasUncommitted = !!commitError || sensitiveCount > 0;
      const noChange = !commitError && !committed && sensitiveCount === 0 && committedFiles === 0;
      if (commitError) rec.note = (rec.note ? rec.note + ' ' : '') + t('成果をコミットできませんでした: {error}', {error: oneLine(commitError.message, 200)});
      if (noChange) rec.note = (rec.note ? rec.note + ' ' : '') + t('変更なし');
      if (!kept) { W.removeWorktree({repoDir: item.cwd, dir: wt.dir, runGit: opts.runGit}); item.worktree = null; }
      else { item.worktree = wt.dir; rec.worktree = wt.dir; }
      const sum = WL.summarizeWorklog(rec.session, {baseDir: opts.worklogDir});
      rec.badge = sum.badge;
      // An errored result is a failure even when it also needs
      // confirmation (wave 11): the old order reported it as merely
      // deferred and dropped the error text the morning needs.
      if (!r.ok) { item.status = 'failed'; rec.status = 'failed'; rec.error = oneLine(r.error || 'run failed', 300); }
      else if (r.needsConfirmation) { item.status = 'deferred'; rec.status = 'deferred'; rec.note = (rec.note ? rec.note + ' ' : '') + t('確認が要るコマンドがあったため朝に回しました: {list}', {list: (r.declinedCommands || []).join(' / ').slice(0, 200)}); item.questions.push({text: t('確認が要るコマンドを承認しますか: {list}', {list: (r.declinedCommands || []).join(' / ').slice(0, 200)})}); }
      else if (r.focusStatus && r.focusStatus !== 'complete') { item.status = 'blocked'; rec.status = 'blocked'; rec.note = (rec.note ? rec.note + ' ' : '') + t('Focus 判定は {status} でした', {status: r.focusStatus}); }
      else if (hasUncommitted) { item.status = 'uncommitted'; rec.status = 'uncommitted'; rec.note = (rec.note ? rec.note + ' ' : '') + t('成果が未コミットのため、作業フォルダーを残しました: {dir}', {dir: wt.dir}); }
      else { item.status = 'done'; rec.status = 'done'; }
      if (r.reply) rec.reply = r.reply;
    } catch (e) {
      // A lost retry checkpoint is not a runner error. Writing an ordinary
      // failure now would overwrite the disk state we just refused to claim.
      if (e instanceof QueueSaveError) throw e;
      item.status = 'failed'; rec.status = 'failed'; rec.error = oneLine(e.message, 300);
      // Git can leave a partial tree behind even when worktree add fails.
      if (item.worktree && (wt || fs.existsSync(item.worktree))) {
        rec.worktree = item.worktree;
        rec.note = t('作業フォルダーを残しました: {dir}', {dir: item.worktree});
      } else if (!wt) { item.worktree = null; }
    }
    item.endedAt = now(); item.tokens = rec.tokens; item.badge = rec.badge; if (rec.error) item.error = rec.error;
    rec.branch = item.branch || null; rec.questions = item.questions.slice(questionsBefore);
    saveRunQueue(item);
    emit(rec);
  }
  // An early stop names what it did not run (wave 11): the pending items
  // that never got a report record, with their prompts, so the morning
  // report shows the names and the count, not just a reason code.
  // Nothing else was even attempted: the account is why the night did nothing.
  if (!report.stoppedReason && accountBlocked && attempted === 0) report.stoppedReason = accountBlocked;
  const reportedIds = new Set(report.items.map(r => r.id));
  report.unrun = pending.filter(i => !reportedIds.has(i.id)).map(i => ({id: i.id, prompt: oneLine(i.prompt, 120)}));
  report.unrunCount = report.unrun.length;
  report.remaining = report.unrun;
  report.endedAt = now();
  // A run that processed nothing must not overwrite last night's
  // latest.json with an empty report (wave 11): its own run file is
  // still written, but latest keeps pointing at the last real night.
  if (report.items.length) saveReport(report, opts);
  else saveReport(report, {...opts, updateLatest: false});
  return report;
}

// A direct write can leave a torn file behind if the process dies or the
// disk hiccups mid-write, so both report files go through tmp + rename
// (the saveQueue idiom): readers only ever see the old file or the new one.
// No direct-write fallback (wave 17, as in saveQueue): a kill during one
// tears the report file — and a torn newest run file is then silently
// skipped by loadLatestReport's readers. renameRetry rides out a reader
// holding the file on Windows; if the rename still fails, throw and leave
// the previous file untouched. The tmp name is unique per write, so two
// writers at once never share (and tear) one tmp file.
function writeAtomic(file, body) {
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    renameRetry(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
function saveReport(report, opts = {}) {
  const dir = Q.reportsDir(opts);
  fs.mkdirSync(dir, {recursive: true});
  const body = JSON.stringify(report, null, 1) + '\n';
  writeAtomic(path.join(dir, report.runId + '.json'), body);
  if (opts.updateLatest !== false) writeAtomic(path.join(dir, 'latest.json'), body);
  return path.join(dir, report.runId + '.json');
}
// A report's own start time, in ms (null when it carries none that
// parses): reports store startedAt as a ms number; an ISO string is
// accepted for hand-written files.
function startedAtMs(report) {
  const v = report && typeof report === 'object' ? report.startedAt : null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v) { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  return null;
}
// Parsing alone accepts null or arbitrary objects. Only select reports
// that can actually be rendered, whether from latest or a run file.
function readReport(file) {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!record(report) || typeof report.runId !== 'string' || !report.runId || !Array.isArray(report.items)) return null;
  for (const item of report.items) {
    if (!record(item)) return null;
    if (item.questions != null && (!Array.isArray(item.questions) || !item.questions.every(record))) return null;
  }
  const unrun = report.unrun ?? report.remaining ?? report.unexecuted ?? [];
  if (!Array.isArray(unrun) || !unrun.every(u => typeof u === 'string' || record(u))) return null;
  return report;
}
function loadLatestReport(opts = {}) {
  const dir = Q.reportsDir(opts);
  // The run file and latest.json are atomic separately, not together.
  // A crash between the two renames leaves a valid but stale latest.
  // Keep it on a tie; never rewrite it from a reader racing a new run.
  let latest;
  try { latest = readReport(path.join(dir, 'latest.json')); } catch {}
  let entries;
  try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return latest ?? null; }
  // The newest run is chosen by the report's own startedAt, not by its
  // file name (wave 17): runIds embed the wall clock at run start, so a
  // run made while the clock was set forward keeps a future name
  // (run-2099-…) that out-sorted every later real report forever, even
  // though the run itself is old. A startedAt in the future counts as
  // now — never newer than now — for the same reason. File mtimes must
  // not decide either (wave 11): a copy/restore rewrites them, and the
  // copied older run would otherwise pass itself off as the newest.
  const now = Date.now();
  // Hold only the best report, not the entire history. Empty starts
  // never displace work; undated reports rank last within either group.
  let best = latest ?? null, bestName = null;
  let bestAt = Math.min(startedAtMs(best) ?? -Infinity, now);
  for (const entry of entries) {
    const name = entry.name;
    if (!entry.isFile() || !/^run-.+\.json$/.test(name)) continue;
    let report;
    try {
      report = readReport(path.join(dir, name));
      if (!report) continue;
    } catch { continue; } // a file that does not parse is skipped, as before
    const started = startedAtMs(report) ?? -Infinity;
    // A clock set forward is not evidence that a working cache is
    // stale. Keep the existing clamp for recovery without such a cache.
    if (latest?.items.length && started > now) continue;
    const t = Math.min(started, now);
    if (best) {
      if (!!report.items.length !== !!best.items.length) {
        if (!report.items.length) continue;
      } else if (t < bestAt || (t === bestAt && (bestName === null || name <= bestName))) continue;
    }
    best = report; bestAt = t; bestName = name;
  }
  return best;
}

const STATUS_JA = {done: '終わった', blocked: '詰まった', deferred: '判断待ち', failed: '失敗', running: '実行中', queued: '待ち', uncommitted: '未コミット', skipped: '取りやめ'};
const statusLabel = s => t(STATUS_JA[s] || s);
// Early-stop reasons reach the morning in Japanese, not as the raw code
// the run records in stoppedReason (wave 11).
const STOPPED_JA = {'task-cap': '処理件数の上限に達しました', 'token-cap': 'トークンの上限に達しました', 'accounts-exhausted': '使えるアカウントがありません（アカウントの利用枠が尽きました）', 'accounts-unavailable': 'アカウント候補を確認できません。'};
const stoppedLabel = s => t(STOPPED_JA[s] || s);
function formatReport(report) {
  if (!report) return [t('夜間作業の報告はまだありません。')];
  // The heading date takes the UI language's locale (the usage.js formatPlan
  // idiom): a bare toLocaleString() followed the OS, so it could disagree
  // with the language the rest of the report is written in (wave 7). The
  // token counts go through formatTokens like every other surface: they
  // were raw numbers here (1234567 for 1.2M).
  const lines = [t('夜間作業の報告（{at}）', {at: new Date(report.endedAt || report.startedAt).toLocaleString(lang() === 'en' ? 'en-US' : 'ja-JP')}),
    ...(report.recovered ? [(report.items || []).some(i => i.interrupted)
      ? t('前回中断された頼み {n} 件は再実行せず保留しました', {n: report.recovered})
      : t('前回の実行で途中だった頼み {n} 件を待ちに戻しました', {n: report.recovered})] : []),
    t('合計トークン: {n}', {n: formatTokens(report.totalTokens || 0)}) + (report.stoppedReason ? ' · ' + t('止まった理由: {reason}', {reason: stoppedLabel(report.stoppedReason)}) : ''),
    ...(report.power?.note ? [t('電源: {note}', {note: report.power.note})] : [])];
  const unrun = report.unrun || report.remaining || report.unexecuted || [];
  if (Array.isArray(unrun) && unrun.length) {
    lines.push(t('未実行の頼みが {n} 件あります', {n: unrun.length}));
    for (const u of unrun) lines.push('  ' + t('未実行: {prompt}', {prompt: typeof u === 'string' ? u : (u.prompt || u.id || '')}));
  }
  for (const r of report.items || []) {
    lines.push('- [' + statusLabel(r.status) + '] ' + r.prompt);
    lines.push('  ' + t('ブランチ: {branch}', {branch: r.branch || '-'}) + ' · ' + t('トークン: {n}', {n: formatTokens(r.tokens || 0)}) + ' · ' + t('裏取り: {badge}', {badge: r.badge || 'no-log'}));
    if (r.worktree) lines.push('  ' + t('作業フォルダー: {dir}', {dir: r.worktree}));
    if (r.note) lines.push('  ' + r.note);
    if (r.error) lines.push('  ' + t('エラー: {error}', {error: r.error}));
    for (const q of r.questions || []) lines.push('  ' + t('判断待ち: {q}', {q: q.text + (q.chosen ? '（' + q.chosen + '）' : '')}));
  }
  if (!(report.items || []).length) lines.push(t('この実行で処理した頼みはありません。'));
  return lines;
}
function formatQueue(queue) {
  if (!queue.items.length) return [t('夜間作業のキューは空です。')];
  // An item's note rides along when it has one: loadQueue parks an item
  // whose stored status was missing/unknown as deferred with the reason on
  // note (wave 18), and a bare [判断待ち] in the list would not say why.
  return queue.items.map(i => i.id.slice(0, 10) + '  [' + statusLabel(i.status) + '] ' + oneLine(i.prompt, 100) + (i.branch ? '  (' + i.branch + ')' : '') + (typeof i.note === 'string' && i.note ? '  (' + oneLine(i.note, 100) + ')' : ''));
}
function formatEstimate(est, caps = {}) {
  const lines = [t('夜間作業の見込み: 頼み {tasks} 件・エージェント {agents} 体', {tasks: est.tasks, agents: est.agents})];
  if (est.accounts?.length) lines.push(t('使うアカウント: {list}', {list: est.accounts.join(' / ')}));
  if (caps.maxTokens) lines.push(t('トークン上限: {n}', {n: caps.maxTokens}));
  if (caps.maxTasks) lines.push(t('件数上限: {n}', {n: caps.maxTasks}));
  if (!caps.maxTokens && !caps.maxTasks) lines.push(t('上限: なし（start のときに max-tokens= / max-tasks= で付けられます）'));
  return lines;
}

module.exports = {runOvernight, makeExecRunner, defaultStatuses, readStatuses, saveReport, loadLatestReport, formatReport, formatQueue, formatEstimate, APPROVAL_TO_MODE, approvalMode, oneLine, statusLabel, sleepUntil, stoppedLabel};
