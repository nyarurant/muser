// Tests read the Japanese UI strings; pin the language so a non-Japanese OS (CI) gives the same.
process.env.MUSER_LANG = 'ja';
// Same for colour: several tests assert the renderers emit SGR colour codes,
// and the product honours NO_COLOR by design (src/tui/term.js). A shell that
// exports NO_COLOR=1 must not turn those assertions red — third audit M20
// (fixes-1101f and tui-polish failed under NO_COLOR=1).
delete process.env.NO_COLOR;
// The reverse leak: a shell inside muser serve/GUI exports MUSER_SGR=1 (and npm in a
// TTY sets FORCE_COLOR=1), which turns colour ON for renderers whose tests assert the
// plain text — 24 md/render failures that say nothing about the code. Tests that want
// colour set these themselves at the top of their file, after this setup runs.
delete process.env.MUSER_SGR;
delete process.env.FORCE_COLOR;
delete process.env.CLICOLOR_FORCE;
// Input history goes to a scratch file: tests that press Enter must never write ~/.muser/history.json
// (one test's prompt landed in the user's real history on 2026-11-01).
import os from 'node:os';
import path from 'node:path';
process.env.MUSER_HISTORY_FILE = path.join(os.tmpdir(), 'muser-test-history-' + process.pid + '.json');
// Same for the per-folder approval mode and "don't ask again" keys (/mode, the approval box).
process.env.MUSER_PERMISSIONS_FILE = path.join(os.tmpdir(), 'muser-test-permissions-' + process.pid + '.json');
// And muser's data folder (sessions.json, transcripts, crash reports, window registry): a test that
// ran a real turn wrote its session into the user's sessions.json.
import fs from 'node:fs';
process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-test-data-'));
// And the home folder: ~/.muser/AGENTS.md (the user's instructions for every project) and
// ~/.muser/config.json of the real user were read into tests.
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-test-home-'));
// Engines (/model: Claude Code, agy, ...) are found by looking at the PC: tests see none unless
// they opt in (tests/engine-*.test.js clear this and point at fake CLIs).
process.env.MUSER_ENGINES = 'off';
// A run started from a Claude Code session on another profile inherits CLAUDE_CONFIG_DIR (and a
// token run may carry its key): the Claude engine then counts as installed in tests that clear
// MUSER_ENGINES to look at "a PC without engines". The empty home above stands for that PC.
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
delete process.env.ANTHROPIC_API_KEY;
