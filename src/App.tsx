import { groupCardsByCast } from './lib/catalog';
import { readPreference, writePreference } from './lib/preferences';
import { trackEvent } from './lib/analytics';
import { shouldOfferInstall } from './lib/installPrompt';
import { useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import type { VocabCard, VideoGroup, CastGroup } from './types';
import {
  SAMPLE_DATA,
  DEFAULT_CSV_URL,
  AUDIO_ENABLED_KEY,
  THEME_PREFERENCE_KEY,
  AGENCY_ORDER_KEY,
  INSTALL_BANNER_DISMISSED_KEY
} from './types';
import { parseVocabCsv, attachCardIds } from './lib/csv';
import type { CardProgress, Rating } from './lib/schedule';
import {
  applyRating,
  isMastered,
  setMasteredManually,
  setUnlearnedManually,
  todayLocal
} from './lib/schedule';
import type { ActiveSession, LearningStore, SaveFailureReason } from './lib/store';
import {
  emptyStore,
  loadStore,
  saveStore,
  migrateLegacyChecked,
  exportProgress,
  importProgress,
  applyStorageEvent
} from './lib/store';
import {
  buildStudySet,
  buildReviewSet,
  reinsert,
  sanitizeQueue,
  availableSetSize,
  countDue,
  countMastered,
  SET_SIZE,
  REVIEW_LIMIT
} from './lib/session';

// 開発時のみの構造化ログ（本番ビルドには出さない）
const devLog = (...args: unknown[]) => {
  if (import.meta.env.DEV) console.log(...args);
};

// 難易度は色ではなく「点の数」で示す（初級1・中級2・上級3）
function levelDotCount(level: string): number {
  switch (level) {
    case '初級': return 1;
    case '中級': return 2;
    case '上級': return 3;
    default: return 0;
  }
}

// 3つの点（塗り=filled 個、残りは輪郭だけ）。難易度と評価ボタンで共用
function Dots({ filled, className }: { filled: number; className: string }) {
  return (
    <span className={className} aria-hidden="true">
      {[0, 1, 2].map(i => <i key={i} className={i < filled ? 'f' : undefined} />)}
    </span>
  );
}

// 評価の見せ方（言葉は docs/learning-model.md のユーザー向け説明に合わせる）
const RATINGS: { type: Rating; className: string; label: string; sub: string; dots: number }[] = [
  { type: 'again', className: 'btn-again', label: '覚えてない', sub: 'すぐまた出る', dots: 1 },
  { type: 'ok', className: 'btn-ok', label: 'だいたいOK', sub: 'しばらくして', dots: 2 },
  { type: 'easy', className: 'btn-easy', label: '余裕', sub: '当分出ない', dots: 3 }
];

// 評価後、次のカードに替えるまでの待ち時間。App.css の cardOut（160ms）と合わせる。
// 「動きを減らす」設定のときは待たない
const RATE_TRANSITION_MS = 180;
function rateTransitionMs(): number {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : RATE_TRANSITION_MS;
  } catch {
    return RATE_TRANSITION_MS;
  }
}

// 音声読み上げ（設定に関係なく単発で鳴らす）
function speakNow(word: string) {
  if (!('speechSynthesis' in window)) return;
  const utterance = new SpeechSynthesisUtterance(word);
  utterance.lang = 'en-US';
  utterance.rate = 0.9;
  speechSynthesis.speak(utterance);
}

// 線画アイコン（絵文字と混ぜない。色は親の文字色に従う）
const ICON_PATHS = {
  back: 'M15 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  help: 'M12 21a9 9 0 100-18 9 9 0 000 18zM9.5 9.5a2.5 2.5 0 114 2c-.8.6-1.5 1-1.5 2M12 17h.01',
  theme: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 3v18',
  soundOn: 'M4 10v4h3l5 4V6L7 10H4zM16 9a4 4 0 010 6M18.5 6.5a8 8 0 010 11',
  soundOff: 'M4 10v4h3l5 4V6L7 10H4zM16 9.5l5 5M21 9.5l-5 5',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6'
} as const;

function Icon({ name }: { name: keyof typeof ICON_PATHS }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

// div を「押せる部品」として扱うときのキーボード操作（Enter / Space）
function activateOnKey(action: () => void) {
  return (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return; // 中のボタンの操作は奪わない
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      action();
    }
  };
}

// モーダルを開いている間、ESCキーで閉じる
function useEscapeToClose(onClose: () => void) {
  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [onClose]);
}

