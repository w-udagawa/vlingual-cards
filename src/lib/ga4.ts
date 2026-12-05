// Google アナリティクス 4（GA4）への送信。Vercel Web Analytics とは独立した「もう一つの送り先」。
//
// 設計方針（詳細は docs/analytics.md 参照）:
// - 測定IDは環境変数 VITE_GA_MEASUREMENT_ID で渡す。未設定・不正な形式なら gtag.js を
//   一切読み込まず、以後の送信も全て何もしない（Vercel側の挙動は一切変えない）。
// - 失敗しても画面には絶対に影響させない（例外は握りつぶす）。
// - YouTube からの流入（UTM）を取りこぼさないため、初期化時（React描画より前）に
//   「そのときの URL」を同期的に確定して page_location として渡す。
//   このアプリは history.replaceState で query を消すことがあり、gtag.js は非同期ロードなので、
//   何もしないと utm_* が消えた後の URL で page_view が送られ、流入元が見えなくなる。
// - Google シグナル・広告パーソナライズは無効にする（学習アプリに広告用途は不要なため）。
//   GA4 は第一者 Cookie（_ga 系）を使う。Vercel Analytics と違い「Cookieレス」ではない。

const GA_SCRIPT_ORIGIN = 'https://www.googletagmanager.com/gtag/js';

// 測定ID（G-XXXXXXXXXX）の形式だけ許可する。URLに埋め込むため、想定外の文字列は弾く。
const MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,20}$/;

type GtagArgs = unknown[];

interface GaWindow {
  dataLayer?: unknown[];
  gtag?: (...args: GtagArgs) => void;
  location: { href: string };
}

let initializedId: string | null = null;

/** 環境変数から測定IDを読む。未設定・不正なら null（= GA4 は無効）。 */
export function getMeasurementId(): string | null {
  let raw: unknown;
  try {
    raw = import.meta.env.VITE_GA_MEASUREMENT_ID;
  } catch {
    return null;
  }
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return MEASUREMENT_ID_PATTERN.test(id) ? id : null;
}

/** GA4 が有効（初期化済み）かどうか */
export function isGa4Enabled(): boolean {
  return initializedId !== null;
}

/**
 * GA4 を初期化し gtag.js を非同期で読み込む。main.tsx で React の描画より前に1回だけ呼ぶ。
 * 測定IDが未設定なら何もしない。2回目以降の呼び出しも何もしない。
 */
export function initGa4(): void {
  if (initializedId !== null) return;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const id = getMeasurementId();
  if (!id) return;

  try {
    const w = window as unknown as GaWindow;

    // 初期化時点の URL（utm_* を含む）。後続の replaceState で query が消えても影響を受けない。
    const landingUrl = w.location.href;

    w.dataLayer = w.dataLayer || [];
    // gtag.js は dataLayer に「Arguments オブジェクト」が積まれることを要求する（配列では動かない）。
    w.gtag = function gtag() {
      // eslint-disable-next-line prefer-rest-params
      w.dataLayer!.push(arguments);
    };

    w.gtag('js', new Date());
    w.gtag('config', id, {
      page_location: landingUrl,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    });

    const script = document.createElement('script');
    script.async = true;
    script.src = `${GA_SCRIPT_ORIGIN}?id=${encodeURIComponent(id)}`;
    document.head.appendChild(script);

    initializedId = id;
  } catch {
    // GA4 の初期化失敗で学習体験を止めない
    initializedId = null;
  }
}

/**
 * GA4 にカスタムイベントを送る。無効・未初期化・例外のいずれでも呼び出し元には影響しない。
 * props は呼び出し側（analytics.ts の trackEvent）で既にサニタイズ済みのものを渡す。
 */
export function sendGa4Event(
  name: string,
  props?: Record<string, string | number | boolean | null>
): void {
  if (initializedId === null) return;
  if (typeof window === 'undefined') return;

  try {
    const gtag = (window as unknown as GaWindow).gtag;
    if (typeof gtag !== 'function') return;
    gtag('event', name, props ?? {});
  } catch {
    // no-op
  }
}

/** テスト用: 初期化状態を戻す（本番コードからは呼ばない） */
export function resetGa4ForTest(): void {
  initializedId = null;
}
