'use strict';
// What `muser proxy` / `museproxy` prints: the short help, the status view, progress stages and
// errors in words with what to do next. Strings are Japanese and go through t() like the rest of muser.
const {t}=require('../i18n');

// Local wall-clock time (the helper keeps ISO UTC; "started@11:20" read as 20:20 JST was confusing).
function clock(iso){if(!iso)return '';const d=new Date(iso);return Number.isNaN(d.getTime())?'':d.toLocaleTimeString('ja-JP',{hour12:false});}
function shortClock(iso){return clock(iso).slice(0,5);}

function help(name){
 return [
  t('Muse ブラウザ proxy — 自分の Muse アカウントのクラウドブラウザを通して HTTP を送ります（出口は Muse 側の回線）。'),
  '',
  t('よく使うもの:'),
  t('  {name} run -- <コマンド>    Script を proxy 経由で実行（Python requests・curl・Node fetch は書き換え不要）',{name}),
  t('  {name} get <URL>            1件取得して表示',{name}),
  t('  {name} read <URL>           CORS 非対応サイトの表示本文を読む（通常タブ・Cookie 適用あり）',{name}),
  t('  {name} status               状態（アカウント・出口 IP・ブラウザの期限）',{name}),
  t('  {name} use <アカウント>      使うアカウントを切り替え（一覧: {name} accounts）',{name}),
  t('  {name} install [言語]        今のフォルダーのプロジェクトへ SDK を足す（python node rust go csharp c cpp）',{name}),
  '',
  t('ほかのコマンド（start / stop / recover / check / env / sdk / curl / tunnel など）: {name} help all',{name}),
  t('通常の GET で CORS により読めない場合は read を使えます。証明書は OS に登録しません。'),
 ].join('\n')+'\n';
}

function installHelp(name,known){
 return t('使い方: {name} install [言語 ...]\nこのフォルダーのプロジェクトに SDK を追加します。言語を省略すると、プロジェクトのファイルから判定します。\n対応言語: {languages}\n例:\n  {name} install python',{name,languages:known.join(', ')});
}
function noProject(name,known){
 return t('このフォルダーでプロジェクトを検出できませんでした。プロジェクトのフォルダーに移動するか、言語を指定してください。\n対応言語: {languages}\n例:\n  {name} install python\nSDK なしでスクリプトを実行する例:\n  {name} run -- python script.py',{name,languages:known.join(', ')});
}

function commandSyntax(command){
 const target='[--account ID] [--json]';
 const request='<URL> [--method METHOD] [--data BODY] [--header "Name: Value"] [--timeout MS] [--limit SIZE] '+target;
 const syntax={
  get:request,fetch:request,
  start:'[--port PORT] [--socks-port PORT] [--limit SIZE] '+target,
  status:target,stop:target,recover:target,
  env:'[--account ID]',sdk:'[--json]',
  account:'[current | list | use ID] [--json]',accounts:'[--json]',use:'ID [--json]',
 };
 return Object.hasOwn(syntax,command)?syntax[command]:null;
}

function commandHelp(name,command){
 if(command==='run')return t('使い方: {name} run [--account ID] -- <実行ファイル> [引数...]\nこのヘルプではコマンドを実行しません。実行時にアカウントを指定する場合は、-- の前に --account ID を置きます。\n例:\n  {name} run --account 3 -- python script.py\nコマンド一覧: {name} --help',{name})+'\n';
 const args=command==='check'?'[--account ID]':commandSyntax(command);
 if(!args)return null;
 const usage=t('使い方: {name} {command} {args}\nコマンド一覧: {name} --help',{name,command,args})+'\n';
 if(command!=='check')return usage;
 return usage+t('check は必要に応じてヘルパーを起動し、外部サービスへの接続を確認します。状態を見るだけなら {name} status を使ってください。',{name})+'\n';
}

// Progress stages the helper reports while a start, switch or recovery is under way.
function stageText(code){
 return {
  'muse-connect':t('Muse へ接続しています'),
  'browser-create':t('Muse にブラウザを作ってもらっています（30 秒ほど）'),
  'page-open':t('ブラウザで中継ページを開いています'),
  'egress-check':t('出口 IP を確かめています'),
  'renewing':t('期限前に新しいブラウザへ移っています'),
 }[code]||code;
}
const SLOW_CONNECT_HINT=()=>t('  （Muse の VM が休止していると、起こすのに 1 分ほどかかります）');
const UNKNOWN_WRITE_HINT=()=>t('送信先へ届いた可能性があります。書き込みは再送する前に送信先の状態を確認してください。');

function transportText(type){return {started:t('開始'),connected:t('接続'),disconnected:t('切断'),'health-failed':t('応答なし')}[type]||type;}

function accountLookupText(status,name){
 if(status==='ambiguous')return t('複数のアカウントが一致しました。{name} accounts で一覧を確認し、ID を指定してください。',{name});
 return t('一致するアカウントがありません。{name} accounts で一覧を確認してください。',{name});
}

