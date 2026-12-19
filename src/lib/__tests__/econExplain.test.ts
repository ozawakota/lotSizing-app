import { describe, expect, it } from 'vitest';
import {
  buildEconContext,
  buildEconExplainPrompt,
  econEventKey,
  econExplainCacheKey,
  pairsForCurrency,
  parseEconExplain,
} from '../econExplain';
import type { EconEvent } from '../news';
import { SIGNAL_PAIRS, type PairSignal } from '../signal';

const ev: EconEvent = {
  date: '2026-12-18T08:30:00-05:00',
  country: 'USD',
  title: 'CPI m/m',
  impact: 'High',
  forecast: '0.3%',
  previous: '0.2%',
};

const sig = (pair: PairSignal['pair'], buyPct: number, confidence = 0.5): PairSignal => ({
  pair,
  buyPct,
  confidence,
  trend: 'neutral',
  trendPct: 50,
  rationale: '',
});

describe('econEventKey / econExplainCacheKey', () => {
  it('日時・通貨・指標名で指標を指す', () => {
    expect(econEventKey(ev)).toBe('2026-12-18T08:30:00-05:00|USD|CPI m/m');
  });
  it('予想や前回が変わると控えの鍵も変わる', () => {
    expect(econExplainCacheKey(ev)).not.toBe(econExplainCacheKey({ ...ev, forecast: '0.4%' }));
    expect(econExplainCacheKey(ev).startsWith('econx:')).toBe(true);
  });
});

describe('pairsForCurrency', () => {
  it('USD は XAU/USD を含むドル絡みのペア', () => {
    expect(pairsForCurrency('USD', SIGNAL_PAIRS)).toEqual(['USD/JPY', 'EUR/USD', 'GBP/USD', 'XAU/USD']);
  });
  it('JPY はクロス円', () => {
    expect(pairsForCurrency('JPY', SIGNAL_PAIRS)).toHaveLength(6);
  });
  it('対象外の通貨は空', () => {
    expect(pairsForCurrency('CHF', SIGNAL_PAIRS)).toEqual([]);
  });
});

describe('buildEconContext', () => {
  it('関係するペアの予測だけを残し、強弱は強い順', () => {
    const ctx = buildEconContext(
      'GBP',
      [sig('USD/JPY', 60), sig('GBP/JPY', 72.4, 0.456), sig('GBP/USD', 40)],
      [
        { currency: 'JPY', changePct: -0.5 },
        { currency: 'GBP', changePct: 0.83 },
        { currency: 'USD', changePct: Number.NaN },
      ],
    );
    expect(ctx.signals).toEqual([
      { pair: 'GBP/JPY', buyPct: 72, confidence: 0.46 },
      { pair: 'GBP/USD', buyPct: 40, confidence: 0.5 },
    ]);
    expect(ctx.strength).toEqual([
      { currency: 'GBP', score: 0.83 },
      { currency: 'JPY', score: -0.5 },
    ]);
  });
});

describe('buildEconExplainPrompt', () => {
  it('指標・予想・前回・アプリ内の状況と JSON の形を含む', () => {
    const p = buildEconExplainPrompt(ev, {
      signals: [{ pair: 'USD/JPY', buyPct: 64, confidence: 0.4 }],
      strength: [{ currency: 'USD', score: 0.5 }],
    });
    expect(p).toContain('CPI m/m');
    expect(p).toContain('予想: 0.3%');
    expect(p).toContain('前回: 0.2%');
    expect(p).toContain('12/18 22:30 JST');
    expect(p).toContain('USD/JPY: 買い64%（売り36%）');
    expect(p).toContain('USD +0.5');
    expect(p).toContain('"comparison"');
  });
  it('予想・前回・予測が無くても組み立てられる', () => {
    const p = buildEconExplainPrompt({ ...ev, forecast: '', previous: '' }, { signals: [], strength: [] });
    expect(p).toContain('予想: 不明');
    expect(p).toContain('（該当ペアの予測なし）');
    expect(p).toContain('（データなし）');
  });
});

describe('parseEconExplain', () => {
  const ok = { comparison: '予想は前回より強め。', upside: 'ドル買い。', downside: 'ドル売り。', context: 'USD/JPY に注意。' };
  it('JSON 文字列（``` 付きでも）を読む', () => {
    expect(parseEconExplain('```json\n' + JSON.stringify(ok) + '\n```')).toEqual(ok);
    expect(parseEconExplain('はい。' + JSON.stringify(ok))).toEqual(ok);
  });
  it('オブジェクトもそのまま読む', () => {
    expect(parseEconExplain(ok)).toEqual(ok);
  });
  it('context は欠けてもよい', () => {
    expect(parseEconExplain({ ...ok, context: undefined })).toEqual({ ...ok, context: '' });
  });
  it('比較やシナリオが欠けたら null', () => {
    expect(parseEconExplain({ ...ok, upside: '' })).toBeNull();
    expect(parseEconExplain('解説できません')).toBeNull();
    expect(parseEconExplain(null)).toBeNull();
    expect(parseEconExplain([ok])).toBeNull();
  });
  it('長すぎる文は切り詰める', () => {
    const r = parseEconExplain({ ...ok, comparison: 'あ'.repeat(1000) });
    expect(r?.comparison).toHaveLength(600);
  });
});
