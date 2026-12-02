# connect - ChatApp

`connect` は、気軽に会話や相談ができる場所を目指して開発している、会員登録制のチャットアプリケーションです。

フレンドとのダイレクトメッセージ、話題別のランダムマッチング、サーバー形式のグループチャットを一つの画面から利用できます。

## 開発の入口

- 作業時のルールと参照先：[AGENTS.md](AGENTS.md)
- 検証・Skill適用・DB操作の手順：[docs/agent-workflow.md](docs/agent-workflow.md)
- 現行UIの設計：[design.md](design.md)
- 監査の記録：[docs/agent-instructions-audit.md](docs/agent-instructions-audit.md)

`npm run dev`は起動前にDBへmigrationを適用します。接続先を確認してから実行してください。

### Node.js

Node.js 24.22.3以上の24.xを使用してください。最低バージョンは[2026年11月11日のセキュリティリリース](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases)を含みます。
バージョンの指定は`package.json`の`engines.node`と`.nvmrc`にあります。nvmを使う場合は`nvm install`、`nvm use`で切り替えてください。nvm-windowsでは`nvm install 24.22.3`、`nvm use 24.22.3`を実行します。

開発環境とデプロイ先のNode.js本体を更新し、`node --version`を確認してから`npm ci`と`npm run build`を実行してください。稼働中のアプリは更新後のNode.jsで再起動してください。

## 高負荷時の構成

複数のNext.jsプロセスをロードバランサーの背後で動かし、PostgreSQLとCore NATSを共有できます。送信APIはメッセージをPostgreSQLに確定してから、本文を含まない変更通知をNATSに発行します。各プロセスは接続中のユーザーとその所属サーバーだけを購読し、同じ宛先へのSSE接続には受信したフレームを共有します。送信APIと受信先のSSEは別々のインスタンスに振り分けられます。