function accountRowText(row,unknown,s){
 const login=row.loginPresent?t('ログイン保存済み'):t('ログイン未準備');
 const state=unknown?t('状態不明'):waitingForRelayPage(s)?t('中継ページの再接続待ち'):
  row.ready?t('接続済み'):row.running?t('接続準備中'):t('停止中');
 return (row.selected?'* ':'  ')+row.id+' ('+row.label+') / '+login+' / '+state+'\n';
}

function waitingForRelayPage(s){
 // The helper can still queue requests during its grace period. Don't call
 // that a live page connection, or infer a dropout from older snapshots.
 if(!s)return false;
 const caps=s.capabilities;
 return s.ready===true&&s.tunnelConnected===true&&s.relayTransport===null&&s.browserLastSeen&&
  !s.stage&&!s.switchingTo&&!s.waitingForBrowser&&!s.error&&!s.errorCode&&
  caps?.transport==='browser-fetch'&&caps.readFallback===false&&caps.readHosts?.length===0;
}

function statusText(s,name){
 if(!s)return t('停止中（get / run などで必要になったとき自動で起動します）')+'\n';
 const out=[],width=x=>[...x].reduce((n,c)=>n+(c.codePointAt(0)>0xff?2:1),0),row=(label,value)=>{if(value)out.push('  '+label+' '.repeat(Math.max(1,12-width(label)))+value);};
 if(waitingForRelayPage(s))out.push(t('中継ページの再接続待ち（アカウント {account}）',{account:s.account}));
 else out.push(s.ready?t('接続済み（アカウント {account}）',{account:s.account}):t('準備中（アカウント {account}）',{account:s.account}));
 if(s.switchingTo)row(t('切替'),t('アカウント {to} へ切り替え中',{to:s.switchingTo}));
 if(s.capabilities?.readHosts?.length)row(t('表示本文を直接取得するホスト（Cookie 適用あり）'),s.capabilities.readHosts.join(', '));
 if(s.capabilities?.readFallback)row('browser-text',t('GET 失敗時の表示本文読取りが有効です（Cookie 適用あり、元の HTTP 状態は不明）。'));
 if(s.stage)row(t('進行中'),stageText(s.stage.code||s.stage)+(s.stage.since?t('（{time} から）',{time:clock(s.stage.since)}):''));
 if(s.egress)row(t('出口'),s.egress.ip+' / '+(s.egress.org||t('回線名不明'))+(s.egress.checkedAt?t('（{time} 確認）',{time:shortClock(s.egress.checkedAt)}):''));
 row('proxy',s.proxy+(s.socks?'   SOCKS5 '+s.socks:''));
 if(s.browserExpiresAt||s.browserRenewAt)row(t('ブラウザ'),[s.browserExpiresAt&&t('期限 {time}',{time:shortClock(s.browserExpiresAt)}),s.browserRenewAt&&t('次の自動更新 {time}',{time:shortClock(s.browserRenewAt)})].filter(Boolean).join(' / '));
 row(t('中継'),(s.relayTransport||'')+(s.tunnelProvider?'（'+s.tunnelProvider+'）':''));
 if(s.completed!==undefined)row(t('処理'),t('成功 {ok} / 失敗 {ng}',{ok:s.completed,ng:s.failed||0}));
 const events=(s.transport||[]).slice(-4);
 if(events.length)row(t('中継の履歴'),events.map(e=>transportText(e.type)+' '+clock(e.at)).join(' → '));
 if(s.error){
  // A previous error can remain visible during a new attempt. Use only
  // explicit current fields, not the recovery history or a missing stage.
  const waiting=s.ready===false&&s.waitingForBrowser===true&&s.errorCode==='no_browser'&&
   s.stage===null&&s.switchingTo===null;
  row(t('エラー'),waiting?t('Muse のクラウドブラウザが見つかるのを待っています。Muse 側でブラウザが開いているか確認してください。'):errorText({message:s.error,code:s.errorCode},name));
 }
 return out.join('\n')+'\n';
}

