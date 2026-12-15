import { describe, it, expect } from 'vitest';
import { averageRange, formatRoleReversalAlert, isAlertableLine, lineTolerance, touchesLine } from '../roleReversalAlert';

describe('touchesLine', () => {
  const bar = (low: number, high: number) => ({ low, high });
  it('足の高値〜安値がライン ± 許容幅に掛かればタッチ', () => {
    expect(touchesLine([bar(150.2, 150.5)], 150.1, 0.05)).toBe(false); // 下に 0.1 離れている
    expect(touchesLine([bar(150.14, 150.5)], 150.1, 0.05)).toBe(true); // 許容幅の中まで下げた
    expect(touchesLine([bar(149.9, 150.3)], 150.1, 0)).toBe(true); // ラインをまたいだ
    expect(touchesLine([bar(150.2, 150.5), bar(150.0, 150.3)], 150.1, 0)).toBe(true); // 2本目でタッチ
    expect(touchesLine([], 150.1, 0.05)).toBe(false);
  });
});

describe('lineTolerance / averageRange', () => {
  it('許容幅は平均値幅の1割、最低 2pips', () => {
    expect(lineTolerance(0.5, 0.01)).toBeCloseTo(0.05);
    expect(lineTolerance(0.05, 0.01)).toBeCloseTo(0.02);
  });
  it('平均値幅', () => {
    expect(averageRange([{ low: 1, high: 2 }, { low: 1, high: 4 }])).toBe(2);
    expect(averageRange([])).toBe(0);
  });
});

describe('isAlertableLine', () => {
  it('ブレイク済みのラインだけ通知する', () => {
    expect(isAlertableLine(null)).toBe(false);
    expect(isAlertableLine({ score: 40, state: 'none', side: 'resistance', level: 150 })).toBe(false);
    expect(isAlertableLine({ score: 70, state: 'retest', side: 'resistance', level: 150 })).toBe(true);
  });
});

describe('formatRoleReversalAlert', () => {
  it('上抜けしたレジスタンスは「サポート・押し目買いの候補」', () => {
    const m = formatRoleReversalAlert({
      pair: 'USD/JPY',
      tfLabel: '1時間足',
      rr: { score: 72, state: 'retest', side: 'resistance', level: 150.123 },
      price: 150.15,
      digits: 3,
    });
    expect(m.title).toBe('USD/JPY 1時間足 ローリバのラインにタッチ（150.123）');
    expect(m.body).toContain('旧レジスタンス → サポート（リテスト中・信用度 72）');
    expect(m.body).toContain('押し目買いの候補');
  });
  it('注文の集中が分かれば信用度の横に添える（1.8倍以上は「集中」）', () => {
    const base = { pair: 'USD/JPY', tfLabel: '1時間足', price: 150.15, digits: 3 };
    const thick = formatRoleReversalAlert({ ...base, rr: { score: 80, state: 'retest', side: 'resistance', level: 150.1, orderRatio: 2.4 } });
    expect(thick.body).toContain('信用度 80・注文が集中 2.4倍');
    const flat = formatRoleReversalAlert({ ...base, rr: { score: 60, state: 'retest', side: 'resistance', level: 150.1, orderRatio: 1.1 } });
    expect(flat.body).toContain('信用度 60・注文 1.1倍');
  });
  it('下抜けしたサポートは「レジスタンス・戻り売りの候補」', () => {
    const m = formatRoleReversalAlert({
      pair: 'XAU/USD',
      tfLabel: '4時間足',
      rr: { score: 55, state: 'broken', side: 'support', level: 2345.6 },
      price: 2344.9,
      digits: 2,
    });
    expect(m.body).toContain('旧サポート → レジスタンス（ブレイク後はじめての戻り・信用度 55）');
    expect(m.body).toContain('戻り売りの候補');
  });
});
