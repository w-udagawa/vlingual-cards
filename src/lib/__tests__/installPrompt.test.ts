import { describe, expect, it } from 'vitest';
import { shouldOfferInstall } from '../installPrompt';

const base = { dismissed: false, standalone: false, hasProgress: false } as const;

describe('shouldOfferInstall（ホーム画面に追加の案内）', () => {
  it('学習中（カードをめくっている間）は出さない', () => {
    expect(shouldOfferInstall({ ...base, place: 'study' })).toBe(false);
    expect(shouldOfferInstall({ ...base, place: 'study', hasProgress: true })).toBe(false);
  });

  it('初めて来た人のホームには出さない', () => {
    expect(shouldOfferInstall({ ...base, place: 'home' })).toBe(false);
  });

  it('学習記録がある人のホームには出す', () => {
    expect(shouldOfferInstall({ ...base, place: 'home', hasProgress: true })).toBe(true);
  });

  it('セットをやり切った完了画面には出す', () => {
    expect(shouldOfferInstall({ ...base, place: 'complete' })).toBe(true);
  });

  it('一度閉じた人には、どこでも出さない', () => {
    for (const place of ['home', 'study', 'complete'] as const) {
      expect(shouldOfferInstall({ ...base, dismissed: true, hasProgress: true, place })).toBe(false);
    }
  });

  it('ホーム画面から起動している人には、どこでも出さない', () => {
    for (const place of ['home', 'study', 'complete'] as const) {
      expect(shouldOfferInstall({ ...base, standalone: true, hasProgress: true, place })).toBe(false);
    }
  });
});
