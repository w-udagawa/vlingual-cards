import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Vercel 側はモック（実際のスクリプト注入やネットワーク送信はしない）
vi.mock('@vercel/analytics', () => ({
  track: vi.fn(),
}));

import { track } from '@vercel/analytics';
import { resetEventGuards, trackEvent } from '../analytics';
import { getMeasurementId, initGa4, isGa4Enabled, resetGa4ForTest, sendGa4Event } from '../ga4';

// jsdom を使わず、ga4.ts が触る範囲だけの window / document を用意する。
interface FakeScript {
  async?: boolean;
  src?: string;
}

class MemoryStorage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

const VALID_ID = 'G-ABCD1234EF';
const LANDING_WITH_UTM =
  'https://vlingual-cards.vercel.app/?video=abc123&utm_source=youtube&utm_medium=social&utm_campaign=clip_01';

let appended: FakeScript[];
let fakeWindow: { location: { href: string }; dataLayer?: unknown[]; gtag?: unknown };

function installBrowser(href = LANDING_WITH_UTM) {
  appended = [];
  fakeWindow = { location: { href } };
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', {
    createElement: () => ({}) as FakeScript,
    head: { appendChild: (s: FakeScript) => appended.push(s) },
  });
  vi.stubGlobal('sessionStorage', new MemoryStorage());
}

// dataLayer の各要素を配列に直して中身を見る（本物は Arguments オブジェクト）
function layerEntries(): unknown[][] {
  return (fakeWindow.dataLayer ?? []).map((e) => Array.from(e as ArrayLike<unknown>));
}

beforeEach(() => {
  vi.mocked(track).mockReset();
  resetGa4ForTest();
  resetEventGuards();
  installBrowser();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('getMeasurementId', () => {
  it('未設定なら null', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', '');
    expect(getMeasurementId()).toBeNull();
  });

  it('G-XXXX 形式なら前後の空白を除いて返す', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', `  ${VALID_ID}\n`);
    expect(getMeasurementId()).toBe(VALID_ID);
  });

  it.each(['UA-12345-1', 'G-', 'g-abcd1234', 'G-ABCD1234&x=1', 'G-<script>', 'GTM-ABCDEF'])(
    '不正な形式 %s は弾く',
    (bad) => {
      vi.stubEnv('VITE_GA_MEASUREMENT_ID', bad);
      expect(getMeasurementId()).toBeNull();
    }
  );
});

describe('initGa4', () => {
  it('測定ID未設定なら gtag.js を読み込まず、何も作らない', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', '');

    initGa4();

    expect(appended).toHaveLength(0);
    expect(fakeWindow.dataLayer).toBeUndefined();
    expect(fakeWindow.gtag).toBeUndefined();
    expect(isGa4Enabled()).toBe(false);
  });

  it('不正なIDでも読み込まない', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', 'G-<script>');

    initGa4();

    expect(appended).toHaveLength(0);
    expect(isGa4Enabled()).toBe(false);
  });

  it('有効なIDなら gtag.js を非同期で1回だけ読み込む', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);

    initGa4();
    initGa4(); // 2回目は何もしない

    expect(appended).toHaveLength(1);
    expect(appended[0].async).toBe(true);
    expect(appended[0].src).toBe(`https://www.googletagmanager.com/gtag/js?id=${VALID_ID}`);
    expect(isGa4Enabled()).toBe(true);
  });

  it('dataLayer には Arguments オブジェクトが積まれる（配列だと gtag.js が処理しない）', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);

    initGa4();

    for (const entry of fakeWindow.dataLayer as unknown[]) {
      expect(Array.isArray(entry)).toBe(false);
      expect(Object.prototype.toString.call(entry)).toBe('[object Arguments]');
    }
  });

  it('config に着地URL（utm_* 付き）を page_location として渡し、広告系の機能は無効にする', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);

    initGa4();

    const [js, config] = layerEntries();
    expect(js[0]).toBe('js');
    expect(config[0]).toBe('config');
    expect(config[1]).toBe(VALID_ID);
    expect(config[2]).toMatchObject({
      page_location: LANDING_WITH_UTM,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    });
  });

  it('後からアプリが query を消しても、config には utm_* が残っている', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);

    initGa4();
    // App.tsx の history.replaceState({}, '', pathname) 相当
    fakeWindow.location.href = 'https://vlingual-cards.vercel.app/';

    const config = layerEntries().find((e) => e[0] === 'config')!;
    expect((config[2] as { page_location: string }).page_location).toContain('utm_source=youtube');
  });

  it('スクリプト注入が例外を投げても呼び出し元に伝播せず、GA4 は無効のまま', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    vi.stubGlobal('document', {
      createElement: () => {
        throw new Error('blocked');
      },
      head: { appendChild: () => undefined },
    });

    expect(() => initGa4()).not.toThrow();
    expect(isGa4Enabled()).toBe(false);
    expect(() => sendGa4Event('deck_open', { video_id: 'abc123' })).not.toThrow();
  });

  it('window / document が無い環境（SSR・Node）では何もしない', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    vi.unstubAllGlobals();

    expect(() => initGa4()).not.toThrow();
    expect(isGa4Enabled()).toBe(false);
  });
});

