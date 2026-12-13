# museproxy SDK

muser を入れたPCで、各言語の Script から Muse ブラウザ proxy（museproxy）経由で HTTP を送るための薄い package。
通信の本体は既存の museproxy で、どの package も `muser proxy env` が返す proxy と一時CAを、その言語の定番 HTTP クライアントに設定するだけ。OS の proxy 設定や証明書ストアには触れない。既定ではブラウザの CORS 制約が適用される。リクエストが送信先に届いても、CORS で許可されない応答は読み取れない。

共通の決まり:

- `muser proxy env` → `{"proxy":"http://127.0.0.1:18891","caFile":"…\\ca.pem","account":"3","noProxy":"localhost,127.0.0.1,::1"}`（ヘルパーが止まっていれば起動してから返す）
- `muser proxy run -- <cmd>` の中では `MUSER_PROXY_URL` / `MUSER_PROXY_CA` を先に読み、muser を呼ばない
- muser の場所は PATH、または `MUSER_BIN`。アカウントは引数で指定（英数字・`_`・`-` のみ）、省略で選択中のもの

入れ方は、使うプロジェクトのフォルダーで `muser proxy install`（言語はプロジェクトのファイルから判断。`muser proxy install rust go` のように指定もできる）。中で実行するのは下の表の各言語の普段のコマンドで、実行前に表示する。手で打つときの `<sdk>` は `muser proxy sdk` が表示する場所（npm で入れた muser の中）。Python は venv が有効ならその中、なければ pip の判断でユーザー全体へ入る。Node はそのプロジェクトだけに入る（どこでも使うなら `muser proxy run -- node script.js`）。`muser proxy run -- <コマンド>` で動かすだけなら SDK は要らない（Python requests・curl・Node fetch はそのまま通る）。

表のコマンドを手で実行するときは、`<sdk>` を実際のパスに置き換え、空白を含むパスが分割されないよう二重引用符を残す。PowerShell では Go のモジュール名が `.` で分割されるため、`-require=…` と `-replace=…` はそれぞれ引数全体を囲む。この書き方は cmd.exe と Bash でも使える。

| 言語 | 入れ方 | 使い方 |
|---|---|---|
| Python | `python -m pip install "<sdk>/python"`（型情報付き） | `museproxy.opener()` → `urllib`（標準ライブラリ）、`museproxy.session()` → `requests.Session`（要 `requests`） |
| Node 24.5+ | `npm install "<sdk>/node"`（型定義付き） | `museproxy.agents().https`（http/https.request 用）、`museproxy.install()`（プロセス全体の fetch/http/https） |
| Rust | `cargo add museproxy --path "<sdk>/rust" --features blocking` | `museproxy::client_builder(None)?.build()?`（reqwest） |
| Go | `go mod edit "-require=museproxy.local/museproxy@v0.0.0" "-replace=museproxy.local/museproxy=<sdk>/go"` | `museproxy.Client("")` → `*http.Client` |
| C#（ライブラリ: .NET 8+） | `dotnet add reference "<sdk>/csharp/MuseProxy/MuseProxy.csproj"` | `MuseProxy.Muse.CreateClient()` → `HttpClient` |
| C | `#include <curl/curl.h>` の後に `#include "<sdk>/c/museproxy.h"`（libcurl が必要） | `museproxy_env(NULL, &e, err, sizeof err)` → `museproxy_curl_setup(curl, &e)` |
| C++17 | `#include <curl/curl.h>` の後に `#include "<sdk>/cpp/museproxy.hpp"`（libcurl が必要） | `museproxy::setup(curl, museproxy::env())` |

各フォルダーの example（`example.py` / `example.js` / `examples/ip.rs` / `example/` / `Example/` / `example.c` / `example.cpp`）が IP 確認 API を1回取得する。`verify.sh` が全部を実ヘルパーに対して実行し、HTTP 200・PC 直接と違う出口 IP・ヘルパーの処理件数の増加を確かめる。

C# の [ライブラリ](csharp/MuseProxy/MuseProxy.csproj) は `net8.0` が対象です。一方、[同梱サンプル](csharp/Example/Example.csproj) と `verify.sh` の C# 確認には `net10.0` のプロジェクトを使います。サンプルをそのままビルド・実行するには、.NET 10 に対応した SDK とランタイムが必要です。

Python の [example.py](python/example.py) は標準ライブラリを使う `museproxy.opener()` の例です。`muser proxy install python` で SDK を入れたら、追加の Python パッケージは不要です。

`museproxy.session()` で `requests.Session` を使う場合（`verify.sh` の `python-under-run` を含む）は、同じ Python 環境で `python -m pip install "<sdk>/python[requests]"` を実行してください。`<sdk>` は `muser proxy sdk` が表示するフォルダーです。

注意:

- Rust は既定で native-tls（Windows では Schannel）。`default-features = false, features = ["reqwest", "rustls", "blocking"]` で rustls に切り替えられる。
- C/C++ は libcurl が必要（ヘッダーは依存なし）。Windows の Schannel 版 libcurl でも動くよう、失効確認は best-effort にしている。
- Node の `install()` はプロセス全体の既定 CA と proxy を変える。範囲を絞りたいときは `agents()` を使う。
