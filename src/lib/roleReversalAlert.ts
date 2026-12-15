// ロールリバーサル（ローリバ）のラインへのタッチ通知（純関数。Alert Worker とテストで共有）。
// ラインは TF分析と同じ scoreRoleReversal（stoploss.ts）で求める。ブレイク済みのライン（state が none 以外）だけが対象。
//   - 上抜けしたレジスタンス → これからはサポート（押し目買いの候補）
//   - 下抜けしたサポート     → これからはレジスタンス（戻り売りの候補）
// 「タッチ」= 直近の足（5分足）の高値〜安値が、ライン ± 許容幅 に掛かったこと。
import type { Candle, RoleReversal, RoleReversalState } from './stoploss';

/** タッチとみなす許容幅（その時間足の平均的な値幅の 1割。最低 2pips） */
export const lineTolerance = (atr: number, pip: number): number => Math.max(atr * 0.1, pip * 2);

/** 足のどれかの高値〜安値が、ライン ± tol に掛かっていればタッチ */
export const touchesLine = (bars: Pick<Candle, 'high' | 'low'>[], level: number, tol: number): boolean =>
  bars.some((b) => b.low <= level + tol && b.high >= level - tol);

/** 平均的な値幅（高値−安値の平均） */
export const averageRange = (bars: Pick<Candle, 'high' | 'low'>[]): number =>
  bars.length ? bars.reduce((a, b) => a + Math.max(b.high - b.low, 0), 0) / bars.length : 0;

const STATE_LABEL: Record<Exclude<RoleReversalState, 'none'>, string> = {
  broken: 'ブレイク後はじめての戻り',
  retest: 'リテスト中',
  confirmed: '転換を確認済み',
};

/** 通知するライン（ブレイク済みのものだけ） */
export const isAlertableLine = (rr: RoleReversal | null): rr is RoleReversal & { state: Exclude<RoleReversalState, 'none'> } =>
  !!rr && rr.state !== 'none' && Number.isFinite(rr.level);

// 信用度の内訳のうち「注文の集中」（推定オーダーブックでライン付近の注文が平均の何倍か）。厚い（1.8倍以上）ときは強調。
const orderNote = (ratio: number | undefined): string =>
  ratio == null ? '' : ratio >= 1.8 ? `・注文が集中 ${ratio.toFixed(1)}倍` : `・注文 ${ratio.toFixed(1)}倍`;

export function formatRoleReversalAlert(a: {
  pair: string; // 表示名（例 XAU/USD）
  tfLabel: string; // 例 1時間足
  rr: RoleReversal & { state: Exclude<RoleReversalState, 'none'> };
  price: number; // 現在値
  digits: number;
}): { title: string; body: string } {
  const broke = a.rr.side === 'resistance';
  const role = broke ? '旧レジスタンス → サポート' : '旧サポート → レジスタンス';
  const idea = broke ? '押し目買いの候補（下に抜け直したら転換失敗）' : '戻り売りの候補（上に抜け直したら転換失敗）';
  const lv = a.rr.level.toFixed(a.digits);
  return {
    title: `${a.pair} ${a.tfLabel} ローリバのラインにタッチ（${lv}）`,
    body:
      `現在 ${a.price.toFixed(a.digits)}／${role}（${STATE_LABEL[a.rr.state]}・信用度 ${a.rr.score}${orderNote(a.rr.orderRatio)}）\n` +
      `${idea}。ローソク足の反応を見てから判断してください。`,
  };
}
