---
name: ranking-tweet
description: Use this skill when the user wants to generate (and optionally post) a RP ranking update tweet for the plo-game project (BabyPLO). Triggered by `/ranking-tweet`. Runs the rank-points-ranking script with `--diff` to compare the latest completed tournament against the previous standings, drafts a Japanese tweet highlighting position movements in the BabyPLO style, renders the TOP 30 ranking image, and—after explicit user confirmation—can post the tweet with the image to the official account via post-tweet.ts.
---

# Ranking Tweet

plo-game の RP ランキング変動ツイート下書きを作るスキル。**直近の完了トナメ前後**の順位を比較し、大きく動いたプレイヤーや新規ランクインを日本語ツイートにまとめる。

## 入力

- 引数なし → 直近で `COMPLETED` になったトナメ前後の差分を対象にする
- `seasonConfig.ts` の `CURRENT_SEASON.start` 以降に完了したトナメが無い間（エキシビジョン期間など）は、投稿せずにその旨を報告して終了する
- 引数は今のところ取らない（欲しくなったら `--tournament` 指定を足す）

## Workflow

### Step 1: データ取得

プロジェクトルートから以下を実行する。**接続URLは手で書かない。** スクリプトは `server/.env` の `DATABASE_PROD_PUBLIC_URL` を自動で読む。

```bash
cd server && npx tsx scripts/rank-points-ranking.ts --prod --diff
```

stdout に JSON が出る（`--diff` モードでは `dotenv` のログは抑制済み）。主要フィールド:

- `latestTournament.name` / `completedAt` / `entries` — 差分のベースになった最新トナメ
- `totals.currentRankedUsers` / `previousRankedUsers` — ランキング人数の変化
- `top[]` — 最新ランキングの TOP N（既定 30）。各要素:
  - `position`, `name`, `totalRp`, `rpGained` (前回からの差)
  - `previousPosition` (`null` なら前回圏外), `positionDelta` (正でランクアップ)
  - `isNewToTop` — TOP N に**今回**入った人を示す
- `participants[]` — 最新トナメに**参加した人**の変動（RP 獲得降順）。RP 獲得 0 の人も含む。

### Step 2: 見どころを抽出

`participants` と `top` から、ツイートで強調すべき動きを拾う:

- **新 TOP 10 ランクイン**: `top` で `position <= 10` かつ `isNewToTop === true` の人
- **大ジャンプ**: `participants` で `positionDelta >= 5` の人（TOP 圏内に近いほど印象が強い）
- **上位の躍進**: `top[0..2]` で `positionDelta > 0` のランクアップ（※ランクダウン側は取り上げない）
- **連覇・キープ**: `top[0]` の `positionDelta === 0` で、かつ `rpGained > 0`（＝1位が今日も勝って優勝確定感）
- **ランキング人数の増加**: `currentRankedUsers - previousRankedUsers` が 1 以上なら **デビュー勢**が出た

見どころは**1〜2 個に絞る**のが読みやすい。全員のΔ表を並べるのは避ける。

### Step 3: ランキング画像の生成

ツイート下書きと一緒に、TOP 30 のランキング表画像も生成する。`--image=<path>` を渡すと内部で `render-rp-ranking.py`（PIL 使用）が呼ばれて PNG を出力する。

```bash
cd server && npx tsx scripts/rank-points-ranking.ts --prod --top=30 --image=/tmp/rp-ranking.png
```

- 出力先は `/tmp/rp-ranking.png` 固定でよい（毎回上書き）
- 生成後、Read ツールでパスを開いてユーザーに見せる（`/tmp/rp-ranking.png`）
- 画像は cream/forest テーマで、優勝列はゴールド強調・1〜3位はメダル丸表示
- **生成直後にクリップボードへ PNG をコピーする**（X の投稿欄に Cmd+V で貼れるように）:

  ```bash
  osascript -e 'set the clipboard to (read (POSIX file "/tmp/rp-ranking.png") as «class PNGf»)'
  ```

  macOS 専用。コピー完了後、ユーザーに一言「クリップボードにコピー済み」と伝える。

### Step 4: ツイート下書き生成

**フォーマット骨格（案）:**

```
【シーズン<N> RPランキング更新】<トナメ名>終了後

1位 <name1>（<totalRp> / <マーカー>）
2位 <name2>（<totalRp> / <マーカー>）
3位 <name3>（<totalRp> / <マーカー>）

今回の目玉:
<1〜2 行のコメント>

シーズン<N>は <M/D>（<曜日>）まで。

#BabyPLO
```

**シーズン表記は必須。** タイトルの冒頭に必ず現行シーズン番号（例:「シーズン2」）を入れる。複数シーズン制を前提にしたランキングなので、どの期間の集計かを明示する。番号をスキル本文にハードコードせず、次のいずれかで**毎回確認**する:

