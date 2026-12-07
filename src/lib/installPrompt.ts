// 「ホーム画面に追加」案内を出してよいかの判定（純関数）。
//
// 方針: 学習の邪魔をしない。
// - カードをめくっている最中（place: 'study'）には絶対に出さない
// - 初めて来た人のホームにも出さない（まず学習してもらう）
// - 出すのは「1セットやり切った完了画面」か「学習記録がある人のホーム」だけ
// - 一度閉じた人・すでにホーム画面から開いている人（standalone）には出さない
// 表示側は画面の流れの中に置く（固定表示でボタンに重ねない。App.css の .install-banner）。

export type InstallPromptPlace = 'home' | 'study' | 'complete';

export interface InstallPromptInput {
  /** 案内を閉じた記録があるか（install_banner_dismissed） */
  dismissed: boolean;
  /** ホーム画面から起動しているか（display-mode: standalone） */
  standalone: boolean;
  /** いま表示している場所 */
  place: InstallPromptPlace;
  /** 学習記録が1枚でもあるか */
  hasProgress: boolean;
}

export function shouldOfferInstall(input: InstallPromptInput): boolean {
  if (input.dismissed || input.standalone) return false;
  if (input.place === 'complete') return true;
  if (input.place === 'home') return input.hasProgress;
  return false;
}
