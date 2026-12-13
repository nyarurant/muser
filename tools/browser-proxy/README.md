# Muse Browser Proxy

選んだMuseアカウントの既存クラウドブラウザを通してHTTPリクエストを送るローカルツール。使うアカウントは `use` で選んだもの、未選択ならmuserで使っているアカウント。IPや回線が変わっても継続する。

`npm i -g muser-cli` でインストールした場合は、以下の例のとおり `muser proxy <コマンド>` を使う。`museproxy` 単独のコマンドは登録されない。

ソースから使う場合は、リポジトリ直下で `muser proxy` の代わりに `.\museproxy.cmd` を使える（例: `.\museproxy.cmd --help`）。

```powershell
muser proxy get https://ipinfo.io/json
muser proxy curl 'https://api.ipify.org?format=json'
```

## CORS 非対応サイトの表示本文を読む

```powershell
muser proxy read https://example.com/
muser proxy read https://example.com/ --json --wait 6000 --limit 1m
```

選択したアカウントで既に開いている、待機中の proxy 用ブラウザを使う。見つからない場合は先に `muser proxy start` で接続する。`read` は既存ヘルパーの再起動不要。専用の一時中継を用意し、新しいタブで対象を開いて表示テキストをコピーし、戻り先のタブで貼り付ける。モデルへの転記依頼は行わない。通常の閲覧なので、ブラウザのログイン状態・Cookie が反映され、履歴に残る場合がある。クラウドブラウザのクリップボードを上書きする。公開ページで使い、処理中はブラウザを操作しない。

- `--wait` はタブを開いた後の待ち時間（既定 4500 ミリ秒、1000〜30000）。読み込みの遅いページは長くする。中継の準備や接続にも時間がかかる。
- 通常出力は UTF-8 の表示本文。`--json` では `transport: "browser-text"`、`statusKnown: false`、`status: null`、`headers: {}`、`body` を返す。HTML ソース、元の HTTP 状態、ヘッダー、バイナリは復元できない。エラー画面、読み込み途中の内容、サイト独自のコピー結果になることもある。
- 本文が空、コピー失敗、設定上限超過、対象タブを確認できない場合は失敗を返す。タブが残った場合はブラウザ側で確認する。

### よく使う CORS 非対応サイトを指定する

```powershell
muser proxy start --read-host example.com
muser proxy run -- python script.py
```

`--read-host` に指定したホストの対象 GET は、最初から通常タブで1回だけ開く。ホスト名は完全一致。複数指定するときは `--read-host` を繰り返す。指定したホストでは CORS 対応の URL も表示本文になる。通常の閲覧として Cookie が適用される可能性がある。ほかのホストは通常の fetch を使う。設定は起動中のヘルパーを共有する全クライアントに適用される。

中継ページの WebSocket と操作用の接続を使い回す。空白タブが対象ページに切り替わった後、少し待って表示本文をコピーする。動的に読み込まれるページでは途中の内容が返る場合がある。読み取り中はブラウザを操作しない。タブ操作は同時に1件。対象ページが開けたかどうかは本文も確認する。読み取り後1.5秒は操作権を保持し、その間の次の読み取りは取得し直さずに使い回す。

`status --json` の `capabilities.readHosts` と `capabilities.fastReadAvailable` で設定と接続の準備状況を確認できる。指定ホストの直接読み取りには WebSocket、操作用の接続、8 MiB 以下の応答上限が必要。条件を満たさない場合はエラーになる。単発の `read` は独立した一時中継を作るため、同じ速度にはならない。

### 通常の GET が失敗したときだけ切り替える

```powershell
muser proxy start --read-fallback
muser proxy curl https://example.com/ -- -i
muser proxy run -- python script.py
```

Python のコードは通常の `requests.get` でよい。本文をそのまま読みたい場合は `response.text` を使う。JSON の場合は `response.json()` で解析できるが、エラー画面などは JSON にならない。タブでの読み取りに数十秒かかる場合がある。

```python
import requests

response = requests.get("https://example.com/", timeout=180)
response.raise_for_status()
if response.headers.get("X-Muser-Transport") == "browser-text":
    print("表示本文を取得。元サイトの HTTP 状態は不明")
print(response.text)
```

`--read-fallback` を有効にすると、通常の GET でヘッダーを受け取る前に通信または CORS エラーが出ると、同じ URL をタブで再度開く。GET が2回届くことがある。条件が揃えば上記の WebSocket 経路を使う。ポーリング時などは従来の一時タブを使う。`--read-host` と併用した場合は指定したホストの直接読み取りが優先される。タブ読取りも失敗した場合、下記の agent-read へは `get --agent-fallback` を付けた要求だけが進む（既定では進まない）。ヘルパーを共有するローカルの利用者にも適用されるため、信頼できる環境で使う。`--allow` は最初の宛先を制限する。ブラウザのリダイレクト先までは固定しない。既に起動中なら設定は切り替わらない。`status --json` の `capabilities.readFallback` で確認できる。

