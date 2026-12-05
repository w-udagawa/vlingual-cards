# 学習ファネルの計測イベント

**この文書が学習ファネルのイベント仕様の正典。** 実装は
[src/lib/analytics.ts](../src/lib/analytics.ts)（送信の共通ラッパー）、
[src/lib/ga4.ts](../src/lib/ga4.ts)（GA4の初期化・送信）、
[src/App.tsx](../src/App.tsx)（発火箇所）。

背景・設計判断の元になった監査は
[vtuber-learning-clipper/docs/vlingual-system-audit-2026-09-06.md](../../vtuber-learning-clipper/docs/vlingual-system-audit-2026-09-06.md)
の P1-B（「動画から学習・復習への転換が測れない」）を参照。

## 送信先とプラン制約

同じイベントを **2つの送信先** に送る。どちらも `trackEvent()` 1回の呼び出しから出る
（片方が失敗・無効でももう片方には送られる）。

| 送信先 | 有効になる条件 |
|---|---|
| Vercel Web Analytics | 常に有効（`src/main.tsx` の `inject()` + `trackEvent()` 内の `track()`） |
| Google アナリティクス 4（GA4） | 環境変数 `VITE_GA_MEASUREMENT_ID` が設定されているときだけ。詳細は下の「GA4」節 |

### Vercel Web Analytics

- カスタムイベントは `@vercel/analytics` の `track()` を使う。
- **Hobbyプランでは記録されない**。`track()` 自体はエラーにならず呼べるが、
  Vercel側のEventsパネルには何も出ない。**Pro（$20/月〜）にすると同じコードのまま
  Events パネルに集計が出る**。オーナーの契約プランは本実装時点で未確認のため、
  コードはどちらのプランでも安全（Hobbyでは単に何も起きない）に作ってある。
- Pro のカスタムイベントは**1イベントにつきプロパティ最大2個**（Plus拡張で8個）。
  値は `string` / `number` / `boolean` / `null` のみ、ネストしたオブジェクトは不可。
  → `trackEvent()` が3個目以降のプロパティと非プリミティブな値を自動で落とす。

## イベント一覧

| イベント | 発火条件 | プロパティ（≤2個） | ガード |
|---|---|---|---|
| `deck_open` | 有効な動画デッキ（`showVideo`）を表示したとき | `video_id`, `entry_source`（`"link"` = `?video=`直リンク経由 / `"app"` = 動画一覧からのクリック） | 同一 `video_id` はセッション中1回のみ |
| `study_start` | そのスコープ（動画/キャスト全体/全動画/復習）での最初の評価ボタン押下 | `video_id`（動画スコープのみ。それ以外は`null`）, `session_mode`（`"video"` \| `"review"`） | 同一 `video_id` はセッション中1回のみ |
| `study_complete` | 評価によりキューが空になった（そのセットをやり切った）瞬間 | `video_id`, `session_mode` | 同一 `video_id` はセッション中1回のみ |
| `review_start` | 「今日の復習」スコープでの最初の評価ボタン押下 | `session_mode`（常に`"review"`） | セッション中1回のみ |
| `video_return` | 元動画へのリンクをクリックしたとき | `video_id`, `placement`（`"card"` = カード裏面のリンク / `"complete"` = セット完了画面の「もう一度見る」） | ガードなし（毎回送る） |

`study_complete` の `initial_size`（監査文書の提案）はプロパティ2個制限のため送らない。

**送らないもの**: 自由入力テキスト、単語ごとの詳細進捗（カードID・評価内容）、
進捗エクスポート/インポートのJSON。

## ガード（二重送信防止）

`src/lib/analytics.ts` の `trackEvent()` が、`deck_open` / `study_start` /
`study_complete` / `review_start` について「イベント名 + 1個目のプロパティ値
（`video_id` など）」をキーに `sessionStorage` へ一度だけ記録し、以後の同一キー
呼び出しは静かに無視する。これにより:

- Reactの再描画、StrictModeの二重effect実行、同一タブでのリロードをまたいでも
  同じデッキのイベントが二重送信されない。
- 2個目以降のプロパティ（`entry_source` / `session_mode`）が呼び出しごとに違っても、
  同じ `video_id` である限り「同じデッキ」として1回にまとめる。
