# ローカル開発と動作確認

[READMEの手順](../README.md)で開発環境を起動します。依存関係の変更方法と、変更内容に応じて必要なチェックは[AGENTS.md](../AGENTS.md)を参照してください。

## 開発中の画面とビルド結果を確認する

`mise run cloudflare:dev`はソースをDockerコンテナにマウントし、ViteのHMRで変更を画面に反映します。WSLなどでファイルの変更を検知できない場合は、次のコマンドで起動してください。

```bash
VITE_USE_POLLING=true mise run cloudflare:dev
```

ビルド後の画面を確認するには、開発サーバーを止めてから`mise run cloudflare:preview`を実行します。Wranglerがビルド済みのクライアントとWorkerを配信します。URLは開発時と同じ`http://localhost:8787`です。

ローカルではCloudflareのTurnstileテスト用キーとシークレットを使います。管理・会場画面の認証を省略できるのも、Turnstileのテストモードを使えるのもループバック接続に限ります。

## Workerとビルド結果を検査する

`pnpm test`はWorkers VitestでWorker、SQLite Durable Objects、R2、WebSocket、Access、Turnstileの動作を検査します。ブラウザのE2Eテストは未導入です。実端末での確認項目は[本番運用の手順](cloudflare-operations.md#手動ux-rehearsal)にあります。

`mise run cloudflare:build`はDockerでクライアントとWorkerをビルドし、`dist/client/`と`dist/worker/`に同時に出力します。

`mise run cloudflare:check`ではビルドに加え、バインディングの型が最新かどうか、Wranglerのドライラン結果、Freeプランのバンドルサイズ上限、Workerの起動時間を確認します。ドライランにはビルド時に生成した`dist/worker/wrangler.json`を使います。