HTTP proxy 経由の表示本文には、ローカルで 203 と `Content-Type: text/plain; charset=utf-8`、`X-Muser-Transport: browser-text`、`X-Muser-Status: unknown` を付ける。203 は元サイトの成功を保証しない。POST、HEAD、本文付き、認証・独自ヘッダー付き、Cookie 付きの proxy 要求、読み取り途中の失敗は対象外。同時にタブで読めるのは1件。

## SDK とスクリプト

各言語（Python・Node・Rust・Go・C#・C・C++）から使うSDKは、プロジェクトのフォルダーで `muser proxy install` を実行すると足せる（[sdk/README.md](sdk/README.md)）。

自分のScript（Pythonのrequests等）を通すときは、`--` の後ろにそのままコマンドを書く。proxyとCAはこの実行のプロセスにだけ渡り（`HTTP(S)_PROXY`、`REQUESTS_CA_BUNDLE`、`CURL_CA_BUNDLE`）、Script側の設定やOSへの証明書登録は要らない。Scriptの終了コードがそのまま返る。`.cmd`/`.bat` は直接起動できないので `python.exe` 等の実行ファイルを指定する。既定ではブラウザの CORS 制約が適用される。リクエストが送信先に届いても、CORS で許可されない応答は読み取れない。通信エラーだけでは CORS が原因とは断定できない。

```powershell
muser proxy run -- python script.py --any-args
muser proxy run --account 3 -- python script.py
```

初回は自動で起動し、既存ログイン・ブラウザタスク・一時中継を接続する。ブラウザタスクがない場合は、そのアカウントの通常のMuseブラウザツールで作成し、タスク一覧に実際に現れたことを確認して接続する。手動でブラウザを開く必要はない。以降のリクエストは同じプロセスを使う。既存のブラウザタスクが使用中のときは操作を奪わない。

ブラウザの作成は、そのアカウントのチャットへ「クラウドブラウザで https://example.com/ を開いて、閉じずに残してください」という依頼を直接送る（`muser exec`は使わない。exec経由でも、承諾を申告する自動化依頼の文面でも、アカウント2ではブラウザが作られず起動・切替が失敗し続けた）。PCのファイル編集・システム操作は依頼しない。既存Museプランの使用量を消費する。同じアカウントへの作成試行は5分間隔に制限し、ログインの期限切れ等は状態へ表示する。

```powershell
muser proxy start --account 3
muser proxy status --json
muser proxy check
muser proxy recover
muser proxy stop
```

## アカウントを切り替える

```powershell
muser proxy accounts                  # 登録済みアカウントの一覧
muser proxy use 2                     # 切り替えて選択を保存
muser proxy get https://ipinfo.io/json # 選択したアカウントで通信
muser proxy account                   # 現在の選択と接続状態
muser proxy use 3                     # 元へ戻す
```

`muser proxy account list`、`muser proxy account use 2` も使える。番号・ID・muserに登録した名前で選べる。proxy専用の選択として保存し、通常のmuserチャット側のアカウント選択は変更しない。

起動中のproxyは同じ待受アドレス・同じ一時CAのまま切り替える。切替先へのログイン、空いているブラウザ、実際のIP確認APIへの通信を確認してから選択を確定する。準備不足や通信失敗の場合は元の選択を保つか、元の接続へ戻す。

送信中の要求やブラウザ復旧中は切替を受け付けない。切替先のVM起動・ブラウザ有無の確認中は、現在のアカウントで通信を続けられる。実際にブラウザを移す間に新たに届いた要求は、送信せずにエラーを返す。切替完了後に再実行する。古いアカウントを指定したローカルAPIクライアントから、別アカウントへ誤って送信しないよう照合する。

切替先にブラウザがない場合も、通常のMuseブラウザツールで作成してから接続する。休止中のMuse VMには通常のwake機能で接続する。ログインをコピーしたり、新規アカウントを作ったりはしない。

選択は `%LOCALAPPDATA%/muser/browser-proxy/selection.json`。各アカウントの `state.json` は同じ配下のアカウント別フォルダーに置く。切替時も実行プロセスと証明書は維持するため、実際の証明書・出口履歴の場所は `status --json` の `caFile` の親フォルダーを基準にする。

