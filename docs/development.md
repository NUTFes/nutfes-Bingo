# ローカル開発と動作確認

[READMEの手順](../README.md)で開発環境を起動します。依存関係の変更方法と、変更内容に応じて必要なチェックは[AGENTS.md](../AGENTS.md)を参照してください。

## 開発の経緯と現在の配信方式

最初の開発に使える期間は3か月で、メンバーのほとんどはWeb開発が初めてでした。技大祭当日の公開に間に合うように、バックエンドの実装にかかる時間を抑え、画面の開発に力を入れました。

現在は抽選番号や景品の更新を`GameState`からWebSocketで配信します。接続できないときはHTTPで最新の状態を取得します。取得回数には上限があります。

スタンプの配信は`ReactionHub`に分けているため、演出を止めても抽選を続けられます。画面ごとの通信経路は[本番運用の構成図](cloudflare-operations.md#構成を確認してから作業する)を参照してください。

## 開発中の画面とビルド結果を確認する

`mise run cloudflare:dev`はソースをDockerコンテナにマウントし、ViteのHMRで変更を画面に反映します。WSLなどでファイルの変更を検知できない場合は、次のコマンドで起動してください。

```bash
VITE_USE_POLLING=true mise run cloudflare:dev
```

ビルド後の画面を確認するには、開発サーバーを止めてから`mise run cloudflare:preview`を実行します。Wranglerがビルド済みのクライアントとWorkerを配信します。URLは開発時と同じ`http://localhost:8787`です。

ローカルではCloudflareのTurnstileテスト用キーとシークレットを使います。管理・会場画面の認証を省略できるのも、Turnstileのテストモードを使えるのもループバック接続に限ります。

## Workerと依存関係を検査する

`pnpm test`はWorkers VitestでWorker、SQLite Durable Objects、R2、WebSocket、Access、Turnstileの動作を検査します。Cloudflare Accessへのログインなど、実端末での確認項目は[本番運用の手順](cloudflare-operations.md#自動確認後に実端末で操作を確かめる)にあります。

`mise run cloudflare:build`はDockerでクライアントとWorkerをビルドし、`dist/client/`と`dist/worker/`に同時に出力します。

`mise run cloudflare:check`ではビルドに加え、バインディングの型が最新かどうか、Wranglerのドライラン結果、Freeプランのバンドルサイズ上限、Workerの起動時間を確認します。ドライランにはビルド時に生成した`dist/worker/wrangler.json`を使います。

開発ツールの依存関係に深刻度がHigh以上の脆弱性が見つかった場合は、依存関係を修正して監査を再実行してください。`fast-uri`、`undici` v7、`brace-expansion`は`pnpm-workspace.yaml`の`overrides`で修正版に固定し、`pnpm-lock.yaml`に反映しています。

## ブラウザテストと性能計測

初回とPlaywrightの更新時に`pnpm exec playwright install chromium`を実行します。Linuxで共有ライブラリが不足する場合は`--with-deps`を付けてください。

ポート8788を空けて、次のコマンドを順番に実行します。

```bash
pnpm test:e2e
pnpm perf
```

各コマンドはDockerで本番用ビルドのプレビューを`http://localhost:8788`に起動し、テスト後に停止します。毎回新しいコンテナのtmpfsにDOとR2のデータを作り、ビルド用URLとTurnstileのキーにはテスト値を使います。既存のサーバーや開発用の`.wrangler`、本番データは使いません。管理・会場画面はループバック接続で認証を省略するため、Cloudflare Accessへの実際のログインは検査対象外です。

### Playwrightで操作を確認する

テストの設定は[`playwright.config.ts`](../playwright.config.ts)、テスト本体は[`e2e/`](../e2e/)にあります。Chromiumでモバイル幅のキーボード操作や番号入力の境界値を確認します。

WorkerやAPIをモックせず、管理画面で番号を追加・削除すると公開画面にすぐ反映され、再読み込み後もその状態が保たれることを確認します。景品の更新に失敗したときに最新の状態を取得できることも検査します。

失敗時のスクリーンショットとトレースは`test-results/`に保存されます。`pnpm test:e2e:report`で`playwright-report/`のHTMLレポートを開けます。

### Lighthouse CIの結果を読む

`pnpm perf`はPlaywrightのChromiumを使い、公開ページの`/`と`/prizes/`をLighthouse標準のモバイル条件で各3回計測します。計測データは`.lighthouseci/`、HTML、JSON、`manifest.json`は`lighthouse-report/`に保存されます。外部のレポート公開サービスやAPIキーは使いません。

1. CIの成果物を展開し、`lighthouse-report/`のHTMLをブラウザで開きます。`manifest.json`でURLと代表の計測回を、各回のJSONと`.lighthouseci/assertion-results.json`で数値と判定結果を確認します。
2. Performanceは総合スコアに加え、LCP、CLS、TBTと各検査の対象要素、リソース、削減見込みを確認します。同じChromeと計測条件で複数回の結果を比較してください。空のイベントをローカルで計測した結果には、当日の景品画像や人数、Cloudflareのエッジでの遅延、実際の利用者のINPは反映されません。
3. Accessibilityは自動検査に加え、E2Eでキーボード操作を、手動でフォーカスと読み上げを確認します。問題を隠すために検査を無効にしたり、閾値を下げたりしないでください。
4. [`lighthouserc.cjs`](../lighthouserc.cjs)の判定では、Performance、Best Practices、SEOの90点未満は警告です。計測に失敗するか、Accessibilityが1回でも100点を下回るとコマンドは失敗します。結果にばらつきがあれば、再試行で隠さずに実行環境と各検査の結果を確認してください。

### CIのレポートと実行環境

CIはPR、`develop`へのpush、手動実行で両方のコマンドを実行します。E2Eが失敗してもLighthouseを実行し、生成できたレポートを`browser-quality-reports`として7日間保存します。レポートはGitやDockerのビルドコンテキストに含めません。

UbuntuのCIではAppArmorの設定で、インストールしたChromiumの実行ファイルだけにユーザー名前空間の使用を許可します。Lighthouseの起動に`--no-sandbox`を使ったり、OS全体の制限を無効にしたりしないでください。詳しくは[ChromiumのAppArmor設定](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)、[Playwright CI](https://playwright.dev/docs/ci)、[Lighthouse CIの設定](https://github.com/GoogleChrome/lighthouse-ci/blob/main/docs/configuration.md)を参照してください。

### PageSpeed Insightsで公開ページを測る

[PageSpeed Insights](https://pagespeed.web.dev/)に`cloudflare.production.env`の`CLOUDFLARE_PRODUCTION_SITE_URL`と、そのURLに`/prizes`を付けたものを入力し、モバイルとデスクトップの両方を確認します。localhostとAccessで保護した管理・会場画面は対象外です。計測のために認証を解除しないでください。

[Lighthouseの計測結果とCrUXの実利用データ](https://developers.google.com/speed/docs/insights/v5/about)は分けて確認します。直近28日間の実利用データがある場合は、LCP、CLS、INPの75パーセンタイルを確認してください。アクセスが少なく「データなし」と表示された場合は合格扱いにしません。

結果を比較できるように、共有URL、計測日時、デプロイしたコミットをPRやIssueに記録します。APIクライアントや常設のダッシュボードは追加せず、公式画面で分析します。

## 画面を変更するときの確認点

### 公開画面と会場画面

公開ページではビルド時に各ページのCSSをHTMLに埋め込み、ヘッダーのフォントRajdhani 700を低い優先度で先読みするよう指定します。ホームと景品一覧は通常の`import`で読み込み、初回表示でSuspenseやページごとの追加ファイルを待たずに済むようにしています。設定などのモーダルとヘルプは必要になったときに読み込みます。CSS Modulesのクラス名は`clsx`で連結し、初回表示で不要なTailwindのクラス解決を省いています。

ホームではHTMLの`fetch`プリロードで公開状態の取得を始めます。景品一覧ではReactを含まない初期化スクリプトが取得を始め、最初の応答をアプリと共有します。先頭の景品画像は表示時と同じ`srcset`と`sizes`で先読みします。

初回のGETは重複させず、取得した状態の採用条件、WebSocketによる更新、ETagによる再検証を維持してください。画面を途中で破棄した場合は応答本文の読み込みも中断し、その応答を次の取得に使い回しません。

公開画面と会場画面では読み込み中にシステムフォントで短い案内を表示します。10秒経っても準備できない場合は通信エラーと「再読み込み」ボタンを表示します。

### 管理画面

各ページを個別に遅延読み込みし、番号入力の初回表示では景品一覧と新規登録ページを読み込みません。景品の作成・編集ではクライアント内で型付きオブジェクトを渡し、画像をアップロードするHTTPリクエストにだけmultipartを使います。Tailwindの設定は[`src/styles/admin/globals.css`](../src/styles/admin/globals.css)にあります。

景品の更新に失敗した場合、`PrizeResult`は最新の状態を1回だけ取得し直します。取得にも失敗したら再読み込みを案内し、失敗した更新は自動で再送しません。並び替えにはMotionの`domMax`のレイアウト機能を使い、動きを減らす設定とキーボード操作に対応します。