// 語彙一覧モーダル（チェック = mastered の手動スイッチ）
function VocabListModal({
  title,
  cards,
  progress,
  filter,
  onFilterChange,
  onToggle,
  onClose
}: {
  title: string;
  cards: VocabCard[];
  progress: Record<string, CardProgress>;
  filter: 'all' | 'unchecked' | 'checked';
  onFilterChange: (f: 'all' | 'unchecked' | 'checked') => void;
  onToggle: (card: VocabCard) => void;
  onClose: () => void;
}) {
  useEscapeToClose(onClose);

  const isChecked = (card: VocabCard) => isMastered(progress[card.id]);
  const checkedCount = countMastered(cards, progress);

  const filteredCards = cards.filter(card => {
    if (filter === 'checked') return isChecked(card);
    if (filter === 'unchecked') return !isChecked(card);
    return true;
  });

  return (
    <div className="vocab-list-modal-overlay" onClick={onClose}>
      <div
        className="vocab-list-modal-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby="vocab-list-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h2 id="vocab-list-title">{title}</h2>
          <button className="icon-button vocab-list-close" onClick={onClose} aria-label="閉じる" autoFocus>
            <Icon name="close" />
          </button>
        </div>

        <div className="vocab-filter-buttons">
          <button
            className={`vocab-filter-btn ${filter === 'all' ? 'active' : ''}`}
            aria-pressed={filter === 'all'}
            onClick={() => onFilterChange('all')}
          >
            全て ({cards.length})
          </button>
          <button
            className={`vocab-filter-btn ${filter === 'unchecked' ? 'active' : ''}`}
            aria-pressed={filter === 'unchecked'}
            onClick={() => onFilterChange('unchecked')}
          >
            学習中 ({cards.length - checkedCount})
          </button>
          <button
            className={`vocab-filter-btn ${filter === 'checked' ? 'active' : ''}`}
            aria-pressed={filter === 'checked'}
            onClick={() => onFilterChange('checked')}
          >
            覚えた ({checkedCount})
          </button>
        </div>

        <div className="vocab-list-table-wrapper">
          <table className="vocab-list-table">
            <thead>
              <tr>
                <th className="vocab-checkbox-col">覚えた</th>
                <th>単語</th>
                <th>和訳</th>
              </tr>
            </thead>
            <tbody>
              {filteredCards.length === 0 ? (
                <tr>
                  <td colSpan={3} className="vocab-empty">該当する単語はありません</td>
                </tr>
              ) : (
                filteredCards.map(card => {
                  const checked = isChecked(card);
                  return (
                    <tr key={card.id} className={checked ? 'vocab-checked' : ''}>
                      <td className="vocab-checkbox-col">
                        <label className="vocab-check-label">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => onToggle(card)}
                            className="vocab-checkbox"
                            aria-label={`${card.単語} を覚えた`}
                          />
                        </label>
                      </td>
                      <td className="vocab-word" lang="en">{card.単語}</td>
                      <td className="vocab-translation">{card.和訳}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ヘルプモーダル（全画面共通・実装と一致する説明のみ）
function HelpModal({
  onClose,
  buildExport,
  doImport
}: {
  onClose: () => void;
  buildExport: () => string;
  doImport: (text: string) => boolean;
}) {
  const [exportText, setExportText] = useState('');
  const [importText, setImportText] = useState('');
  const [dataMessage, setDataMessage] = useState('');

  const handleShowExport = () => {
    setExportText(buildExport());
    setDataMessage('');
  };

  const handleCopyExport = async () => {
    try {
      await navigator.clipboard.writeText(exportText);
      setDataMessage('コピーしました');
    } catch {
      setDataMessage('コピーできませんでした。テキストを選択して手動でコピーしてください');
    }
  };

  const handleImport = () => {
    if (!importText.trim()) return;
    if (doImport(importText)) {
      setDataMessage('取り込みました！進捗が反映されています');
      setImportText('');
    } else {
      setDataMessage('取り込めませんでした。テキストが正しいか確認してください');
    }
  };

  useEscapeToClose(onClose);

  return (
    <div className="help-modal-overlay" onClick={onClose}>
      <div
        className="help-modal-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h2 id="help-title">使い方</h2>
          <button className="icon-button help-modal-close" onClick={onClose} aria-label="閉じる" autoFocus>
            <Icon name="close" />
          </button>
        </div>

        <section className="help-section">
          <h3>基本的な使い方</h3>
          <ol>
            <li><strong>キャスト・動画を選択</strong>: 推しのキャスト → 学習したい動画をタップ</li>
            <li><strong>カードをタップ</strong>: 表面（英単語）をめくって裏面（和訳と実際の発話）を確認</li>
            <li><strong>3段階で評価</strong>: 下の3つのボタンで答えます</li>
          </ol>
          <ul className="help-ratings">
            <li className="help-rating btn-again">
              <Dots filled={1} className="rating-dots" />
              <strong className="rating-label">覚えてない</strong>
              <span className="rating-sub">すぐまた出てきます</span>
            </li>
            <li className="help-rating">
              <Dots filled={2} className="rating-dots" />
              <strong className="rating-label">だいたいOK</strong>
              <span className="rating-sub">しばらくしてまた出てきます</span>
            </li>
            <li className="help-rating">
              <Dots filled={3} className="rating-dots" />
              <strong className="rating-label">余裕</strong>
              <span className="rating-sub">当分出てきません</span>
            </li>
          </ul>
          <p className="help-note">記録が進むのは1日1回。同じ日に何度評価しても、翌日以降の出方は変わりません。</p>
        </section>

        <section className="help-section">
          <h3>今日の復習</h3>
          <p>前に学んだ単語は、忘れかけた頃に自動でまた出てきます。ホーム画面に「今日の復習」が表示されたら、サッと片付けましょう（数分で終わります）。</p>
        </section>

        <section className="help-section">
          <h3>語彙一覧と「覚えた」チェック</h3>
          <p>一覧で「覚えた」にチェックすると、その単語は出題されなくなります。学習で「余裕」を積み重ねた単語にも自動でチェックが付きます。チェックを外せばまた出題されます。</p>
        </section>

        <section className="help-section">
          <h3>進捗の保存</h3>
          <ul>
            <li>進捗はこの端末のブラウザに自動保存されます</li>
            <li><strong>注意</strong>: ブラウザのデータ削除で消えます。別の端末・ブラウザとは共有されません</li>
            <li>ホーム画面に追加して使うと、進捗が消えにくくなります</li>
          </ul>
        </section>

        <section className="help-section">
          <h3>音声読み上げ</h3>
          <p>ヘッダーのスピーカーボタンでON/OFFできます。ONにするとカードをめくった時に発音が流れます。カード裏面のスピーカーボタンでいつでも聞き直せます。</p>
        </section>

        <section className="help-section">
          <h3>学習データの引っ越し</h3>
          <p>進捗を別の端末に移したり、バックアップできます。</p>
          <div className="data-transfer">
            <button className="btn btn-white btn-data" onClick={handleShowExport}>進捗を書き出す</button>
            {exportText && (
              <>
                <textarea className="data-textarea" readOnly value={exportText} rows={3} aria-label="書き出した進捗データ" />
                <button className="btn btn-white btn-data" onClick={handleCopyExport}>コピー</button>
              </>
            )}
            <textarea
              className="data-textarea"
              placeholder="書き出したテキストをここに貼り付け"
              aria-label="取り込む進捗データ"
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              rows={3}
            />
            <button className="btn btn-white btn-data" onClick={handleImport}>取り込む</button>
            <p className="data-message" role="status">{dataMessage}</p>
          </div>
        </section>

        <section className="help-section">
          <h3>ホーム画面に追加</h3>
          <ul>
            <li><strong>iPhone/iPad</strong>: Safari で共有ボタン → 「ホーム画面に追加」</li>
            <li><strong>Android</strong>: Chrome のメニュー → 「ホーム画面に追加」</li>
          </ul>
        </section>

        <section className="help-section">
          <h3>プライバシー</h3>
          <p>利用状況の把握のため、アクセス解析（Googleアナリティクス）を使っています。Cookieを使い、オプトアウトもできます。詳しくは
            <a href="/privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a>をご覧ください。</p>
        </section>

        <button className="btn btn-ink help-modal-button" onClick={onClose}>閉じる</button>
      </div>
    </div>
  );
}

// PWAインストール案内。画面の流れの中に置くカード（固定表示にしない = ボタンに重ならない）。
// いつ出すかは lib/installPrompt.ts の shouldOfferInstall が決める
function InstallBanner({ onDismiss }: { onDismiss: () => void }) {
  return (
    <aside className="install-banner" aria-label="ホーム画面に追加の案内">
      <button className="install-banner-close" onClick={onDismiss} aria-label="案内を閉じる">
        <Icon name="close" />
      </button>
      <div className="install-banner-content">
        <h3>ホーム画面に追加できます</h3>
        <p className="install-banner-subtitle">アプリのように使えて、学習の進捗も消えにくくなります</p>
        <div className="install-banner-steps">
          <div className="install-step">
            <strong>iPhone/iPad:</strong> Safari の共有ボタン → 「ホーム画面に追加」
          </div>
          <div className="install-step">
            <strong>Android:</strong> Chrome のメニュー → 「ホーム画面に追加」
          </div>
        </div>
      </div>
    </aside>
  );
}

type Screen = 'cast-list' | 'video-list' | 'study';
type VocabListSource = { title: string; cards: VocabCard[] };

// ActiveSessionの組み立てを1箇所に（キューが空ならセッションなし）
function makeSession(scopeId: string, day: number, queue: string[]): ActiveSession | null {
  return queue.length > 0 ? { scopeId, day, queue } : null;
}

// 学習イベント計測用: scopeId（"video:<id>" | "cast:<name>" | "all" | "review"）から
// video_id / session_mode を導く（正典に新しいscope種別を増やさない限りここだけ直せば良い）
function sessionModeForScope(scopeId: string): 'video' | 'review' {
  return scopeId === 'review' ? 'review' : 'video';
}
function videoIdForScope(scopeId: string): string | null {
  return scopeId.startsWith('video:') ? scopeId.slice('video:'.length) : null;
}

function App() {
  // データ
  const [allCards, setAllCards] = useState<VocabCard[]>([]);
  const [csvWarnings, setCsvWarnings] = useState<string[]>([]);
  const [usingSample, setUsingSample] = useState(false);
  const allCasts = useMemo(() => groupCardsByCast(allCards), [allCards]);

  // ナビゲーション（allVideos は selectedCast から導出）
  const [screen, setScreen] = useState<Screen>('cast-list');
  const [selectedCast, setSelectedCast] = useState<CastGroup | null>(null);
  const [selectedVideo, setSelectedVideo] = useState<VideoGroup | null>(null);
  const allVideos = selectedCast?.videos ?? [];

  // 学習セッション
  const [scopeId, setScopeId] = useState<string | null>(null);
  const [scopeCards, setScopeCards] = useState<VocabCard[]>([]);
  const [queue, setQueue] = useState<string[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [isFlipped, setIsFlipped] = useState(false);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const sessionDayRef = useRef(0); // 現セッションを組んだ日
  const rateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // カード入れ替えの待ち用

  // 学習進捗（永続）
  const [progress, setProgress] = useState<Record<string, CardProgress>>({});
  const storeRef = useRef<LearningStore>(emptyStore());

  // UI状態
  const [loading, setLoading] = useState(true);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [showHelp, setShowHelp] = useState(false);
  // インストール案内: 閉じた記録・standalone起動かどうかだけを持つ（出す場所は描画時に決める）
  const [installDismissed, setInstallDismissed] = useState(true);
  const [isStandalone, setIsStandalone] = useState(false);
  const [vocabListSource, setVocabListSource] = useState<VocabListSource | null>(null);
  const [vocabListFilter, setVocabListFilter] = useState<'all' | 'unchecked' | 'checked'>('all');
  const [agencyOrder, setAgencyOrder] = useState<string[]>([]);
  const [showAgencyOrderModal, setShowAgencyOrderModal] = useState(false);
  const [tempOrder, setTempOrder] = useState<string[]>([]);

  // 保存できない/一部レコードを読めなかった旨の通知
  const [saveIssue, setSaveIssue] = useState<SaveFailureReason | null>(null);
  const [saveIssueDismissed, setSaveIssueDismissed] = useState(false);
  const [droppedCount, setDroppedCount] = useState(0);
  const [droppedNoticeDismissed, setDroppedNoticeDismissed] = useState(false);

  const cardMap = useMemo(() => new Map(allCards.map(c => [c.id, c])), [allCards]);
  const currentCard = currentId ? cardMap.get(currentId) ?? null : null;
  const today = todayLocal();
  const dueTodayCount = useMemo(
    () => countDue(allCards, progress, today),
    [allCards, progress, today]
  );

  // 事務所グルーピングと表示順（キャスト一覧の描画・並び順モーダルで共用）
  const agenciesMap = useMemo(() => {
    const m = new Map<string, CastGroup[]>();
    allCasts.forEach(cast => {
      const name = cast.agency || '未分類';
      if (!m.has(name)) m.set(name, []);
      m.get(name)!.push(cast);
    });
    return m;
  }, [allCasts]);

  const sortedAgencyNames = useMemo(() => {
    const names = Array.from(agenciesMap.keys());
    return agencyOrder.length > 0
      ? [
          ...agencyOrder.filter(name => agenciesMap.has(name)),
          ...names.filter(name => !agencyOrder.includes(name)).sort((a, b) => a.localeCompare(b, 'ja'))
        ]
      : [...names].sort((a, b) => a.localeCompare(b, 'ja'));
  }, [agenciesMap, agencyOrder]);

  // 保留中のスライドタイマーを破棄（セッション切替・離脱時の取り違え防止）
  const cancelPendingRate = () => {
    if (rateTimerRef.current !== null) {
      clearTimeout(rateTimerRef.current);
      rateTimerRef.current = null;
    }
    setIsTransitioning(false);
  };

  // 保存結果の通知状態を更新（persisted=trueなら通知を消す）
  const reportSaveResult = (persisted: boolean, reason?: SaveFailureReason) => {
    if (persisted) {
      setSaveIssue(null);
    } else {
      setSaveIssue(reason ?? 'unknown');
      setSaveIssueDismissed(false); // 新しい失敗は、前回閉じていても改めて出す
    }
  };

  // ストアへの書き込み（別タブの書き込みをマージしてから保存）
  const commitStore = (nextCards: Record<string, CardProgress>, nextSession: ActiveSession | null) => {
    const result = saveStore({ ...storeRef.current, cards: nextCards, session: nextSession });
    storeRef.current = result.store;
    setProgress(result.store.cards);
    reportSaveResult(result.persisted, result.reason);
  };

  // デッキ適用（CSV成功/サンプルフォールバック共通）
  // 注意: レガシー移行はサンプルデッキでは走らせない（実カードとID一致せず
  // migratedLegacy だけ立って移行が焼き切れるため）
  const applyDeck = (cards: VocabCard[], warnings: string[], sample: boolean) => {
    setAllCards(cards);
    setCsvWarnings(warnings);
    setUsingSample(sample);

    const { store: loaded, dropped } = loadStore();
    let store = loaded;
    if (dropped > 0) setDroppedCount(dropped);
    if (!sample) {
      const migrated = migrateLegacyChecked(store, cards, todayLocal());
      if (migrated !== store) {
        const result = saveStore(migrated);
        store = result.store;
        reportSaveResult(result.persisted, result.reason);
      }
    }
    storeRef.current = store;
    setProgress(store.cards);
  };

  // CSV読み込み
  const loadCSV = async () => {
    devLog('[CSV_LOAD]', { operation: 'loadCSV', url: DEFAULT_CSV_URL, status: 'start' });
    try {
      setLoading(true);
      const response = await fetch(DEFAULT_CSV_URL);
      if (!response.ok) {
        throw new Error('CSVの取得に失敗しました');
      }
      const text = await response.text();
      const { cards, warnings } = parseVocabCsv(text);
      applyDeck(cards, warnings, false);
      warnings.forEach(w => console.warn('[CSV_WARN]', w));
      devLog('[CSV_LOAD]', {
        operation: 'loadCSV',
        status: 'success',
        cardCount: cards.length,
        warningCount: warnings.length
      });
    } catch (err) {
      console.error('[CSV_LOAD]', {
        operation: 'loadCSV',
        status: 'error',
        error: err instanceof Error ? err.message : '不明なエラー',
        fallback: 'SAMPLE_DATA'
      });
      applyDeck(attachCardIds(SAMPLE_DATA), [], true);
    } finally {
      setLoading(false);
    }
  };

  // 設定読み込み
  const loadSettings = () => {
    const audioStored = readPreference(AUDIO_ENABLED_KEY);
    if (audioStored) setAudioEnabled(audioStored === 'true');

    const savedTheme = readPreference(THEME_PREFERENCE_KEY);
    if (savedTheme === 'light' || savedTheme === 'dark') {
      setTheme(savedTheme);
    } else {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      setTheme(prefersDark ? 'dark' : 'light');
    }

    const savedOrder = readPreference(AGENCY_ORDER_KEY);
    if (savedOrder) {
      try {
        const parsed = JSON.parse(savedOrder);
        if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
          setAgencyOrder([...new Set<string>(parsed)]);
        }
      } catch (e) {
        console.error('Failed to parse agency order:', e);
      }
    }
  };

  // 学習セッション開始（同日・同スコープの保存済みセッションがあればサニタイズして復帰）
  const enterStudy = (sid: string, cardsInScope: VocabCard[]) => {
    cancelPendingRate();
    const day = todayLocal();
    const saved = storeRef.current.session;
    const scopeIds = new Set(cardsInScope.map(c => c.id));

    let q: string[] = [];
    if (saved && saved.scopeId === sid && saved.day === day) {
      // masteredになったカード・スコープ外・デッキから消えたカードを除外して復帰
      q = sanitizeQueue(saved.queue, scopeIds, storeRef.current.cards);
    }
    if (q.length === 0) {
      const built = sid === 'review'
        ? buildReviewSet(allCards, storeRef.current.cards, day)
        : buildStudySet(cardsInScope, storeRef.current.cards, day);
      q = built.queue;
    }

    sessionDayRef.current = day;
    setScopeId(sid);
    setScopeCards(cardsInScope);
    setQueue(q);
    setCurrentId(q[0] ?? null);
    setIsFlipped(false);
    setScreen('study');

    commitStore(storeRef.current.cards, makeSession(sid, day, q));
  };

  // 評価処理（Leitner + 再挿入キュー）
  const handleRate = (type: Rating) => {
    if (!currentId || isTransitioning || !scopeId) return;

    // study_start / review_start: そのスコープでの最初の評価だけ送る
    // （analytics.ts のセッションガードが同一デッキへの二重送信を防ぐ）
    const mode = sessionModeForScope(scopeId);
    if (scopeId === 'review') {
      trackEvent('review_start', { session_mode: 'review' });
    }
    trackEvent('study_start', { video_id: videoIdForScope(scopeId), session_mode: mode });

    const day = todayLocal();
    const prev = storeRef.current.cards[currentId];
    // updatedAt: タブ間マージの判定基準（同日ルールとは別に、常に「今触った」印を付ける）
    const nextProgress = {
      ...storeRef.current.cards,
      [currentId]: { ...applyRating(prev, type, day), updatedAt: Date.now() }
    };
    const rest = queue.slice(1);
    const nextQueue = reinsert(rest, currentId, type);

    // study_complete: このスコープの評価でキューが空になった（＝セットをやり切った）瞬間
    if (nextQueue.length === 0) {
      trackEvent('study_complete', { video_id: videoIdForScope(scopeId), session_mode: mode });
    }

    devLog('[CARD_RATE]', {
      operation: 'handleRate',
      cardId: currentId,
      rating: type,
      box: nextProgress[currentId].box,
      state: nextProgress[currentId].state,
      remaining: nextQueue.length
    });

    setQueue(nextQueue);
    commitStore(nextProgress, makeSession(scopeId, sessionDayRef.current, nextQueue));

    // カードが消える動き（cardOut）が終わってから次のカードに替える
    setIsTransitioning(true);
    setIsFlipped(false);
    rateTimerRef.current = setTimeout(() => {
      rateTimerRef.current = null;
      setCurrentId(nextQueue[0] ?? null);
      setIsTransitioning(false);
    }, rateTransitionMs());
  };

  // カードフリップ
  const handleFlip = () => {
    if (!isFlipped && currentCard && audioEnabled) {
      speakNow(currentCard.単語);
    }
    setIsFlipped(!isFlipped);
  };

  // 音声トグル
  const toggleAudio = () => {
    const newValue = !audioEnabled;
    setAudioEnabled(newValue);
    writePreference(AUDIO_ENABLED_KEY, String(newValue));
  };

  // テーマトグル
  const toggleTheme = () => {
    const newTheme = theme === 'dark' ? 'light' : 'dark';
    setTheme(newTheme);
    writePreference(THEME_PREFERENCE_KEY, newTheme);
  };

  // ナビゲーション（show* はURLを更新しない。handle* はURL更新も行う）
  const showCastList = () => {
    cancelPendingRate();
    setScreen('cast-list');
    setSelectedCast(null);
    setSelectedVideo(null);
    setScopeId(null);
    setCurrentId(null);
    setIsFlipped(false);
  };

  const showCast = (cast: CastGroup) => {
    setSelectedCast(cast);
    setSelectedVideo(null);
    setScreen('video-list');
  };

  // entrySource: "link" = ?video= 直リンクから開いた / "app" = 動画一覧からのクリック
  const showVideo = (video: VideoGroup, entrySource: 'link' | 'app' = 'app') => {
    // 戻る導線のためにキャストを逆引きして常にセットする（?video= 直リンク対応）
    const cast = allCasts.find(c => c.videos.some(v => v.id === video.id)) ?? null;
    if (cast) setSelectedCast(cast);
    setSelectedVideo(video);
    trackEvent('deck_open', { video_id: video.id, entry_source: entrySource });
    enterStudy(`video:${video.id}`, video.cards);
  };

  const handleSelectCast = (cast: CastGroup) => {
    showCast(cast);
    window.history.pushState({}, '', `?cast=${cast.id}`);
  };

  const handleSelectVideo = (video: VideoGroup) => {
    showVideo(video, 'app');
    window.history.pushState({}, '', `?video=${video.id}`);
  };

  const handleSelectAllCasts = () => {
    setSelectedCast(null);
    setSelectedVideo(null);
    enterStudy('all', allCards);
    window.history.replaceState({}, '', window.location.pathname);
  };

  const handleSelectAllVideos = () => {
    if (!selectedCast) return;
    setSelectedVideo(null);
    enterStudy(`cast:${selectedCast.name}`, allVideos.flatMap(v => v.cards));
  };

  const handleStartReview = () => {
    setSelectedCast(null);
    setSelectedVideo(null);
    enterStudy('review', allCards);
    window.history.replaceState({}, '', window.location.pathname);
  };

  // 「戻る」系は履歴を積まない（replaceState。ブラウザ戻ると喧嘩しないため）
  const handleBackToCastList = () => {
    showCastList();
    window.history.replaceState({}, '', window.location.pathname);
  };

  const handleBackToVideoList = () => {
    cancelPendingRate();
    setScreen('video-list');
    setSelectedVideo(null);
    setScopeId(null);
    setCurrentId(null);
    setIsFlipped(false);
    if (selectedCast) {
      window.history.replaceState({}, '', `?cast=${selectedCast.id}`);
    }
  };

  // 学習画面からの戻り先
  const handleBackFromStudy = () => {
    if (selectedCast) {
      handleBackToVideoList();
    } else {
      handleBackToCastList();
    }
  };

  // インストールバナーを閉じる
  const handleDismissInstallBanner = () => {
    setInstallDismissed(true);
    writePreference(INSTALL_BANNER_DISMISSED_KEY, 'true');
  };

  // 語彙一覧
  const openVocabList = (title: string, cards: VocabCard[]) => {
    setVocabListSource({ title, cards });
    setVocabListFilter('all');
  };

  const handleOpenVocabListFromGallery = (video: VideoGroup, e: React.MouseEvent) => {
    e.stopPropagation();
    openVocabList(video.title, video.cards);
  };

  const handleOpenVocabListFromStudy = () => {
    if (scopeId === 'review') {
      // 復習セッションでは「今日のキューに残っているカード」だけを見せる
      const cards = queue
        .map(id => cardMap.get(id))
        .filter((c): c is VocabCard => c !== undefined);
      openVocabList('今日の復習', cards);
    } else {
      openVocabList(selectedVideo ? selectedVideo.title : '語彙一覧', scopeCards);
    }
  };

  const handleCloseVocabList = () => {
    setVocabListSource(null);
  };

  // 「覚えた」チェック = mastered の手動スイッチ
  const toggleVocabCheck = (card: VocabCard) => {
    const day = todayLocal();
    const prev = storeRef.current.cards[card.id];
    const next = { ...(isMastered(prev) ? setUnlearnedManually(prev, day) : setMasteredManually(prev, day)), updatedAt: Date.now() };
    const nextCards = { ...storeRef.current.cards, [card.id]: next };

    let session = storeRef.current.session;

    if (next.state === 'mastered') {
      // ライブのキューからも即時除外
      if (screen === 'study' && queue.includes(card.id)) {
        const nextQueue = queue.filter(id => id !== card.id);
        setQueue(nextQueue);
        if (currentId === card.id || rateTimerRef.current !== null) {
          // 表示中カード or 保留タイマーの対象が変わるため、即座に付け替える
          cancelPendingRate();
          setCurrentId(nextQueue[0] ?? null);
          setIsFlipped(false);
        }
        if (scopeId) session = makeSession(scopeId, sessionDayRef.current, nextQueue);
      } else if (session && session.queue.includes(card.id)) {
        // 学習画面の外からでも、保存済みセッションのキューには反映する
        session = makeSession(session.scopeId, session.day, session.queue.filter(id => id !== card.id));
      }
    }

    commitStore(nextCards, session);
  };

  // 進捗エクスポート/インポート
  const buildExport = () => exportProgress(storeRef.current);
  const doImport = (text: string): boolean => {
    const imported = importProgress(storeRef.current, text);
    if (!imported) return false;

    let session = imported.session;
    if (screen === 'study' && scopeId) {
      // インポートでmasteredになったカードをライブのキューからも外す
      const scopeIds = new Set(scopeCards.map(c => c.id));
      const nextQueue = sanitizeQueue(queue, scopeIds, imported.cards);
      if (nextQueue.length !== queue.length) {
        setQueue(nextQueue);
        if (currentId && !nextQueue.includes(currentId) && rateTimerRef.current === null && isMastered(imported.cards[currentId])) {
          setCurrentId(nextQueue[0] ?? null);
          setIsFlipped(false);
        }
      }
      session = makeSession(scopeId, sessionDayRef.current, nextQueue);
    } else if (session) {
      session = makeSession(
        session.scopeId,
        session.day,
        session.queue.filter(id => !isMastered(imported.cards[id]))
      );
    }

    const result = saveStore({ ...imported, session });
    storeRef.current = result.store;
    setProgress(storeRef.current.cards);
    reportSaveResult(result.persisted, result.reason);
    return true;
  };

  // 事務所並び順
  const saveAgencyOrder = (order: string[]) => {
    setAgencyOrder(order);
    writePreference(AGENCY_ORDER_KEY, JSON.stringify(order));
  };

  const moveAgencyUp = (index: number) => {
    if (index === 0) return;
    const newOrder = [...tempOrder];
    [newOrder[index - 1], newOrder[index]] = [newOrder[index], newOrder[index - 1]];
    setTempOrder(newOrder);
  };

  const moveAgencyDown = (index: number) => {
    if (index === tempOrder.length - 1) return;
    const newOrder = [...tempOrder];
    [newOrder[index], newOrder[index + 1]] = [newOrder[index + 1], newOrder[index]];
    setTempOrder(newOrder);
  };

  const handleSaveAgencyOrder = () => {
    saveAgencyOrder(tempOrder);
    setShowAgencyOrderModal(false);
  };

  // テーマ適用（data-theme属性）
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // 初期化
  useEffect(() => {
    loadSettings();
    loadCSV();

    // PWAインストール案内の前提（時間経過では出さない。出す場所は installBannerFor で決める）
    setInstallDismissed(readPreference(INSTALL_BANNER_DISMISSED_KEY) !== null);
    try {
      setIsStandalone(
        window.matchMedia('(display-mode: standalone)').matches ||
        (navigator as Navigator & { standalone?: boolean }).standalone === true
      );
    } catch {
      // 判定できない環境では「未インストール」として扱う
    }
    return () => {
      if (rateTimerRef.current !== null) clearTimeout(rateTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // URLパラメータ処理（キャスト・動画の直接アクセス + 戻る/進む）
  useEffect(() => {
    if (allCasts.length === 0) return;

    // fromPop=false（初回・再読込後）: パラメータが有効なときだけ画面を合わせる。
    //   無効な古いリンクはURLだけ整えて現画面を保つ（再試行等でのeffect再発火時に
    //   学習中のユーザーを強制排出しないため）
    // fromPop=true（ブラウザ戻る/進む）: パラメータなし = ホームへ
    const applyParams = (fromPop: boolean) => {
      const params = new URLSearchParams(window.location.search);
      const castParam = params.get('cast');
      const videoParam = params.get('video');

      if (videoParam) {
        const video = allCasts.flatMap(c => c.videos).find(v => v.id === videoParam);
        if (video) {
          showVideo(video, 'link');
          return;
        }
      }
      if (castParam) {
        const cast = allCasts.find(c => c.name === castParam || c.id === castParam);
        if (cast) {
          showCast(cast);
          return;
        }
      }
      if (fromPop) {
        showCastList();
      } else if (castParam || videoParam) {
        window.history.replaceState({}, '', window.location.pathname);
      }
    };

    applyParams(false);

    const handlePopState = () => applyParams(true);
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allCasts]);

  // 別タブの保存をstorageイベントで取り込む（自タブの保存では発火しない）。
  // カード単位でupdatedAtが新しい方だけを反映し、当日のセット構成には触れない
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      const merged = applyStorageEvent(storeRef.current, e);
      if (merged) {
        storeRef.current = merged;
        setProgress(merged.cards);
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  // 並び順モーダルが開いたときにtempOrderを初期化
  useEffect(() => {
    if (showAgencyOrderModal && sortedAgencyNames.length > 0) {
      setTempOrder(sortedAgencyNames);
    }
  }, [showAgencyOrderModal, sortedAgencyNames]);

  // 共通ヘッダーボタン群
  const audioButton = 'speechSynthesis' in window && (
    <button
      onClick={toggleAudio}
      className="icon-button"
      title="音声読み上げ"
      aria-label="音声読み上げ"
      aria-pressed={audioEnabled}
    >
      <Icon name={audioEnabled ? 'soundOn' : 'soundOff'} />
    </button>
  );

  const headerButtons = (
    <>
      {audioButton}
      <button onClick={toggleTheme} className="icon-button" title="テーマ切り替え" aria-label="テーマ切り替え">
        <Icon name="theme" />
      </button>
      <button onClick={() => setShowHelp(true)} className="icon-button" title="使い方" aria-label="使い方">
        <Icon name="help" />
      </button>
    </>
  );

  // 学習中は画面を広く使うため、テーマと使い方は「その他」にしまう
  const closeMoreMenu = (e: React.MouseEvent) => {
    e.currentTarget.closest('details')?.removeAttribute('open');
  };
  const moreMenu = (
    <details className="more-menu">
      <summary className="icon-button" title="その他" aria-label="その他（テーマ・使い方）">
        <Icon name="more" />
      </summary>
      <div className="more-menu-panel">
        <button className="menu-item" onClick={(e) => { closeMoreMenu(e); toggleTheme(); }}>
          <Icon name="theme" />
          {theme === 'dark' ? '明るいテーマにする' : '暗いテーマにする'}
        </button>
        <button className="menu-item" onClick={(e) => { closeMoreMenu(e); setShowHelp(true); }}>
          <Icon name="help" />
          使い方
        </button>
      </div>
    </details>
  );

  const helpModal = showHelp && (
    <HelpModal onClose={() => setShowHelp(false)} buildExport={buildExport} doImport={doImport} />
  );

  const vocabListModal = vocabListSource && (
    <VocabListModal
      title={vocabListSource.title}
      cards={vocabListSource.cards}
      progress={progress}
      filter={vocabListFilter}
      onFilterChange={setVocabListFilter}
      onToggle={toggleVocabCheck}
      onClose={handleCloseVocabList}
    />
  );

  const sampleBanner = usingSample && (
    <div className="warning-banner" role="status">
      CSVの読み込みに失敗しました。サンプルデータを表示しています。
      <button onClick={loadCSV} className="btn-link">再試行</button>
    </div>
  );

  const warningsBanner = csvWarnings.length > 0 && (
    <div className="warning-banner" role="status">
      語彙データに{csvWarnings.length}件の問題があります（詳細はブラウザのコンソール）
    </div>
  );

  // この端末に保存できない（quota超過・保存禁止・localStorage不可）: 消えるまで出し続け、
  // 手動で閉じることもできる（新しい失敗があれば再度出す）
  const saveIssueBanner = saveIssue && !saveIssueDismissed && (
    <div className="warning-banner" role="status">
      この端末に保存できません。データを書き出してください
      <button onClick={() => setShowHelp(true)} className="btn-link">書き出す</button>
      <button onClick={() => setSaveIssueDismissed(true)} className="btn-link">閉じる</button>
    </div>
  );

  // 起動時の読み込みで一部の進捗レコードを検証落ちさせた場合の一度きりの通知
  const droppedBanner = droppedCount > 0 && !droppedNoticeDismissed && (
    <div className="warning-banner" role="status">
      読み込めない進捗データが{droppedCount}件あり、復元用に退避しました
      <button onClick={() => setDroppedNoticeDismissed(true)} className="btn-link">閉じる</button>
    </div>
  );

  // 学習中は出さない。完了画面か、学習記録がある人のホームにだけ出す
  const hasProgress = Object.keys(progress).length > 0;
  const installBannerFor = (place: 'home' | 'study' | 'complete') =>
    shouldOfferInstall({ dismissed: installDismissed, standalone: isStandalone, place, hasProgress }) && (
      <InstallBanner onDismiss={handleDismissInstallBanner} />
    );

  // ローディング画面
  if (loading) {
    return (
      <div className="app">
        <div className="loading">
          <div className="spinner"></div>
          <p>読み込み中...</p>
        </div>
      </div>
    );
  }

  // キャスト一覧画面
  if (screen === 'cast-list' && allCasts.length > 0) {
    const totalWords = allCasts.reduce((sum, cast) => sum + cast.wordCount, 0);

    return (
      <div className="app">
        <header className="header">
          <div className="header-left">
            <img src="/channel-logo.jpg" alt="" className="logo" />
            <h1 className="app-name">Vlingual Cards</h1>
          </div>
          <div className="header-right">{headerButtons}</div>
        </header>

        <main className="gallery-container">
          {sampleBanner}
          {warningsBanner}
          {saveIssueBanner}
          {droppedBanner}

          {/* 今日の復習 */}
          {dueTodayCount > 0 && (
            <button className="review-entry panel" onClick={handleStartReview}>
              <span className="review-entry-count">
                <span className="mono-label">今日の復習</span>
                <span>
                  <span className="num">{dueTodayCount}</span>
                  <span className="review-entry-unit">枚</span>
                </span>
              </span>
              <span className="review-entry-body">
                <span className="review-entry-subtitle">前に学んだ単語をサッと確認しましょう</span>
                <span className="btn btn-ink">復習をはじめる</span>
              </span>
            </button>
          )}

          {installBannerFor('home')}

          <div className="section-head">
            <h2 className="gallery-title">キャスト一覧</h2>
            {sortedAgencyNames.length > 1 && (
              <button
                onClick={() => setShowAgencyOrderModal(true)}
                className="text-link"
                title="事務所の並び順を変更"
              >
                並び替え
              </button>
            )}
          </div>

          {sortedAgencyNames.map((agencyName) => {
            const casts = agenciesMap.get(agencyName)!;
            return (
              <div key={agencyName} className="agency-section">
                <h3 className="agency-name">{agencyName}</h3>
                <div className="video-grid cast-grid">
                  {casts.map(cast => {
                    const castCards = cast.videos.flatMap(v => v.cards);
                    const masteredCount = countMastered(castCards, progress);
                    return (
                      <div
                        key={cast.id}
                        className="video-card"
                        role="button"
                        tabIndex={0}
                        onClick={() => handleSelectCast(cast)}
                        onKeyDown={activateOnKey(() => handleSelectCast(cast))}
                      >
                        <img
                          src={cast.thumbnailUrl}
                          alt=""
                          className="video-thumbnail"
                          loading="lazy"
                        />
                        <div className="video-info">
                          <h3 className="video-title">{cast.name}</h3>
                          <p className="video-word-count">
                            {cast.videos.length}本・{cast.wordCount}語
                            {masteredCount > 0 && `・覚えた ${masteredCount}`}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {allCasts.length > 1 && (
            <div className="video-grid">
              <div
                className="video-card video-card-all"
                role="button"
                tabIndex={0}
                onClick={handleSelectAllCasts}
                onKeyDown={activateOnKey(handleSelectAllCasts)}
              >
                <div className="video-info">
                  <h3 className="video-title">全ての動画</h3>
                  <p className="video-word-count">{totalWords}語</p>
                  <p className="all-videos-subtitle">すべて学習</p>
                </div>
              </div>
            </div>
          )}
        </main>

        {/* 並び順変更モーダル */}
        {showAgencyOrderModal && (
          <div className="help-modal-overlay" onClick={() => setShowAgencyOrderModal(false)}>
            <div
              className="help-modal-content agency-order-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="agency-order-title"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-head">
                <h2 id="agency-order-title">事務所の並び順</h2>
                <button
                  className="icon-button help-modal-close"
                  onClick={() => setShowAgencyOrderModal(false)}
                  aria-label="閉じる"
                  autoFocus
                >
                  <Icon name="close" />
                </button>
              </div>
              <p className="agency-order-description">
                事務所の表示順を変更できます。「↑」「↓」ボタンで並び替えてください。
              </p>

              <div className="agency-order-list">
                {tempOrder.map((agencyName, index) => (
                  <div key={agencyName} className="agency-order-item">
                    <span className="agency-order-name">{agencyName}</span>
                    <div className="agency-order-buttons">
                      <button
                        onClick={() => moveAgencyUp(index)}
                        disabled={index === 0}
                        className="btn-order-move"
                        title="上に移動"
                        aria-label={`${agencyName} を上に移動`}
                      >
                        <Icon name="up" />
                      </button>
                      <button
                        onClick={() => moveAgencyDown(index)}
                        disabled={index === tempOrder.length - 1}
                        className="btn-order-move"
                        title="下に移動"
                        aria-label={`${agencyName} を下に移動`}
                      >
                        <Icon name="down" />
                      </button>
                    </div>
                  </div>
                ))}
                <div className="agency-order-actions">
                  <button onClick={handleSaveAgencyOrder} className="btn btn-ink btn-save-order">
                    保存
                  </button>
                  <button onClick={() => setShowAgencyOrderModal(false)} className="btn btn-white btn-cancel-order">
                    キャンセル
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {helpModal}
      </div>
    );
  }

  // 動画一覧画面
  if (screen === 'video-list' && allVideos.length > 0) {
    const totalWords = allVideos.reduce((sum, v) => sum + v.wordCount, 0);
    return (
      <div className="app">
        <header className="header">
          <div className="header-left">
            <button
              onClick={handleBackToCastList}
              className="back-button"
              title="キャスト選択に戻る"
              aria-label="キャスト選択に戻る"
            >
              <Icon name="back" />
            </button>
            <img src="/channel-logo.jpg" alt="" className="logo" />
            <h1 className="app-name">{selectedCast ? selectedCast.name : 'Vlingual Cards'}</h1>
          </div>
          <div className="header-right">{headerButtons}</div>
        </header>

        <main className="gallery-container">
          {saveIssueBanner}
          {droppedBanner}
          <div className="video-grid video-list">
            {allVideos.map(video => {
              const masteredCount = countMastered(video.cards, progress);
              return (
                <div
                  key={video.id}
                  className="video-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => handleSelectVideo(video)}
                  onKeyDown={activateOnKey(() => handleSelectVideo(video))}
                >
                  <img
                    src={video.thumbnailUrl}
                    alt=""
                    className="video-thumbnail"
                    loading="lazy"
                  />
                  <div className="video-info">
                    <h3 className="video-title">{video.title}</h3>
                    <p className="video-word-count">
                      {video.wordCount}語
                      {masteredCount > 0 && `・覚えた ${masteredCount}`}
                    </p>
                    <button
                      className="btn-vocab-list"
                      onClick={(e) => handleOpenVocabListFromGallery(video, e)}
                    >
                      <Icon name="list" />
                    一覧を見る
                    </button>
                  </div>
                </div>
              );
            })}

            {allVideos.length > 1 && (
              <div
                className="video-card video-card-all"
                role="button"
                tabIndex={0}
                onClick={handleSelectAllVideos}
                onKeyDown={activateOnKey(handleSelectAllVideos)}
              >
                <div className="video-info">
                  <h3 className="video-title">全ての動画</h3>
                  <p className="video-word-count">{totalWords}語</p>
                  <p className="all-videos-subtitle">すべて学習</p>
                  <button
                    className="btn-vocab-list"
                    onClick={(e) => {
                      e.stopPropagation();
                      openVocabList(
                        selectedCast ? `${selectedCast.name}の全単語` : '全ての動画',
                        allVideos.flatMap(v => v.cards)
                      );
                    }}
                  >
                    <Icon name="list" />
                    一覧を見る
                  </button>
                </div>
              </div>
            )}
          </div>
        </main>

        {vocabListModal}
        {helpModal}
      </div>
    );
  }

  // 学習画面
  const studyTitle =
    scopeId === 'review'
      ? '今日の復習'
      : selectedVideo
        ? selectedVideo.title
        : selectedCast
          ? `${selectedCast.name}｜全動画`
          : '全ての動画';

  // 完了画面用: 同スコープに次のセットがあるか / 明日の復習枚数（完了時のみ計算）
  const isComplete = currentId === null;
  const nextSetSize = isComplete && scopeId
    ? availableSetSize(
        scopeId === 'review' ? allCards : scopeCards,
        progress,
        today,
        { reviewOnly: scopeId === 'review', max: scopeId === 'review' ? REVIEW_LIMIT : SET_SIZE }
      )
    : 0;
  const dueTomorrowCount = isComplete ? countDue(allCards, progress, today + 1) : 0;

  const isLongPhrase = currentCard
    ? currentCard.単語.length >= 20 || currentCard.単語.split(/\s+/).length >= 3
    : false;
  // 進み具合の点：1つの点＝残り1枚（先頭がいま見ているカード）
  const DOT_LIMIT = 30;
  const dotCount = Math.min(queue.length, DOT_LIMIT);

  return (
    <div className={`app ${isComplete ? 'is-complete' : 'is-study'}`}>
      <header className="header">
        <div className="header-left">
          <button
            onClick={handleBackFromStudy}
            className="back-button"
            title="一覧に戻る"
            aria-label="一覧に戻る"
          >
            <Icon name="back" />
          </button>
          <h1 className="app-name">{studyTitle}</h1>
        </div>
        <div className="header-right">
          <button
            onClick={handleOpenVocabListFromStudy}
            className="icon-button"
            title="語彙一覧"
            aria-label="語彙一覧"
          >
            <Icon name="list" />
          </button>
          {audioButton}
          {moreMenu}
        </div>
      </header>

      {sampleBanner}
      {warningsBanner}
      {saveIssueBanner}
      {droppedBanner}

      {!isComplete && (
        <div className="progress">
          <div className="progress-count today-count">
            <span className="mono-label">残り</span>
            <span className="num">{queue.length}</span>
            <span className="mono-label">枚</span>
          </div>
          <div className="progress-dots" aria-hidden="true">
            {Array.from({ length: dotCount }, (_, i) => (
              <i key={i} className={i === 0 ? 'now' : undefined} />
            ))}
          </div>
        </div>
      )}

      <main className="card-container">
        {currentCard ? (
          <div className="study-main">
            <div
              className={`card ${isFlipped ? 'flipped' : ''} ${isTransitioning ? 'slide-out' : 'slide-in'}`}
              role="button"
              tabIndex={0}
              aria-label={isFlipped ? 'カードを表に戻す' : 'カードをめくって和訳を見る'}
              onClick={isTransitioning ? undefined : handleFlip}
              onKeyDown={isTransitioning ? undefined : activateOnKey(handleFlip)}
              style={{ pointerEvents: isTransitioning ? 'none' : 'auto' }}
            >
              {/* カード表面 */}
              <div className="card-face card-front">
                <div className="card-header">
                  <span className="level-chip level-badge">
                    <Dots filled={levelDotCount(currentCard.難易度)} className="level-dots" />
                    {currentCard.難易度}
                  </span>
                  <span className="part-tag">{currentCard.品詞}</span>
                </div>
                <div className={`card-word ${isLongPhrase ? 'long-phrase' : ''}`} lang="en">
                  {currentCard.単語}
                </div>
                <div className="card-hint">タップしてめくる</div>
              </div>

              {/* カード裏面（どの単語の答えか分かるよう、英単語も小さく添える） */}
              <div className="card-face card-back">
                <div className="card-answer">
                  <div className="card-word-small" lang="en">{currentCard.単語}</div>
                  <div className={`card-translation ${currentCard.和訳.length >= 18 ? 'long-translation' : ''}`}>
                    {currentCard.和訳}
                  </div>
                </div>
                <div className={`card-context ${currentCard.文脈 ? '' : 'context-pending'}`}>
                  {currentCard.文脈 || '（例文準備中）'}
                </div>
                <div className="card-back-actions">
                  {'speechSynthesis' in window && (
                    <button
                      className="btn btn-white card-audio-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        speakNow(currentCard.単語);
                      }}
                      title="発音を聞く"
                      aria-label="発音を聞く"
                    >
                      <Icon name="soundOn" />
                    </button>
                  )}
                  <a
                    href={currentCard.動画URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-white video-link"
                    onClick={(e) => {
                      e.stopPropagation();
                      trackEvent('video_return', { video_id: currentCard.videoId, placement: 'card' });
                    }}
                  >
                    ▶ 動画で確認
                  </a>
                </div>
              </div>
            </div>

            {/* 評価ボタン */}
            <div className="rating-buttons">
              {RATINGS.map(r => (
                <button
                  key={r.type}
                  onClick={() => handleRate(r.type)}
                  className={`btn-rating ${r.className}`}
                  disabled={isTransitioning}
                >
                  <Dots filled={r.dots} className="rating-dots" />
                  <span className="rating-label">{r.label}</span>
                  <span className="rating-sub">{r.sub}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="completion-message">
            <div className="completion-panel panel">
              <h2>{scopeId === 'review' ? '復習おつかれさま！' : '今日のぶん、やり切った！'}</h2>
              {dueTomorrowCount > 0 ? (
                <p className="completion-count" aria-label={`明日は ${dueTomorrowCount}枚 が復習に来ます`}>
                  <span className="mono-label">明日の復習</span>
                  <span className="completion-count-value">
                    <span className="num">{dueTomorrowCount}</span>
                    <span className="completion-count-unit">枚</span>
                  </span>
                </p>
              ) : (
                <p className="completion-note">明日の復習はありません。ゆっくり休みましょう</p>
              )}
              <div className="completion-actions">
                {selectedVideo && (
                  <a
                    href={selectedVideo.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-ink btn-video-primary"
                    onClick={() => trackEvent('video_return', { video_id: selectedVideo.id, placement: 'complete' })}
                  >
                    ▶ この動画をもう一度見る
                  </a>
                )}
                {nextSetSize > 0 && (
                  <button
                    onClick={() => scopeId && enterStudy(scopeId, scopeCards)}
                    className={`btn ${selectedVideo ? 'btn-white' : 'btn-ink'} btn-retry`}
                  >
                    次のセットへ（{nextSetSize}枚）
                  </button>
                )}
                <button onClick={handleBackFromStudy} className="text-link btn-secondary">
                  一覧へ戻る
                </button>
              </div>
            </div>
            {installBannerFor('complete')}
          </div>
        )}
      </main>

      {vocabListModal}
      {helpModal}
    </div>
  );
}

export default App;