- `get` / `fetch`: 本文を標準出力へ返す。`--json` はHTTP status・headers・本文を返す。CORS非対応サイトのGETは既定ではエラーになる（表示本文なら `read`）。`--agent-fallback` を付けると、fetchで読めないGETだけ agent-read へ切り替わり、`--json` の `transport` が `agent-read`、`statusKnown` が `false` になる（`--via-agent` で最初から agent-read）。`--read-fallback` 有効時は先にタブの表示本文読取りを試し、成功すれば `transport` は `browser-text` になる。
- `-H 'Name: Value'`、`--timeout 90000`: ヘッダーと要求タイムアウト（1000..300000 ms）を指定する。
- `start --limit 8m` / `get URL --limit 8m`: 起動プロセス全体の本文上限、または単一要求の応答上限を指定する（1k..512m）。既定は要求・応答とも1 MiB。
- `fetch URL --method POST --data '{"example":true}' --header 'Content-Type: application/json'`: ブラウザが許可する範囲の送信。書き込みは失敗時に自動再送しない。不明な結果は送信先側で照合する。
- `curl URL -- --silent --show-error`: Windows標準curlへ接続先と試験用CAを渡す。CAをOSへインストールしない。SchannelではCRLを持たない一時CAに対して `--ssl-revoke-best-effort` を付け、証明書チェーンとホスト名の検証は維持する。
- `reconnect-tunnel`: 中継接続を作り直す。復帰試験・手動復旧用。
- `start --port 18893`: loopbackの待受ポートを変更。既定は18891。
- `start --socks-port 18894`: SOCKS5入口の待受ポート。既定は待受ポート+1（18892）。`0`で無効。使用中なら入口なしで起動し、`status`の`socks`がnullになる。
- `start --allow example.com,api.example.com`: 通信先を限定。IP確認APIは診断用に許可する。

直接proxyを指定する場合は、`status --json` の `proxy` と `caFile` を使う。SOCKS5なら `curl --socks5-hostname 127.0.0.1:18892 --cacert <caFile> URL`（Windows標準curlは `--ssl-revoke-best-effort` も付ける）。Node/Python等からもCAをそのリクエストにだけ指定する。`get` コマンドなら証明書の個別設定は不要。

## 接続の維持

cloudflaredがインストール済みなら無料のCloudflare Quick Tunnelを優先し、利用できない場合はlocalhost.runへ切り替える。中継はPCとMuseのブラウザを接続する用途で、アクセス先への出口はMuse側の回線のまま。既存のCloudflare設定や起動済みサービスとは別の専用プロセス・空の設定ファイルを使う。WARPは使用しない。

接続が落ちたら待ち時間を増やしながら再接続し、必要に応じてブラウザの中継ページを接続し直す。SSH接続や公開URLの発行だけでは正常とせず、公開URLを通して専用nonceの応答を確認する。Quick Tunnelの初回DNS反映には最大1分の待機を設ける。一時的な失敗は再確認し、不通が続いた場合は中継を張り直す。

`MUSER_TUNNEL=cloudflare`または`MUSER_TUNNEL=localhost.run`で中継を指定できる。既定は`auto`。専用cloudflaredの場所は`MUSER_CLOUDFLARED`で指定できる。

復旧が3回続けて失敗した場合も永久停止せず、待機してから再試行する。待機は1分から始まり、中継ページが接続しないまま次の待機に入るたびに2倍（2分・4分・8分、上限15分）に延びる。中継ページの接続、`recover`（`get`・`curl`が始める復旧を含む）、別のブラウザタスクの発見、アカウント切替で1分に戻る。利用者の操作中や実行中のMuseタスクでブラウザが使用中（`browser_busy`）のときは、操作権を取らず失敗回数にも数えず、30秒ごとに空きを確認する。タスクIDがまだない状態でも、ブラウザ一覧を確認して復帰できる。`get`・`curl`は既存helperが未接続なら復旧を開始して待つ。ブラウザの閲覧用接続を保持するが、操作権はMuseへ戻す。読み取り要求は中継断などで1回だけ再試行し、書き込みを自動再送しない。

`status` は直近のブラウザ接続時刻・回線・成功数・失敗数・中継の再接続数を返す。`tunnelProvider`は使用中の中継、`tunnelConnected`は中継接続の状態、`relayHealthy`と`relayCheckedAt`は公開URLを通す確認結果。`transport`・`recoveries`に接続と復旧の履歴を残す。`recoveries`の`paused`には待機時間（`cooldownMs`）と再開時刻（`resumeAt`）、`waiting`には使用中の待ちを記録する。中継ページの`connected`は接続し直したときだけ記録し、通常の待受で履歴を押し流さない。約2分ごとにIP確認APIへ通信し、各起動の `egress.jsonl` に時刻・出口・匿名化したページ識別子を残す。場所は `%LOCALAPPDATA%/muser/browser-proxy/3/`。認証値やページの秘密URLを状態表示・ログへ出さない。

