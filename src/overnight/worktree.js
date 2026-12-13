'use strict';
// Overnight worktrees: one throwaway git worktree + branch per queued task, so a
// night run never touches the user's own working tree (design new-features.md §8,
// common rule "作業ツリーを勝手に変えない"). The machinery itself — create,
// repository detection — is the shared src/worktree-pool.js (race
// uses it too); what stays here is overnight's own shape on top of it: the
// folder/branch naming, and committing a finished run onto its branch.
//
// git is driven through an injectable runGit(argv, cwd) -> {ok, stdout, stderr}
// so tests never need a real repository history beyond a temp repo, and the
// default runner is a plain spawnSync (no shell, so paths are never re-parsed).
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../worktree-pool.js');

const defaultRunGit = pool.defaultRunGit;

// Where a run's worktrees live: %LOCALAPPDATA%\muser\overnight\worktrees\<runId>\<taskId>
// (never inside the user's repository, so listing/cleanup cannot collide with
// their own worktrees there beyond the registration git itself keeps).
function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task'; }

function branchNameFor(taskId, at = new Date()) {
  const p = n => String(n).padStart(2, '0');
  // Seconds included: branches are kept forever, so re-running the same
  // item within the same minute used to collide with its own earlier
  // branch and fail the task (features-debug #36).
  const stamp = at.getFullYear() + p(at.getMonth() + 1) + p(at.getDate()) + '-' + p(at.getHours()) + p(at.getMinutes()) + p(at.getSeconds());
  // A random suffix on every name (wave 11): seconds made two runs of the
  // same item within the same second collide, and a deferred item re-run
  // in that second failed on its own earlier branch.
  const suffix = Math.floor(Math.random() * 2176782336).toString(36).padStart(6, '0');
  return 'overnight/' + stamp + '-' + slug(taskId) + '-' + suffix;
}

// Plan the identity before changing git state so a crash during creation
// leaves the branch and directory discoverable in the queue.
function planWorktree({baseDir, taskId, branch}) {
  return {dir: path.join(baseDir, slug(taskId)), branch: branch || branchNameFor(taskId)};
}

// Creates <baseDir>/<taskId> as a worktree of repoDir on a fresh branch from HEAD.
// Returns {dir, branch}. Throws with git's message when repoDir is not a git
// repository or the worktree cannot be made — the caller marks the task blocked
// instead of falling back to the user's tree.
function createWorktree({repoDir, baseDir, taskId, branch, runGit = defaultRunGit}) {
  const {dir, branch: br} = planWorktree({baseDir, taskId, branch});
  fs.mkdirSync(baseDir, {recursive: true});
  pool.createWorktree({repoDir, dir, branch: br, runGit});
  return {dir, branch: br};
}

// Overnight snapshots are not disposable race scratch space. If git sees
// late edits or refuses removal, keep the tree and its registration. Never
// force-delete it or prune unrelated worktrees as a fallback.
function removeWorktree({repoDir, dir, runGit = defaultRunGit}) {
  const r = runGit(['worktree', 'remove', dir], repoDir);
  if (!r.ok) throw new Error('git worktree remove failed: ' + String(r.stderr || '').trim().slice(0, 300));
  return true;
}

function isGitRepo({repoDir, runGit = defaultRunGit}) {
  return pool.isGitRepo({repoDir, runGit});
}

// Snapshots whatever the run left in the worktree onto its branch, so removing
// the folder afterwards loses nothing. Returns {committed, files} — committed
// false (and no error) when the tree is clean. The commit is made with a muser
// identity passed by -c flags, never by changing the user's git config.
function commitWorktree({dir, message, runGit = defaultRunGit}) {
  // -z and --no-renames give literal paths, including Unicode, tabs and
  // embedded newlines, without C quoting or a second rename/source field.
  // Never guess at truncated output or invalid UTF-8 when filtering paths.
  const ignored = [];
  function paths(args, prefix) {
    const r = runGit(args, dir);
    if (!r.ok) throw new Error('git ' + args[0] + ' failed: ' + String(r.stderr || '').trim().slice(0, 300));
    if (r.stdout === '') return [];
    if (!r.stdout?.endsWith('\0') || r.stdout.includes('\ufffd')) throw new Error('git returned unreadable paths');
    const names = [];
    for (const entry of r.stdout.slice(0, -1).split('\0')) {
      if (entry.length <= prefix || (prefix && entry[2] !== ' ')) throw new Error('git returned an invalid path');
      if (prefix && entry.startsWith('!! ')) ignored.push(entry.slice(prefix));
      else names.push(entry.slice(prefix));
    }
    return names;
  }
  // Git normally hides an ignored .env and permits deleting the tree
  // containing it. Include explicit ignored matches while letting git
  // collapse ordinary ignored build directories instead of scanning them.
  const changed = paths(['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '-z', '--no-renames'], 3);
  if (!changed.length && !ignored.length) return {committed: false, files: 0, sensitive: 0};
  const {isSensitivePath} = require('../tools');
  const sensitivePath = p => isSensitivePath(p) || isSensitivePath(path.join(dir, p));
  const sensitive = changed.filter(sensitivePath);
  const sensitiveCount = sensitive.length + ignored.filter(sensitivePath).length;
  if (!changed.length) return {committed: false, files: 0, sensitive: sensitiveCount};
  // A runner can stage a file itself. Remove those paths from the index
  // first, then exclude them from add entirely (no new blobs for them).
  // Use literal pathspecs: e.g. brackets in a directory are not a glob.
  if (sensitive.length) {
    const reset = runGit(['reset', '--quiet', '--', ...sensitive.map(p => ':(literal)' + p)], dir);
    if (!reset.ok) throw new Error('git reset failed to exclude sensitive paths');
  }
  const add = runGit(['add', '-A', '--', '.', ...sensitive.map(p => ':(exclude,literal)' + p)], dir);
  if (!add.ok) throw new Error('git add failed: ' + String(add.stderr || '').trim().slice(0, 300));
  // Check what would actually be committed, not just the earlier status.
  // Any error above or here leaves the worktree intact for manual review.
  const staged = paths(['diff', '--cached', '--name-only', '-z', '--no-renames'], 0);
  if (staged.some(sensitivePath)) throw new Error('sensitive paths remain staged');
  if (!staged.length) {
    if (changed.length > sensitive.length) throw new Error('git add left unsaved changes');
    return {committed: false, files: 0, sensitive: sensitiveCount};
  }
  const ci = runGit(['-c', 'user.name=muser overnight', '-c', 'user.email=overnight@localhost', 'commit', '-m', String(message || 'muser overnight').slice(0, 200)], dir);
  if (!ci.ok) throw new Error('git commit failed: ' + String(ci.stderr || ci.stdout || '').trim().slice(0, 300));
  return {committed: true, files: staged.length, sensitive: sensitiveCount};
}

module.exports = {planWorktree, createWorktree, removeWorktree, commitWorktree, isGitRepo, branchNameFor, slug, defaultRunGit};