- `video_return` はガード対象外（ユーザーが動画へ戻るたびに送りたいため）。
- タブを閉じる（`sessionStorage`が消える）か新しいタブで開けば、また1回だけ送れる。

**既知の制約**: `study_start` / `study_complete` の `video_id` は動画スコープ以外
（キャスト全体・全動画・復習）では `null` になり、ガードのキーもこの3スコープ間で
衝突しうる（例: 「全動画」学習の直後に「復習」を始めても`study_start`が送られない
ことがある）。主要なファネルは動画単位（`deck_open → study_start → study_complete`）
なので実害は小さいと判断し、対応は見送っている。`review_start` はこの衝突の影響を
受けない独立したガードキーを持つため、復習開始の計測自体は常に正しく行われる。

## GA4（Google アナリティクス 4）

### 有効化と環境変数

| 変数 | 値 | 備考 |
|---|---|---|
| `VITE_GA_MEASUREMENT_ID` | `G-XXXXXXXXXX`（GA4 の測定ID） | **未設定ならGA4は一切読み込まれない**（`gtag.js` も取得せず、送信も全て何もしない）。`G-` + 英大文字/数字の形式以外は未設定扱い |

- Vite の環境変数なので**ビルド時にバンドルへ埋め込まれる**。Vercel で設定・変更したら**再デプロイが必要**。
- 測定IDは公開されるID（ページのHTML/JSから誰でも見える）で、秘密情報ではない。
- ローカル開発（`npm run dev`）は未設定のままにしておけばGA4には何も送られない。試すときだけ
  `.env.local`（git管理外）に書く。
- `VITE_ANALYTICS_EVENTS=off` は **Vercel と GA4 の両方のカスタムイベント**を止める
  （ページビュー自体は止まらない: Vercel の `inject()` と GA4 の `page_view` は別系統）。

### 何が送られるか

- **ページビュー**: 初期化時の `config` で自動送信。
- **カスタムイベント**: 上の「イベント一覧」の5イベントを、Vercel と**同じ名前・同じプロパティ**で送る。
  プロパティの丸め（最大2個・プリミティブのみ）と二重送信ガードは共通のものを先に適用するので、
  Vercel に出ないものがGA4にだけ出る、またはその逆、にはならない。
  （GA4 自体は1イベント25個まで受けられるが、2つの送信先で数字を揃えるため2個のままにしている。）
- 送らないものは Vercel と同じ（自由入力・単語ごとの進捗・インポートJSON）。
- Google シグナル（`allow_google_signals`）と広告パーソナライズ（`allow_ad_personalization_signals`）は
  無効にして送る。広告用途がないため。

### YouTube からの流入（UTM）

**概要欄・固定コメントに貼るリンクに `utm_*` を付ける。** 例（動画IDは学習デッキの `?video=`）:

```
https://vlingual-cards.vercel.app/?video=<YouTube動画ID>&utm_source=youtube&utm_medium=video&utm_campaign=<クリップ名>&utm_content=description
```

| パラメータ | 推奨値 | 意味 |
|---|---|---|
| `utm_source` | `youtube` | 流入元 |
| `utm_medium` | `video` | GA4 の既定チャネルでは `video` を含む medium が **Organic Video** に分類される（`social` にすると Organic Social） |
| `utm_campaign` | クリップ名など（半角英数・`_` 推奨） | どの動画/クリップ経由か |
| `utm_content` | `description` / `pinned_comment` / `community` など | 貼った場所 |

- UTM なしでも `youtube.com` からの流入は参照元（referral）として見えるが、**どの動画・どの導線かは分からない**。
- GA4 での見方: レポート → 集客 → トラフィック獲得 → ディメンションを「セッションのキャンペーン」や
  「セッションの参照元/メディア」に変える。
- **なぜ初期化時にURLを固定しているか**: このアプリは `history.replaceState` で query を消す（無効な
  `?video=` を整える、ホームに戻る等）。`gtag.js` は非同期で読み込まれるため、何もしないと `utm_*` が
  消えた後のURLで `page_view` が送られ、流入元が `(direct)` になってしまう。`initGa4()` は React の
  描画より前（`main.tsx`）に呼び、その時点の `location.href` を `page_location` として明示的に渡す。
  実ブラウザで「`?video=` が無効 → アプリがURLをホームに戻す」場合でも、`page_view` のURLに
  `utm_*` が残ることを確認済み。
