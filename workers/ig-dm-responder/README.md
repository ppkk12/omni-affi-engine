# ig-dm-responder

Instagramの投稿に「議事録」のような決めた言葉がコメントされると、その案件のリンクをDMで自動送信する Cloudflare Worker です。無料プランで動きます。投稿エンジンとは独立していて、使わなくても投稿には影響しません。

```
コメント → Webhook（署名を検証）→ キーワード判定 → 送信待ちに記録 → Instagram Private Replies API
              └ 審査前は10分おきの確認で代用                └ 重複・上限・停止をここで管理
```

## 先に知っておくこと: Metaの審査

`comments` の Webhook を受け取るには、Meta の **Advanced Access（アプリ審査とビジネス認証）** が必要です。個人では認証に時間がかかったり、通らなかったりすることがあります。

審査前は `POLL_COMMENTS` を `"true"` にすると、10分おきに自分の投稿のコメントを確認して返信します。ただし Meta は「Advanced Access がないと一部の機能が動かないことがある」としています。**アプリに登録していない別のアカウントからコメントし、DMが届くことを必ず確認してください。** 届かなければ、審査が通るまでコメント誘導は使えません。

## 設定

以下はこのフォルダで実行します。

1. 依存パッケージを入れ、Cloudflare にログインする
   ```powershell
   npm ci
   ```
   ```powershell
   npx wrangler login
   ```
2. Instagram のトークンに、権限 `instagram_business_basic`・`instagram_business_manage_comments`・`instagram_business_manage_messages` を付けて生成する
3. `config/offers.json` の案件に `"commentDm": { "keyword": "議事録" }` を足し、プロジェクトのルートでキーワード表を作る
   ```powershell
   npm run dm:keywords
   ```
4. KV を作り、キーワード表を登録する（2行目は案件を変えるたびに実行）
   ```powershell
   npx wrangler kv namespace create KEYWORDS --binding KEYWORDS --update-config
   ```
   ```powershell
   npx wrangler kv key put keywords --binding KEYWORDS --path keywords.json --remote
   ```
5. 公開する
   ```powershell
   npx wrangler deploy
   ```
6. 秘密の値を登録する。1つずつ、聞かれたら値を貼り付ける

   | 名前 | 値 |
   | --- | --- |
   | `IG_USER_ID` | 投稿エンジンと同じID |
   | `IG_ACCESS_TOKEN` | 手順2のトークン。以後はWorkerが自動で延長する |
   | `IG_APP_SECRET` | アプリのシークレット。Meta アプリと Instagram アプリで別の値なら、カンマ区切りで両方 |
   | `WEBHOOK_VERIFY_TOKEN` | 自分で決めた長いランダムな文字列 |
   | `DISCORD_WEBHOOK_URL` | 任意。止まったときに通知する |

   ```powershell
   npx wrangler secret put IG_ACCESS_TOKEN
   ```
7. Meta のアプリ画面で、Instagram の Webhook に `https://<公開されたURL>/webhook` と `WEBHOOK_VERIFY_TOKEN` を登録し、`comments` を購読する。アプリは公開状態にする
8. アカウント側の購読を有効にする
   ```powershell
   $t = Read-Host "IG_ACCESS_TOKEN"; $id = Read-Host "IG_USER_ID"; Invoke-RestMethod -Method Post "https://graph.instagram.com/v27.0/$id/subscribed_apps?subscribed_fields=comments" -Headers @{Authorization="Bearer $t"}
   ```
9. 別のアカウントからコメントしてDMが届いたら、GitHub の Variables に `COMMENT_DM=true` を登録する。ここで初めて、投稿の誘導が「コメントで送ります」に変わる

うまく動かないときは `npm run tail` でログを見られます。

## 動作

| 場面 | 動き |
| --- | --- |
| 同じ通知の再送・同時の受信 | 1通だけ送る |
| 同じ人が同じ案件に何度もコメント | 30日間は再送しない（`REPEAT_DAYS`） |
| 1時間に200通を超えた | 残りは待たせ、空いたら送る（`HOURLY_LIMIT`。Metaの上限は750通） |
| レート制限 | 全体を1時間止めて自動で再開 |
| 規約による一時ブロック (#368) | 24時間止めて自動で再開 |
| トークン切れ・権限不足 | 止まる。`IG_ACCESS_TOKEN` を更新すると、待っていた分から再開 |
| 5件続けて失敗 | 1時間止める |
| コメントから6.5日を過ぎた | 送らない（Metaの期限は7日） |

相手がフォロワーでない場合、DMは「リクエスト」に入ります。保存するのはコメントIDと相手のIDだけで、コメントの本文は残しません。記録は30日後に消えます。

## テスト

```powershell
npm test
```

実際の Workers ランタイムを手元で起動し、Instagram と Discord は模倣します。フォルダのパスが長いWindows環境で `spawn ... ENOENT` になる場合は、短いパスに置いてください。