describe('sendGa4Event', () => {
  it('未初期化なら何も送らない', () => {
    sendGa4Event('deck_open', { video_id: 'abc123' });

    expect(fakeWindow.dataLayer).toBeUndefined();
  });

  it('初期化後は event を dataLayer に積む（プロパティなしは空オブジェクト）', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    initGa4();

    sendGa4Event('video_return', { video_id: 'abc123', placement: 'card' });
    sendGa4Event('review_start');

    const events = layerEntries().filter((e) => e[0] === 'event');
    expect(events).toEqual([
      ['event', 'video_return', { video_id: 'abc123', placement: 'card' }],
      ['event', 'review_start', {}],
    ]);
  });
});

describe('trackEvent → Vercel と GA4 の両方へ送る', () => {
  const gaEvents = () => layerEntries().filter((e) => e[0] === 'event');

  it('GA4 無効（測定ID未設定）なら従来どおり Vercel にだけ送る', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', '');
    initGa4();

    trackEvent('video_return', { video_id: 'abc123', placement: 'card' });

    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith('video_return', { video_id: 'abc123', placement: 'card' });
    expect(fakeWindow.dataLayer).toBeUndefined();
  });

  it('GA4 有効なら同じ名前・同じプロパティを両方に送る', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    initGa4();

    trackEvent('study_start', { video_id: 'abc123', session_mode: 'video' });

    expect(track).toHaveBeenCalledWith('study_start', { video_id: 'abc123', session_mode: 'video' });
    expect(gaEvents()).toEqual([['event', 'study_start', { video_id: 'abc123', session_mode: 'video' }]]);
  });

  it('3個目以降・非プリミティブなプロパティは GA4 にも送らない（Vercel と同じ丸め）', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    initGa4();

    trackEvent('video_return', {
      video_id: 'abc123',
      placement: 'card',
      extra: 'dropped',
      nested: { oops: true },
    });

    expect(gaEvents()).toEqual([['event', 'video_return', { video_id: 'abc123', placement: 'card' }]]);
  });

  it('二重送信ガードは両方に効く（2回目は Vercel にも GA4 にも送らない）', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    initGa4();

    trackEvent('deck_open', { video_id: 'abc123', entry_source: 'link' });
    trackEvent('deck_open', { video_id: 'abc123', entry_source: 'app' });

    expect(track).toHaveBeenCalledTimes(1);
    expect(gaEvents()).toHaveLength(1);
  });

  it('video_return はガードされず、両方に毎回送る', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    initGa4();

    trackEvent('video_return', { video_id: 'abc123', placement: 'card' });
    trackEvent('video_return', { video_id: 'abc123', placement: 'card' });

    expect(track).toHaveBeenCalledTimes(2);
    expect(gaEvents()).toHaveLength(2);
  });

  it('VITE_ANALYTICS_EVENTS=off なら両方とも送らない', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    vi.stubEnv('VITE_ANALYTICS_EVENTS', 'off');
    initGa4();

    trackEvent('deck_open', { video_id: 'abc123', entry_source: 'app' });

    expect(track).not.toHaveBeenCalled();
    expect(gaEvents()).toHaveLength(0);
  });

  it('Vercel の track が例外を投げても GA4 には送られる', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    initGa4();
    vi.mocked(track).mockImplementation(() => {
      throw new Error('vercel down');
    });

    expect(() => trackEvent('study_start', { video_id: 'abc123', session_mode: 'video' })).not.toThrow();
    expect(gaEvents()).toHaveLength(1);
  });

  it('GA4 の gtag が例外を投げても Vercel への送信と呼び出し元には影響しない', () => {
    vi.stubEnv('VITE_GA_MEASUREMENT_ID', VALID_ID);
    initGa4();
    fakeWindow.gtag = () => {
      throw new Error('gtag broke');
    };

    expect(() => trackEvent('video_return', { video_id: 'abc123', placement: 'card' })).not.toThrow();
    expect(track).toHaveBeenCalledTimes(1);
  });
});