- 2ページ目以降（アプリ内で `?video=` へ遷移した時の `page_view` 等）には `utm_*` は付かないが、
  GA4 は同一セッション内では最初の流入元を保持するので問題ない。

### GA4 管理画面でやること（コード外・一度だけ）

1. データストリーム（ウェブ）を作成し、測定ID `G-…` を控える。
2. **カスタムディメンションを登録する**（登録しないとレポートでパラメータが見えない。登録後に溜まった
   データからのみ反映され、過去分には遡らない）。範囲は全て「イベント」:

   | ディメンション名（任意） | イベント パラメータ | 使うイベント |
   |---|---|---|
   | 動画ID | `video_id` | `deck_open` `study_start` `study_complete` `video_return` |
   | 入口 | `entry_source` | `deck_open` |
   | 学習モード | `session_mode` | `study_start` `study_complete` `review_start` |
   | 遷移位置 | `placement` | `video_return` |

3. 学習ファネルの主要イベント（`study_start` / `study_complete` / `video_return` など）を
   必要に応じて「キーイベント」に設定する。
4. 拡張計測の「ページの変更に基づくブラウジング履歴イベント」は既定のままでよい
   （アプリ内遷移ごとに `page_view` が増えるだけで、二重カウントのイベントではない）。

### プライバシー上の注意

- **GA4 は第一者 Cookie（`_ga` 系）を使う。** Vercel Web Analytics は Cookie レスだが、GA4 を有効に
  した本番は「Cookieレス」ではなくなる（README / CLAUDE.md の記述は「GA4 有効時を除き」と読むこと）。
- 利用者向けの説明は [public/privacy.html](../public/privacy.html)（本番では `/privacy.html`）。
  GA4 の利用・Cookie・集めるデータと目的・オプトアウト（Google オプトアウト アドオン）を平易な日本語で書いてある。
  アプリ内からは「使い方」モーダルの「🔒 プライバシー」節からリンクしている。
  **同意バナーは出していない**（オプトアウトは利用者が自分で行う形）。
- **ポリシーの記載と実装は揃えておくこと。** 次のどれかを変えたら `privacy.html` も直す:
  送るイベント/プロパティ（上のイベント一覧）、GA4 のシグナル/広告設定（`ga4.ts`）、
  解析ツールの追加・削除、GA4 のデータ保持期間（ポリシーは「2か月」と書いてある）。
- GA4 管理画面の **データ保持期間** は既定の「2か月」のままにしておくこと。ポリシーは「2か月で自動的に
  削除される」と書いてある。14か月などに変える場合は、先に `privacy.html` の記載を直す。
- `privacy.html` の「お問い合わせ」は YouTube チャンネル（`@bilingual4v`）のコメント欄としてある。専用の連絡先を
  設けるときはここを書き換える。
- 外部送信の案内などの法的な要否・十分性は、運営形態によって異なるため、この文書では判断しない。

## 動作確認方法

- `VITE_ANALYTICS_EVENTS=off` を `.env`（または環境変数）に設定すると、
  全カスタムイベント送信（Vercel・GA4とも）が無効になる（`trackEvent()` が即座に何もせず戻る）。
- テストは `src/lib/__tests__/analytics.test.ts` と `src/lib/__tests__/ga4.test.ts`（`npm test`）。
  `@vercel/analytics` の `track` をモックし、`window`/`document` を最小スタブして、
  プロパティの丸め・無効化・例外の握りつぶし・ガード（両送信先で共通）・測定IDの検証・
  `utm_*` を含む着地URLの保持を検証する。
- GA4 の実機確認（本番反映前）: `VITE_GA_MEASUREMENT_ID=G-… npm run build && npm run preview` で開き、
  `/?video=<ID>&utm_source=youtube&utm_medium=video&utm_campaign=test` にアクセス。DevTools の
  Network で `google-analytics.com/g/collect` の `dl=` に `utm_*` が入っていること、GA4 の
  「リアルタイム」レポートで流入元が `youtube / video` になることを見る。
- 本番での Vercel 側の確認は Vercel ダッシュボード → プロジェクト → Analytics → Events
  （**Proプラン以上でのみ表示される**）。
