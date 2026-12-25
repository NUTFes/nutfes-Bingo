# nutfes-Bingo

技大祭のビンゴ大会で使うWebアプリです。参加者は手元のスマートフォンで抽選番号や景品の当選状況をリアルタイムに確認できます。

## 制作背景

以前は抽選番号をホワイトボードに書いていました。会場の後方からは数字が見えにくく、板書を担当する人も必要でした。

今は管理画面に抽選番号を入力すると、参加者のスマートフォンと会場の大型ディスプレイにその番号が表示されます。

## 技術構成

画面はReactとTypeScriptで作り、Viteでビルドします。公開ページはCloudflare Workers Static Assetsから配信し、番号や景品の更新はCloudflare WorkersのAPIで受け付けます。

各端末で同じ抽選結果を確認できるように、1つのDurable Object（`GameState`）で抽選番号と景品の当選状況を管理し、変更をWebSocketで配信します。景品画像はCloudflare R2に保存します。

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
- [ローカル開発・テスト・性能計測](docs/development.md)
- [Cloudflare本番運用・イベント準備・障害対応](docs/cloudflare-operations.md)
