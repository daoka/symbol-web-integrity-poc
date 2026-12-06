# Symbolで配信ファイルの完全性を検証するPoC

**サイト運営者**が承認済みの配信ファイルのSHA-256を計算し、署名した検証基準を公開Symbol Testnetに登録する。**利用者**は公開済みの取引を使う検証設定をChromeに保存し、配信ファイルを照合する。

```mermaid
flowchart LR
    A["運営者：承認済みファイルを用意"] --> B["運営者：署名してSymbol Testnetに登録"]
    B --> C["運営者：取引ハッシュと発行者の公開鍵を案内"]
    C --> D["利用者：Chromeに検証設定を保存"]
    D --> E["利用者：配信ファイルを照合"]
```

## 1. サイト運営者が検証基準を登録する

Node.js 22以上を使い、`poc/` から実行する。リリース担当者やCIが運営者の権限でこの手順を実行できる。

```sh
npm ci --ignore-scripts
```

### 承認済みファイルと配信パスを指定する

`release.json` に運営サイトのオリジンと、配信を承認したファイルを記載する。`files` のキーは同じオリジンの配信パスで、クエリも指定できる。値は `release.json` からの相対パス、または絶対パス。配信先の各URLはリダイレクトなしのHTTP 200で、承認したファイルの本文を返す構成にする。

```json
{
  "site": "https://example.com",
  "files": {
    "/checkout/": "dist/checkout/index.html",
    "/assets/app.js?v=2": "dist/assets/app.js"
  }
}
```

### 発行者の鍵で署名し、Testnetに送る

