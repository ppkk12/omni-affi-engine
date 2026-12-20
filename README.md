# omni-affi-engine

「AIツール × デジタル節約術」のアカウント向けに、**Instagramカルーセル（5〜7枚）** と **縦型ショート動画（30〜45秒）** を作り、毎日 **7:30 に Instagramカルーセル**、**19:30 に Instagram Reels と YouTube Shorts** へ投稿します。GitHub Actions だけで動くので、サーバー代はかかりません。

```
案件 + トレンド → 切り口 → フック5案 → 台本 → 検閲(85点未満は書き直し)
  → 実画面の撮影 → 画像・音声・動画 → GitHub Pages に一時公開 → 承認 or 自動 → 投稿
  → 48〜72時間後に反応を測定 → 上位3件を次の台本のお手本に、勝ちネタは続編を優先して作成
```

## まず手元で見る（APIキー不要）

Node.js 22以上、Python 3.10以上、FFmpeg が必要です。

```powershell
npm ci
```
```powershell
npx playwright install --only-shell chromium
```
```powershell
pip install -r requirements.txt
```
```powershell
npm run preview
```

`out/preview-saving/` に集客系の見本ができます。`npm run preview ai` では、広告表示の付いた収益系の見本ができます。

## 公開までのチェックリスト

上から順に進めてください。最初は `CHANNELS` を設定の済んだ投稿先だけにしておくと、1つずつ試せます。

### 1. GitHub
- [ ] **公開リポジトリ**を作って push する（無料プランの GitHub Pages は公開リポジトリだけが対象。Actions も公開なら無制限）
- [ ] このフォルダで `git init -b main` からコミットと push まで済ませたあと、空の `gh-pages` ブランチを作る
  ```powershell
  git switch --orphan gh-pages; git commit --allow-empty -m init; git push origin gh-pages; git switch main
  ```
- [ ] Settings → Pages → Source を「Deploy from a branch」、`gh-pages` / `(root)` にする
- [ ] Settings → Actions → General → Workflow permissions を「Read and write」にする