`stop` はローカルの認証済みAPIで今回のプロセス・中継を終了し、一時CAの秘密鍵を削除する。停止した中継タブは手動で閉じてよい。Windowsの自動起動やシステムproxy設定は変更しない。

## 中継ページとの接続（WebSocket）

中継ページはまずWebSocketでPCへ接続する（`status`の`relayTransport`が`websocket`）。開けない場合は3回試してから従来のロングポーリングに切り替え（`polling`）、5分ごとにWebSocketを試し直す。PCは15秒ごとにpingを送り、ブラウザの自動応答で接続の生存を確認する。

WebSocketのときは次ができる。

- **応答のストリーミング:** HTTP proxy・SOCKS5経由の応答は、ブラウザが読んだ分から順に返す（chunked）。本文上限はかからない。ブラウザが展開済みのため`content-length`は付けない。タイムアウトは応答ヘッダーまでと、その後の無通信時間に`--timeout`（既定25秒）を使う。`get`・`fetch`・`--json`は従来どおり全体を集めて返すため、`--limit`（既定1 MiB）が残る。ポーリング時はproxy経由でもページ側で全体を集める（上限は`--limit`）。
- **wss://の中継:** CONNECTまたはSOCKS5（443）で受けたWebSocketの接続要求を、中継ページの`new WebSocket(url, protocols)`で開いて、テキスト・バイナリ・closeを双方向に渡す。同時32本まで。ws://は中継ページがHTTPSのため開けず、502で理由を返す。ブラウザのWebSocketには任意のヘッダー・Cookieを付けられず、相手に届くOriginは中継ページのもの（trycloudflare.com等）になる。Originを確認するサーバーには拒否される。ポーリング時は503を返す。

## SOCKS5入口

認証なし、loopbackのみ。CONNECTの443はHTTP CONNECTと同じくPC側でTLSを終端し（同じ一時CA）、80は平文HTTPとして、どちらもブラウザの`fetch`へ変換する。ドメイン名でもIPv4でも受けるが、ローカル・プライベートの宛先、他のポート（応答コード2）、BIND・UDP ASSOCIATE（7）、IPv6（8）は拒否する。SOCKS5で受けても通せるのはHTTP/HTTPSとwss://だけで、SSH等の任意TCPは通らない。

## 通信上の制限

通常のブラウザページの `fetch` を使うため、CORS、混在コンテンツ、Cookie、禁止ヘッダー等の制約が残る。HTTPS CONNECTはPC側でTLSを終端してHTTP要求へ変換する。元のTCP/TLS接続をそのまま通すものではない。SOCKS5入口とwss://中継も同じブラウザ経由で、任意TCP/UDP（SSH、メール、ゲーム等）は通せない。ウェブページのJavaScriptには生のTCPを開く手段がないため。

CORS非対応サイトについては、同じアカウントのチャットへplainな依頼を送り、別タブでそのURLを開いて本文を返してもらう経路（agent-read）がある。2026-12-13 から既定では使わない。`get --agent-fallback` を付けた要求で、GETがfetchで読めなかった場合だけ切り替わり、`--via-agent` で最初からこの経路を使う。proxy経由（curl・Script）の要求では使われない。表示本文が欲しいだけなら、モデルを通さない `read` を使う。機械的な代替経路は2026-12-12に実測して塞がれていることを確認した（アドレスバーへの `javascript:` 入力は実行されない、DevToolsはF12・Ctrl+Shift+Jとも開かない、拡張機能は追加できない、コピーした文字列はviewer経由で戻らない）。agent-readは本文だけの読取りで、HTTP status・応答ヘッダーは不明（応答には `x-muser-transport: agent-read` と `x-muser-status: unknown` が付き、statusは200として返る）。本文はモデルを経由するため、HTMLソースではなく表示テキストになり、省略や転記ミスがあり得る。数十秒かかり、Museの使用量を消費し、URLはそのアカウントのチャット履歴に残る。`--agent-fallback` でも、書き込み（GET以外）、認証・カスタムヘッダー付き要求は切り替わらない。`--via-agent` ではヘッダーは送られない。`--no-agent-fallback` は互換のため受け付ける（既定と同じ）。

本文上限の既定は要求・応答とも1 MiB（WebSocket中継のproxy経由の応答を除く）。`--limit`で変更できる。現在はIP確認APIで実測しており、任意のサイトやログイン済みCookieの互換性は保証していない。無料中継の帯域・可用性、Muse側のブラウザ寿命やログイン状態にも依存する。接続先サイトの失敗と中継断を区別して表示する。

Node 22以降、既存muserのログイン、Windows OpenSSH、Git付属OpenSSLを使う。別のOpenSSLは `MUSER_OPENSSL`、SSHは `MUSER_SSH` で実行ファイルを指定できる。