// An error in words, with what to do next. Codes come from the helper (server.js fail()) or the CLI.
function errorText(e,name='muser proxy',command){
 if(e.code==='proxy_account_required'||e.code==='proxy_request_value_required'){
  const flag=e.code==='proxy_account_required'?'--account':e.flag==='--data'?'--data':'--method';
  // Only direct users to a command that actually documents the missing option.
  if(commandSyntax(command)?.includes(flag+' '))return t('{flag} には値が必要です。使い方: {name} {command} --help',{flag,name,command});
  return t('{flag} には値が必要です。使い方: muser --help',{flag});
 }
 if(e.browserBusy&&(e.code==='proxy_not_ready'||e.code==='recovery_not_ready')){
  return t('Muse のブラウザが使用中のため、接続を待つ時間を超えました。{name} status で接続を確認してから、もう一度実行してください。',{name});
 }
 if(e.code==='proxy_not_ready'){
  // Never print a raw spawn error (it may include the full command line).
  const {log,spawnCode,signal,exitCode}=e;
  if(spawnCode==='ENOENT')return t('ヘルパーが起動しませんでした（ENOENT）。Node.js のインストール先と作業フォルダーを確認してください。記録: {log}',{log});
  if(spawnCode==='EPERM'||spawnCode==='EACCES')return t('ヘルパーが起動しませんでした（{code}）。Node.js の実行権限を確認してください。記録: {log}',{code:spawnCode,log});
  if(typeof signal==='string'&&Object.hasOwn(require('node:os').constants.signals,signal))return t('ヘルパーが起動中にシグナル {signal} で停止しました。記録: {log}',{signal,log});
  if(Number.isInteger(exitCode))return t('ヘルパーが起動中に終了しました（終了コード {code}）。記録: {log}',{code:exitCode,log});
  return t('ヘルパーが起動しませんでした。記録: {log}',{log});
 }
 const map={
  browser_fetch_failed:t('ブラウザでの取得に失敗しました。このエラーだけでは CORS と通信障害（DNS、TLS など）を区別できません。ご自身のサイトなら、接続元の許可設定を確認してください。'),
  browser_fetch_timeout:t('ブラウザでの取得が制限時間を超えました（--timeout で延ばせます）。'),
  browser_body_failed:t('応答は届きましたが、本文を最後まで読み取れませんでした。'),
  agent_read_failed:t('別タブで開いて本文を読む経路でも取得できませんでした。少し待って再試行するか、URL をブラウザで直接開けるか確認してください。'),
  browser_not_connected:t('Muse のブラウザとつながっていません。自動で復旧するので、少し待ってからもう一度試してください（すぐ直すなら: {name} recover）。',{name}),
  page_not_connected:t('ブラウザで中継ページが開けませんでした。自動で再試行します（すぐ直すなら: {name} recover）。',{name}),
  relay_unreachable:t('中継につながりません。自動で再接続しているので、少し待ってからもう一度試してください。'),
  relay_not_ready:t('中継の準備中です。少し待ってからもう一度試してください。'),
  relay_disconnected:t('通信の途中で中継が切れました。読み取りは自動で1回だけ再送します。書き込みは送信先の状態を確かめてから送り直してください。'),
  no_browser:t('Muse のブラウザがありません。作成を頼んだ直後なら数分待ってください。'),
  browser_busy:t('Muse のブラウザが使用中です（Muse の作業中か、あなたが操作中）。終わると自動で再開します。'),
  account_switching:t('アカウントを切り替えている途中です。終わってからもう一度試してください。'),
  busy:t('切り替えか復旧の途中です。終わってからもう一度試してください。'),
  request_timeout:t('相手のサイトが時間内に応答しませんでした（--timeout で延ばせます）。'),
  response_too_large:t('応答が上限を超えました（--limit で上げられます）。'),
  body_too_large:t('送る本文が上限を超えました（{name} start --limit で上げられます）。',{name}),
  destination_not_allowed:t('--allow で許可していない宛先です。'),
  unsupported_header:t('このヘッダーはブラウザの fetch では送れません（{detail}）。',{detail:e.message}),
  unsupported_method:t('このメソッドはブラウザの fetch では送れません。'),
  unsupported_body:t('GET / HEAD には本文を付けられません。'),
  recovery_limit:t('ブラウザの復旧に続けて失敗したので、少し間を置いています。自動で再試行します。'),
  task_ended:t('Muse のブラウザが期限切れになりました。新しいブラウザを作って続けます。'),
  account_mismatch:t('ヘルパーは別のアカウントで動いています（確認: {name} status、切り替え: {name} use <アカウント>）。',{name}),
  account_running:t('切り替え先のアカウントで別のヘルパーが動いています。先に止めてください。'),
  proxy_other_account:t('ヘルパーはアカウント {running} で動いています。切り替えるには: {name} use {target}',{name,running:e.running,target:e.target}),
  recovery_not_ready:t('ブラウザの復旧が終わりませんでした（{detail}）。{name} status で状態を確かめてください。',{name,detail:e.detail}),
  proxy_not_running:t('ヘルパーが動いていません（{name} start で起動）。',{name}),
  proxy_port_mismatch:t('ヘルパーは指定したポート {requested} ではなく、ポート {active} で起動済みです。変更するには同じアカウントのヘルパーを停止してから起動し直してください。',{requested:e.requestedPort,active:e.activePort}),
  proxy_status_unavailable:t('ローカルヘルパーの状態を確認できませんでした。停止したとは限りません。少し待ってから {name} status で確認してください。',{name}),
  proxy_response_unavailable:t('ローカルヘルパーの応答を確認できませんでした。{name} status で状態を確かめてください。',{name}),
  url_required:t('URL を指定してください。例: {name} get https://ipinfo.io/json',{name}),
 };
 return map[e.code]||e.message;
}

module.exports={help,commandHelp,installHelp,noProject,accountLookupText,accountRowText,statusText,stageText,errorText,SLOW_CONNECT_HINT,UNKNOWN_WRITE_HINT,clock};