テスト用の発行鍵を用意する。`keygen` を使う場合は、表示された `TESTNET_ADDRESS` に手数料用のTestnet XYMを入れる。毎回のリリースで同じ発行者を使う場合は、その運営者が管理する既存の鍵を使う。 [テストネットのfaucet手順](https://docs.symboltest.net/en/devbook/accounts/testnet-faucet/)

```sh
publisher_work="$(mktemp -d)"
node cli.mjs keygen "$publisher_work/publisher.key"
```

`prepare-site` は承認済みファイルのハッシュを計算し、署名済みデータをファイルに保存する。`SIGNER_PUBLIC_KEY` と `TX_HASH` は標準出力に表示される。署名からの有効期限は2時間。手数料倍率 `100` は例で、ノードから返る `medianFeeMultiplier` と `minFeeMultiplier` の大きい方を目安にする。 [Symbolの手数料と期限](https://docs.symboltest.net/en/devbook/transactions/transfer/)

```sh
symbol_node='https://401-sai-dual.symboltest.net:3001'
curl --fail-with-body -sS "$symbol_node/network/fees/transaction"
node cli.mjs prepare-site release.json "$publisher_work/publisher.key" 100 "$publisher_work/anchor.json"
```

オリジン、配信パス、ハッシュと署名者は公開Testnetの取引に含まれる。公開してよい値を確認して送信する。

```sh
curl --fail-with-body -sS -X PUT "$symbol_node/transactions" \
  -H 'Content-Type: application/json' --data-binary @"$publisher_work/anchor.json"

tx_hash='ここに prepare-site が表示した TX_HASH'
curl --fail-with-body -sS "$symbol_node/transactionStatus/$tx_hash"
```

状態の `group` が `confirmed` になった取引を検証基準として案内する。`failed` の場合は `code` で理由を確認する。 [Symbol RESTのトランザクション状態](https://docs.symboltest.net/en/devbook/reference/rest/symbol/)

### 利用者に検証基準を案内する

配信サイトとは独立した信頼できる経路で、次の3項目を共有する。公開鍵と対象リリースをどの取引に固定するかは、この案内で確認できるようにする。Symbolの署名検証で確認できるのは署名鍵であり、その鍵と運営者との紐づけは案内を届ける経路に依存する。

| 案内する情報 | 取得元 |
| --- | --- |
| サイトのオリジン | `release.json` の `site` |
| 公開済みのTestnet取引ハッシュ | `prepare-site` の `TX_HASH` |
| 発行者の公開鍵 | `prepare-site` の `SIGNER_PUBLIC_KEY` |

## 2. 利用者がChrome拡張で照合する

初めて使う場合は `poc/` で `npm ci --ignore-scripts` と `npm run build:extension` を実行する。Chromeで `chrome://extensions/` を開き、デベロッパーモードを有効にして「パッケージ化されていない拡張機能を読み込む」から、ビルドコマンドが表示した `poc/dist/extension/` を選ぶ。macOSではフォルダー選択画面で `⌘⇧G` を押すとパスを貼り付けられる。すでにビルド先を読み込んでいる場合は、ビルド後に拡張機能を再読み込みする。この画面に対応するバージョンは `0.2.3`。 [Chromeの拡張機能読み込み手順](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)

1. 拡張ポップアップの **「検証設定」** を開く。
2. 運営者から受け取ったオリジン、公開済みのTestnet取引ハッシュ、発行者の公開鍵を入力し、**「検証設定を保存」** を押す。
3. 設定したオリジンのページを開き、拡張ボタンを押す。この操作でChromeが付与する一時的なアクセス権を使い、Testnetの取引に記載されたファイルごとに「一致」か「不一致」を表示する。照合を完了できなければ「検証不能」と表示する。配信後の内容を取り直すときは「再検証」を押す。

拡張機能は取引の署名・ハッシュ・オリジンを確認してから、このChromeプロファイルに設定を保存する。運営者が新しいリリースを案内した場合は、信頼できる経路で新しい取引ハッシュを確認し、同じオリジンの設定を保存し直す。

## 記録済みの公開Testnet取引で照合する

同梱のHTMLとJavaScriptのSHA-256を、配信オリジン `http://127.0.0.1:8000` とともにJSON形式の取引メッセージに記録した。取引は2026年12月6日に公開Testnetのブロック高 `3,953,796` に収録された。デモでは公式チュートリアルの共有テスト鍵を使ったため、表の取引ハッシュを固定して照合する。 [Testnet Explorer](https://testnet.symbol.fyi/transactions/773F2D90B066581CC24EB94561784C610064884F7B25EC09C6E3BB89FC31FCC4)、[確認済み取引のREST応答](https://401-sai-dual.symboltest.net:3001/transactions/confirmed/773F2D90B066581CC24EB94561784C610064884F7B25EC09C6E3BB89FC31FCC4)

| 運営者からの案内に相当する情報 | デモの値 |
| --- | --- |
| サイトのオリジン | `http://127.0.0.1:8000` |
| 公開済みのTestnet取引ハッシュ | `773F2D90B066581CC24EB94561784C610064884F7B25EC09C6E3BB89FC31FCC4` |
| 発行者の公開鍵 | `3B6A27BCCEB6A42D62A3A8D02A6F0D73653215771DE243A63AC048A18B59DA29` |

試験用にサンプルを一時ディレクトリへコピーして配信する。`poc/` から実行する。

```sh
browser_demo="$(mktemp -d)"
cp -R site/. "$browser_demo/"
printf '%s\n' "$browser_demo"
python3 -m http.server 8000 --bind 127.0.0.1 --directory "$browser_demo"
```

デモにはこの取引が初期設定として含まれている。`http://127.0.0.1:8000/` を開いて拡張ボタンを押すと照合できる。同じオリジンに保存済みの設定がある場合はそちらが優先されるので、この取引を使うには「検証設定」で表の値を保存し直す。利用者の保存操作から試す場合も、同じ手順で設定する。`localhost` で開いた場合は、取引に記録されている `127.0.0.1` のURLで開き直す。

- 元のファイルを配信すると、`/` と `/app.js` の両方が一致する。
- 一時ディレクトリの `app.js` の文言を変えて「再検証」を押すと、`/app.js` のみが不一致になる。Chromeでキャッシュを使わずに再読み込みすると、SRIがこのJavaScriptの実行を拒否する。
- 一時ディレクトリの `index.html` から `integrity` 属性も削除すると、再読み込みしたChromeは差し替えたJavaScriptを実行する。拡張機能で「再検証」すると、両ファイルが不一致になる。

### CLIから同じ取引を照合する

別のターミナルで、同じく `poc/` から実行する。運営者が案内した別のサイトを照合する場合は、取引ハッシュ、発行者の公開鍵、オリジンを置き換える。

```sh
node cli.mjs verify \
  'https://401-sai-dual.symboltest.net:3001' \
  '773F2D90B066581CC24EB94561784C610064884F7B25EC09C6E3BB89FC31FCC4' \
  '3B6A27BCCEB6A42D62A3A8D02A6F0D73653215771DE243A63AC048A18B59DA29' \
  'http://127.0.0.1:8000'
```

| 出力 | 終了コード | 意味 |
| --- | --- | --- |
| 各パスに `MATCH` | 0 | 照合対象の本文がすべて一致 |
| `MISMATCH` が1件以上 | 1 | 取得した本文と取引上のハッシュが不一致 |
| 標準エラーに `UNVERIFIED <error>` | 2 | 設定、取引、配信ファイルのいずれかを確認できなかった |

照合が完了したら、取引に記載された順に、ファイルごとの結果を標準出力に出す。

## メッセージ形式と検証範囲

新規発行するTransferメッセージは、平文を示す先頭の `0x00` にUTF-8のJSONを続ける。`origin` は配信オリジン、`files` は配信パスと64桁のSHA-256の一覧。発行時はJSONを空白なしで出力する。上限は平文マーカーを含めて1,024バイト。

```json
{
  "origin": "http://127.0.0.1:8000",
  "files": [
    { "path": "/", "sha256": "df0fc9728118e8b08ba43ef923736dde2529a4eb0a217d26e34e8b7448851f4b" },
    { "path": "/app.js", "sha256": "0c8fdf170ea76a12adbea69692655d9c8873b69fbe75d44ca97ca14000fe2768" }
  ]
}
```

発行処理は [`integrity.mjs`](integrity.mjs) の `prepareAnchor` と `prepareSiteAnchor`。CLIとChrome拡張機能は [`verification.mjs`](verification.mjs) の照合処理を共用する。取引の収録有無はRESTノードの `/transactions/confirmed/{hash}` に依存し、ファイナリティは検証対象外。応答本文が16 KiBを超えた場合は検証不能とする。

拡張機能の対象はHTTPSと、試験用の `http://127.0.0.1` または `http://localhost`。取得するのはCookieとキャッシュを使わずに取り直したレスポンス本文で、上限は1ファイルあたり4 MiB。タブが取得した本文やJavaScriptの実行状態とは独立した照合であり、実行前の遮断はブラウザーのSRIなど別の仕組みが担う。 [Chromeの `activeTab` 権限](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)

## ローカルテスト

```sh
npm ci --ignore-scripts
npm test
```

テストはローカル配信と模擬Symbol RESTを起動し、SDKで組み立てて署名したデータで照合する。元のファイル、差し替え、改変されたREST応答、想定外の署名者・オリジン・取引などを確認する。ローカルテストには外部ノードやテスト用XYMは不要。
