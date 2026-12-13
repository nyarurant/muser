'use strict';
// Idle compaction for Claude engine conversations (src/engines/claude.js, the --print turns).
//
// Claude's prompt cache lives one hour after the last request. A conversation left alone longer is
// read uncached on its next message, at full price. 59 minutes after a turn ends, with no new turn
// since, the conversation is compacted (`/compact` on `claude --print --resume <id>`): that reads it
// once at the cached price and leaves only the short summary to read later. Measured 2026-12-09 on
// 2.1.337: the compaction read the ~50k-token conversation from the cache (cache_read), and wrote
// only its own ~16k prompt.
//
// Claude Code sessions in a terminal (the live ones, src/engines/claude-live.js) are covered by the
// codex-remote plugin's hooks module instead (gpt-accounts-dashboard/claude-plugin/codex-remote/
// hooks/idle-compact.ts), which watches the CLI's own idle state.
const IDLE_MS = 59 * 60 * 1000;
// Below this an uncached re-read is cheap and the summary would only lose detail.
const MIN_TOKENS = 40_000;
const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;

function create({spawn, idleMs = IDLE_MS, minTokens = MIN_TOKENS, timeoutMs = COMPACT_TIMEOUT_MS, log = () => {}} = {}) {
  const timers = new Map(); // claude session id -> timeout
  const running = new Map(); // claude session id -> promise of a compaction in progress

  function cancel(id) {
    const t = timers.get(id);
    if (t) { clearTimeout(t); timers.delete(id); }
  }

  // Run one compaction now; resolves {ok, code}. Never rejects.
  function compact(job) {
    const args = ['--print', '--output-format', 'json', '--setting-sources', 'user,project,local', '--permission-mode', job.mode || 'default'];
    if (job.model) args.push('--model', job.model);
    args.push('--resume', job.id);
    if (job.mode === 'bypassPermissions') args.push('--dangerously-skip-permissions');
    const p = new Promise(resolve => {
      let child, out = '', done = false;
      const finish = r => { if (done) return; done = true; clearTimeout(kill); resolve(r); };
      const kill = setTimeout(() => { try { child?.kill(); } catch {} finish({ok: false, code: 'timeout'}); }, timeoutMs);
      kill.unref?.();
      try {
        child = spawn(args, {cwd: job.cwd, env: job.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true});
      } catch (e) { return finish({ok: false, code: String(e.message || e)}); }
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', c => { out = (out + c).slice(-20000); });
      child.once('error', e => finish({ok: false, code: String(e.message || e)}));
      child.once('close', code => {
        let isError = code !== 0;
        try { isError = isError || JSON.parse(out).is_error === true; } catch {}
        finish({ok: !isError, code});
      });
      try { child.stdin.end('/compact'); } catch {}
    }).then(r => { log(r.ok ? 'compacted' : 'failed', job.id, r); return r; });
    running.set(job.id, p);
    p.finally(() => { if (running.get(job.id) === p) running.delete(job.id); });
    return p;
  }

  // A turn ended: compact this conversation after idleMs unless another turn starts first.
  // job: {id, cwd, env, model, mode, tokens} with tokens = the context the last request was sent.
  function arm(job) {
    cancel(job.id);
    if (!job?.id || !(job.tokens >= minTokens)) return false;
    const t = setTimeout(() => { timers.delete(job.id); compact(job); }, idleMs);
    t.unref?.();
    timers.set(job.id, t);
    return true;
  }

  // A turn is about to start on this conversation: no compaction may run under it.
  async function settle(id) {
    cancel(id);
    const p = running.get(id);
    if (p) await p;
  }

  function armed(id) { return timers.has(id); }
  return {arm, settle, cancel, compact, armed};
}

let shared = null;
function instance(spawn) { return shared ||= create({spawn}); }

module.exports = {create, instance, IDLE_MS, MIN_TOKENS};