- 全インスタンスに同じDB、`AUTH_SECRET`、`CHAT_NATS_SERVERS`（カンマ区切りの接続先）を設定します。本番では環境専用のNATSアカウントと認証トークンを用い、`CHAT_NATS_TOKEN`と`CHAT_NATS_TLS=true`を設定します。購読・発行を許可する対象はアプリの `connect.chat.>` です。設定例は[.env.example](.env.example)にあります。
- `CHAT_NATS_SERVERS`を省略した環境は既存のPostgreSQLイベントテーブルを使用します。二つの配信方式は相互転送しないため、切り替え時は新しい構成で全台を用意し、トラフィックを切り替えて旧SSE接続をドレインします。
- SSE対応のプロキシでレスポンスのバッファリングを無効にします。接続の維持・権限確認は通常15秒間隔です。各ノードは接続ユーザーを最大256人ずつ照合し、セッション失効・所属変更時は切断します。読み取りが遅くアプリ内の送信待ちが64 KiBを超える接続も切断し、ブラウザの再接続時に現在の状態を取得します。
- NATSの通知は一時的なため、再接続時と接続中の定期照合（約2〜3分）にDBから会話・未読を再取得します。入力中表示は期限で消えます。メッセージ送信の再試行には既存のクライアントIDによる重複防止を使います。[Core NATSの配信仕様](https://docs.nats.io/learn/core-nats/publish-subscribe)
- 台数を増やす際は、全プロセスのPrisma接続プールの合計がPostgreSQLの接続枠に収まるよう `DATABASE_URL` の `connection_limit` を割り当てます。運用容量は同時SSE接続数、投稿から受信までのp95/p99、DBの接続待ち・書き込み量、再接続率を見て決めます。

### 配信負荷の再現

使い捨てのローカルPostgreSQLにmigrationを適用し、ローカルのNATS（例 `nats-server -a 127.0.0.1 -p 4222`）を起動します。共通の `DATABASE_URL`、テスト用 `AUTH_SECRET`、`CHAT_NATS_SERVERS=127.0.0.1:4222` でビルドし、同じ設定で `npm start -- -p 33111` と `npm start -- -p 33112` を別々に起動します。テスト用アプリが使う `AUTH_URL` は各プロセスのローカルHTTPオリジンに合わせます。

同じDBと認証設定を渡したPowerShellで次を実行します。引数は1ルームの参加人数、1ルームの投稿数、ルーム数です。

```powershell
$env:CHAT_BENCH_WRITER = "http://127.0.0.1:33111"
$env:CHAT_BENCH_READER = "http://127.0.0.1:33112"
$env:CHAT_BENCH_DISPOSABLE = "yes"
node scripts/bench-chat.mjs 200 200 10
```

試験は専用ユーザーとルームを作成し、認証付きの投稿APIから別プロセスのSSEへ通知します。期待した全件の受信、重複、他ルーム・非参加者への配信、DBの保存件数を検査し、送信開始からSSE受信までのp95を出力します。終了時に試験用のユーザーとルームを削除します。

ローカル実測では、Windows上でNext.jsの本番ビルド2プロセス、PostgreSQL 17、NATS 2.15.3を使用しました。`node scripts/bench-chat.mjs 200 2000 10` で2,001接続（各ルーム200人、非参加者1人）を開き、20,000投稿・4,000,000通知を57.6秒で処理しました。投稿APIの呼び出し開始からSSE受信までのp95は199msで、欠落・重複・誤配信はいずれも0件でした。計測区間は接続確立後で、ブラウザの履歴再取得と画面描画は計測外です。

この試験で測るのは投稿とライブ配信です。現行のサーバー参加上限は250人で、履歴・添付・レート制限は共有PostgreSQLを使います。単一DBの書き込みが限界になる規模では、会話ID単位で履歴と既読を分割し、添付本体をオブジェクトストレージに移す設計が別途必要です。

## 制作背景

このアプリケーションは、日本での若年層の自殺率が高いことに注目し、気軽に相談できる環境を作りたいという思いから作成しました。

## 主な機能

### 認証

- メールアドレスとパスワードによる登録・ログイン
- 確認メールの送信、再送、メールアドレス認証
- Discord OAuth
- パスワードのハッシュ化と認証処理のレート制限
- 未認証ユーザーのページアクセス制限

### フレンド・ブロック

- ユーザーIDによるフレンド申請
- 申請の承認、見送り、取り消し
- フレンド解除
- 申請通知、承認通知、未読通知の管理
- ユーザーのブロック・解除
- ブロックした相手との申請、マッチング、チャットの制限

### マッチング・ダイレクトメッセージ

- 「雑談」「ゲーム」「悩み事」から話題を選ぶランダムマッチング
- マッチング待機のキャンセル
- フレンドとの1対1チャット
- Server-Sent Events（SSE）によるメッセージと入力状態のリアルタイム更新
- メッセージの編集・削除
- 未読件数と既読状態の管理

### サーバー・グループチャット

- サーバーの作成、編集、削除、退出
- サーバー名、説明、アイコンの設定
- 招待リンクの発行、再発行、リンクからの参加
- テキストチャンネルの作成、編集、削除
- チャンネルごとのメッセージ送信、編集、削除、ピン留め
- サーバーメッセージと未読件数のリアルタイム更新
- メンバー一覧、メンバーの退出処理、所有権の移譲
- サーバーごとのニックネームと自己紹介の設定
- 所有者・メンバーに応じた権限制御

### プロフィール

- 表示名、アイコン、自己紹介、ステータスメッセージの設定
- オンライン、離席中、取り込み中、非表示のプレゼンス設定
- フレンドまたは同じサーバーに参加しているユーザーのプロフィール表示

## 使用技術

- Next.js 15 / React 19 / TypeScript
- Tailwind CSS 4 / shadcn / Radix UI / Lucide React
- tRPC / TanStack Query / Zod
- Auth.js（NextAuth.js）/ bcryptjs / Nodemailer
- Prisma / PostgreSQL
- Server-Sent Events（SSE）
- Node.js Test Runner / Playwright
- Docker / Mailpit

## ディレクトリ構成

```text
chat-app/
├── e2e/                 # Playwright E2Eテスト
├── prisma/              # Prismaスキーマとマイグレーション
├── public/              # 静的ファイル
├── src/
│   ├── app/             # App RouterのページとRoute Handler
│   ├── components/      # 共通UI
│   ├── features/        # auth、chat、friend、group、moderation、notification、profile、server
│   ├── lib/             # 共通処理
│   ├── server/          # DB、tRPC、SSE、レート制限
│   ├── styles/          # グローバルスタイル
│   └── trpc/            # tRPCクライアント設定
├── docker-compose.yml   # Mailpit
└── package.json
```