### 2. Gemini
- [ ] [Google AI Studio](https://aistudio.google.com/apikey) でAPIキーを作る → `GEMINI_API_KEY`
- [ ] 請求先を設定していないプロジェクトで作る（請求を有効にすると従量課金になります）

### 3. Discord
- [ ] 通知用チャンネルの設定 → 連携サービス → ウェブフックを作成 → URLを `DISCORD_WEBHOOK_URL`

> Windowsでは `pwsh -File scripts/copy-keys.ps1` を動かしておくと、Google・Gemini・Discordのキーをブラウザでコピーするだけで `.env` に保存されます。Instagramのトークンは `-Instagram` を付けます。

### 4. Instagram
- [ ] アカウントを**プロアカウント**（ビジネスかクリエイター）に切り替える
- [ ] [Meta for Developers](https://developers.facebook.com/apps/) でアプリを作り、ユースケース「Instagramでメッセージとコンテンツを管理」を選ぶ
- [ ] 同じ画面の「API setup with Unified login」で、ビジネスポートフォリオをリンクし、自分のアカウントをInstagramテスターとして追加する。招待はInstagramの「アプリのウェブサイトへのアクセス許可」で承認する
- [ ] 権限 `instagram_basic` / `instagram_content_publish` / `instagram_manage_insights` でトークンを生成 → `IG_ACCESS_TOKEN`
- [ ] `npm run instagram:id` で `IG_USER_ID` を `.env` に書き込む
- [ ] トークンの期限はMetaの設定で決まる。切れると投稿が止まってDiscordに通知が届くので、生成し直して差し替える
- [ ] 以前の「Instagram login」方式（`IG` で始まるトークン）もそのまま使える。こちらは**60日で失効**します。自動延長するには、このリポジトリだけを対象に「Secrets: Read and write」を付けた [fine-grained PAT](https://github.com/settings/personal-access-tokens/new) を `GH_SECRETS_PAT` に登録する

### 5. YouTube
- [ ] [Google Cloud](https://console.cloud.google.com/) でプロジェクトを作り、「YouTube Data API v3」を有効にする
- [ ] OAuth同意画面を作り、公開ステータスを**「本番環境」**にする（「テスト」のままだとトークンが7日で失効します）
- [ ] 認証情報 → OAuthクライアントID →「デスクトップアプリ」→ `YT_CLIENT_ID` / `YT_CLIENT_SECRET`
- [ ] 2つの値を `.env` に書いて `npm run youtube:auth` （`YT_REFRESH_TOKEN` は自動で保存される）

### 6. 案件
- [ ] 提携前でも、`config/offers.json` に入っている無料ネタ9件だけで投稿を始められる
- [ ] 提携できたら `{"offers": [...]}` の形で案件を書き、Secret の `OFFERS_JSON` に登録する。**単価とリンクは公開ファイルに書かない**。書き方は `ai-minutes-sample` と同じで、`status` を `"active"` にする
- [ ] `facts` に**公式ページで確認した数値だけ**を書き、`factsCheckedAt` を確認日にする。ここにない数値は台本に出せません
- [ ] 公式ページの実画面を入れたい案件には `previewUrl` を書く。**画面の転載がASPや広告主の規約で認められているか、先に確認する**
- [ ] プロフィールのリンク先ページに、`profileLinkId` と同じ番号で案件を並べる

### 7. コメントでリンクを送る（任意）
- [ ] `workers/ig-dm-responder/README.md` の手順でWorkerを公開する。Metaのアプリ審査が必要になるので、投稿が安定してからで構いません

### 8. 登録と確認
- [ ] Settings → Secrets and variables → Actions で、認証情報を **Secrets**、`MODE`・`CHANNELS`・`BRAND_NAME` を **Variables** に登録（一覧は `.env.example`）。`.env` から一括で登録するなら `npm run github:secrets <所有者/リポジトリ>`（一覧の項目だけを送る）
- [ ] 手元の `.env` にも書き、`npm run doctor` がすべて `OK` になるか確認
- [ ] Actions → autopilot → Run workflow を `dry` で実行し、生成物をダウンロードして確認
- [ ] `MODE=approval` のまま1〜2週間運用し、問題がなければ `autopilot` に切り替える

楽天のセール情報も使う場合は、[楽天ウェブサービス](https://webservice.rakuten.co.jp/)の `RAKUTEN_APPLICATION_ID`・`RAKUTEN_ACCESS_KEY` と、アプリに登録したサイトURL `RAKUTEN_REFERER` を設定します。なくても動きます。

## 投稿の内容と配分

| 役割 | 割合 | 使うネタ | 広告表示 |
| --- | --- | --- | --- |
| 集客 | 7割 | `affiliateUrl` のないネタ（無料ツール・時短・損得の計算） | なし。リンク誘導もしない |
| 収益 | 3割 | `affiliateUrl` のある提携案件 | 画像・動画・本文・YouTubeの申告すべてに付く |

直近10本で3割になるように選び、収益系のあいだには集客系を2本以上はさみます。案件が未登録のあいだは集客系だけを投稿します。

台本は結論から書き、登録した `demerits` のどれかが画像と動画の両方に入っていないと不合格になります。使った経験があるような書き方は、`experienceNotes` に実際の使用メモがある案件でしか通りません。

定期実行は43分前に始まり、作り終えてから時刻まで待って投稿します。承認モードでは7時前後と19時前後に通知が届き、時刻より前に承認すれば時刻ちょうどに、過ぎていればすぐに投稿します。

無料ネタの料金や上限は変わります。`factsCheckedAt` から90日たつと自動で使われなくなるので、公式ページで確認して日付を更新してください。

## 伸びた投稿から学ぶ仕組み

毎日1回、公開から48時間たった投稿の反応を測り、`data/metrics.json` に記録します。

- **スコア**は自分の平均を100とした相対値です。保存を最も重く見て（いいねの5倍）、シェア・コメントが続きます。表示が少ない投稿は、偶然の高得点を避けるため平均側に寄せます。
- **お手本**: 平均以上の上位3件から、フック・切り口・構成を取り出してプロンプトに入れます。3件たまるまでは動きません。まねるのは型だけで、商品や数値は流用させません。
- **勝ちネタ**: スコア200以上（平均の2倍）で、比較編・デメリット検証編・つまずき編を `data/queue.json` に積み、次回から優先して作ります。5件たまるまでは判定しません。同じネタの続編は1日以上空け、30日で期限切れになります。

測れるのは反応までです。**成約数はASPの管理画面にしかない**ので、成約の多い案件は `payoutYen` や `status` で人が調整してください。

## 日々の操作

| やりたいこと | 方法 |
| --- | --- |
| 承認・却下 | Discord の通知にある承認ページで、IDを入れて実行 |
| TikTokに投稿 | 通知のURLをスマホで開き「TikTokに送る」。**ブランドコンテンツの開示をオン**にする |
| 緊急停止からの再開 | 原因を直し、publish ワークフローを `resume` で実行 |
| 投稿時刻の変更 | `src/types.ts` の `SLOTS` と、`.github/workflows/autopilot.yml` の cron（43分前をUTCで。2か所） |
| 収集元の変更 | `config/sources.json` |
| 実画面の見え方を試す | `npm run preview ai -- --url https://...` |
| すぐに反応を測る | maintenance ワークフローを手動で実行 |
| BGMの追加 | `assets/bgm/` に商用利用できる音源を置く |

## 安全のための動作

- **緊急停止**: 429・403・トークン失効が起きると、その場で止まって Discord に通知します。429は24時間後に自動で再開し、それ以外は `resume` するまで止まります。例外はGeminiで、毎分の上限なら1回だけ待ち、それでもだめなら予備モデルを試してから止まります。トレンド取得元のエラーでは止めません。
- **二重投稿の防止**: 投稿先ごとに結果を記録します。投稿されたか不明なものは再送せず、確認を求めます。
- **実画面の撮影**: Cookieバナーやポップアップは同意を押さずに隠します。ページが開けない、ボット対策で止められた、真っ白だった場合は、回避せずに従来のスライドで作ります。枠の中にはドメインと撮影日が入ります。
- **音声の予備**: `edge-tts` が3回失敗すると、別の声、さらに通信不要の Open JTalk へ自動で切り替えて通知します。Open JTalk を使った投稿には、利用条件のクレジットが本文に入ります。
- **広告表示**: 提携リンクのある案件には、本文の冒頭の「【PR】」、`#PR`、画像と動画の「PR」表示を、AIに任せずコードで付けます。
- **検閲**: 定型文・誇大表現・薬機法の表現・根拠のない数値・裏付けのない体験談は、AIの校閲とは別に機械でも判定します。体験談は `experienceNotes` に実際の使用メモを書いた案件だけで使えます。
- **古い情報**: `factsCheckedAt` から90日を過ぎた案件は使いません。

検閲は法令への適合を保証するものではありません。美容・健康・金融の案件は、承認モードで人が確認してください。

## 知っておくこと

- `edge-tts` は Microsoft Edge の読み上げ機能を使う非公式ツールです。商用利用の可否は明示されていません。気になる場合は `TTS_PROVIDERS=openjtalk` で避けられますが、声は機械的になります。
- Gemini の無料枠では、送った内容が Google の製品改善に使われます。報酬単価とアフィリエイトURLは送っていません。
- 承認前の下書きも、URLを知っていれば誰でも見られます（Pagesは公開のため）。
- `gh-pages` は毎回1コミットに作り直します（強制プッシュ）。このブランチには他のものを置かないでください。
- GitHub Actions と Pages には、用途についての規約があります。投稿数を大きく増やす前に確認してください。
- Shorts の説明欄のURLはタップできません。誘導はプロフィールのリンクが中心になります。

## 開発

```powershell
npm test
```

`E2E=1` を付けると、実際の音声合成・描画・動画合成を含む通しテストも実行します（外部APIは模倣）。

```
config/      案件・収集元・見本          src/collectors/  ネタ集めと選定
workers/     コメント→DMのWorker（独立） src/analytics/   反応の測定・お手本・続編
templates/   スライドのCSS               src/generator/   フック・台本・検閲
scripts/     音声合成・状態の保存        src/media/       画像・動画・公開
data/        履歴・反応・続編・停止状態  src/posters/     各SNS・Discord・緊急停止
```