- Step 3 で生成したランキング画像のタイトル（現行シーズン名が入っている）
- `server/src/modules/season/seasonConfig.ts` の `CURRENT_SEASON`（シーズン定義の単一の真実の源泉）

**シーズン終了日も必ず本文に入れる。** 「あと何日で締まるか」が伝わるとラストスパートの動機になるため、ハッシュタグの直前に 1 行で締切を書く。日付は `CURRENT_SEASON.end`（`seasonConfig.ts`）を唯一の根拠にする（画像のサブタイトルには終了日が入っていない場合がある）。曜日はハードコードせず、終了日から計算して添える。残りが少ないときは「ラスト<日数>日」のように緊張感を足してもよい。

マーカーは以下の凡例を使う（本文に説明は入れない、直感で伝わる範囲で）:

- `↑N` — N ランクアップ
- `--` — 同順位キープ
- `NEW` — 前回圏外から TOP N に入った

**ネガティブ表記は出さない。** 順位ダウン（`↓N`）は**表記しない**。ランクダウンしたプレイヤーは順位・名前・RP のみ載せ、マーカーは省略する。「今回の目玉」にもランクダウンや脱落は選ばない（上昇・キープ・新規ランクイン・大幅RP獲得のみを取り上げる）。BabyPLO のツイートはお祝いトーンで統一する。

**生成ルール:**

- 対象の TOP は基本 3 位まで。4〜5 位に劇的な動きがあれば 5 位まで伸ばす
- 「今回の目玉」は最も絵になる動きを 1 本だけ選ぶ。例:
  - 「ふちがち さんが 23位 → 9位 に急浮上して一気に TOP 10 入り」
  - 「IOwOI9 さんが 3位 → 2位 に上昇、トップ争いが一段加速」
  - 「1位のゆたちん さんは今日も勝ってリードを広げる展開」
- **順位行（1位〜5位の行）には絵文字を一切付けない**（🏆・🥇 などのメダル系も不可）。行頭は「1位 」から始め、2位以下もインデントせず揃える
- 絵文字は「今回の目玉」のコメントに使うとしても 1 個まで。ダラダラ付けない
- ハッシュタグは `#BabyPLO` のみ
- `name` はマスク済みの前提なので加工しない

**出力形式:** 下書きをコードブロックでそのまま提示する。その後に、採用した観察（どの動きを目玉にしたか）を 1〜2 行で補足し、**別案の目玉コメント**を 2 案ほど添える。

### Step 5: 投稿（画像付き）

下書きを提示したら、**公式アカウントへの公開投稿は取り消せない**ため、必ず一度ユーザーに最終文面の確認を取る。承認を得てから以下を実行する。

1. 確定した本文を **`/tmp/ranking-tweet.txt`** に書き出す（Write ツール）。本文をコマンドラインに載せないため、必ずファイル経由で渡す。画像は Step 3 で生成済みの `/tmp/rp-ranking.png` を使う。
2. まずドライランで内容と文字数を確認する:

   ```bash
   cd server && npx tsx scripts/post-tweet.ts --text-file=/tmp/ranking-tweet.txt --image=/tmp/rp-ranking.png
   ```

3. 問題なければ `--confirm` を付けて実投稿する:

   ```bash
   cd server && npx tsx scripts/post-tweet.ts --text-file=/tmp/ranking-tweet.txt --image=/tmp/rp-ranking.png --confirm
   ```

- 投稿は汎用スクリプト `scripts/post-tweet.ts` を使う。本文は `--text-file`、画像は `--image` のファイルから読み、`server/.env` の `TWITTER_POST_*` で投稿する（本文・接続URL・トークンはコマンドラインに出さない）。
- `--confirm` が無いと投稿せずプレビューのみ（安全側の既定）。
- 投稿後、出力された tweetId と `https://x.com/i/status/<id>` をユーザーに伝える。
- ユーザーが「下書きだけでいい／自分で投稿する」と言った場合は Step 5 をスキップし、クリップボードコピー（Step 3）だけで完了とする。

### Step 6: 完了

- 下書き・本文ファイル（`/tmp/ranking-tweet.txt`）は一時ファイルなので保存管理は不要
- メモリ保存も不要（毎回異なる内容）
- RP 計算ルールはまだ **設計中** である点に触れない方が無難。ルールが確定するまでは「暫定ランキング」「試算」のニュアンスを含めておくと安全

## 参考: 望ましい出力例（架空・シーズン番号は現行のものに置き換える）

```
【シーズン<N> RPランキング更新】BabyPLO Holiday 4/19 終了後

1位 ゆたちん（766 / --）
2位 IOwOI9（703 / ↑1）
3位 da*****a（698 / ↓1）

今回の目玉:
ふちがち さんが 23位 → 9位 に急浮上、ノーリエントリー優勝で一気に TOP 10 入り🔥

シーズン<N>は 4/30（水）まで。

#BabyPLO
```

この下書きをベースに、ユーザーが手直しして使う想定。
