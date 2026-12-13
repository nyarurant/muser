'use strict';
// 2026-12-04: `muser login --account 3` with a lapsed website login announced
// "ログインと端末の登録をやり直します" (the pre-login probe's 401 read as a broken device),
// then pcLogin found the pair alive ("この PC は登録済みです。") and the screen still ended
// with "登録しました". A pair that is only to be checked is not announced as redone, and an
// alive pair is not reported as registered.
const test = require('node:test');
const assert = require('node:assert');
const {spawnSync} = require('node:child_process');
const path = require('node:path');

function run(checkOnly, alreadyRegistered) {
  const script = "process.env.MUSER_LANG='ja';const {onboard}=require(process.argv[1]);" +
    "onboard({needLogin:true,needDevice:()=>true,again:true,deviceCheckOnly:()=>" + checkOnly + "," +
    "login:async()=>{},register:async()=>(" + (alreadyRegistered ? "{alreadyRegistered:true}" : "{}") + ")})" +
    ".then(()=>process.exit(0),e=>{console.error(e);process.exit(1);});";
  const r = spawnSync(process.execPath, ['-e', script, path.join(__dirname, '..', 'src', 'tui', 'onboard.js')], {encoding: 'utf8', timeout: 30000, env: {...process.env, MUSER_LANG: 'ja'}});
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('a pair only to be checked after the login is not announced as a re-registration', () => {
  const out = run(true, true);
  assert.match(out, /ログインをやり直します/);
  assert.doesNotMatch(out, /端末の登録をやり直します/);
  assert.doesNotMatch(out, /登録しました/);
});

test('a real re-registration still says so', () => {
  const out = run(false, false);
  assert.match(out, /ログインと端末の登録をやり直します/);
  assert.match(out, /登録しました/);
});
