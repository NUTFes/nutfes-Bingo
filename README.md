# nutfes-Bingo

技大祭で使うビンゴアプリです。Cloudflare上で動作し、抽選番号を公開画面と会場画面にリアルタイムで表示します。

## ローカルで起動する

miseとDocker Engineを用意し、リポジトリのルートで次のコマンドを実行します。Node `26.2.0`とpnpm `11.2.2`はmiseでインストールします。

```bash
mise trust
mise install
mise run install
mise run cloudflare:dev
```

起動したら [http://localhost:8787](http://localhost:8787) を開きます。

## 関連文書

- [開発時のルールと必須チェック](AGENTS.md)
- [ローカル開発と動作確認](docs/development.md)
- [Cloudflare本番運用・イベント準備・障害対応](docs/cloudflare-operations.md)
