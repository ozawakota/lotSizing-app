import { describe, expect, it } from 'vitest';
import { isNyWeekendClosed, isQuoteStale, MAX_QUOTE_AGE_MS, quoteAgeLabel, yahooLastTradeMs } from '../quoteFreshness';

const NOW = Date.UTC(2026, 11, 19, 10, 47); // 2026-12-19（土）10:47 UTC
const FRI_CLOSE = Date.UTC(2026, 11, 18, 21, 59); // 金曜の引け

describe('isQuoteStale', () => {
  it('週末（金曜の引けのまま）は古い', () => {
    expect(isQuoteStale(FRI_CLOSE, NOW)).toBe(true);
  });
  it('直近の価格は古くない', () => {
    expect(isQuoteStale(NOW - 60_000, NOW)).toBe(false);
  });
  it('ちょうど 30 分は古くない・それを超えたら古い', () => {
    expect(isQuoteStale(NOW - MAX_QUOTE_AGE_MS, NOW)).toBe(false);
    expect(isQuoteStale(NOW - MAX_QUOTE_AGE_MS - 1, NOW)).toBe(true);
  });
  it('時刻が分からないときは古くない（従来どおり判定を続ける）', () => {
    expect(isQuoteStale(null, NOW)).toBe(false);
    expect(isQuoteStale(undefined, NOW)).toBe(false);
    expect(isQuoteStale(Number.NaN, NOW)).toBe(false);
  });
  it('未来の時刻（時計のずれ）は古くない', () => {
    expect(isQuoteStale(NOW + 120_000, NOW)).toBe(false);
  });
  it('しきい値を変えられる', () => {
    expect(isQuoteStale(NOW - 10 * 60_000, NOW, 5 * 60_000)).toBe(true);
  });
});

describe('yahooLastTradeMs', () => {
  it('meta.regularMarketTime（秒）を優先する', () => {
    expect(yahooLastTradeMs({ regularMarketTime: FRI_CLOSE / 1000 }, [1, 2, 3])).toBe(FRI_CLOSE);
  });
  it('無ければ足の時刻の最後（null は飛ばす）', () => {
    expect(yahooLastTradeMs(undefined, [1000, 2000, null])).toBe(2_000_000);
    expect(yahooLastTradeMs({}, [1000, 3000])).toBe(3_000_000);
  });
  it('どちらも無ければ null', () => {
    expect(yahooLastTradeMs(undefined, undefined)).toBeNull();
    expect(yahooLastTradeMs({ regularMarketTime: 'x' }, [])).toBeNull();
  });
});

describe('quoteAgeLabel', () => {
  it('何分前かを返す', () => {
    expect(quoteAgeLabel(NOW - 90 * 60_000, NOW)).toBe('90分前');
    expect(quoteAgeLabel(NOW + 60_000, NOW)).toBe('0分前');
  });
});

describe('isNyWeekendClosed', () => {
  // 冬時間（EST = UTC-5）: 2026-12-18 は金曜
  it('金曜 16:59 NY は開いている・17:00 からは閉まっている', () => {
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 18, 21, 59))).toBe(false); // 金 16:59 EST
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 18, 22, 0))).toBe(true); // 金 17:00 EST
  });
  it('土曜は終日閉まっている', () => {
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 19, 10, 47))).toBe(true); // 土 05:47 EST（日本時間 19:47）
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 20, 4, 59))).toBe(true); // 土 23:59 EST
  });
  it('日曜 16:59 NY までは閉まっている・17:00 から開く', () => {
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 20, 21, 59))).toBe(true); // 日 16:59 EST
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 20, 22, 0))).toBe(false); // 日 17:00 EST
  });
  it('日曜の再開後と平日は開いている', () => {
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 21, 0, 0))).toBe(false); // 日 19:00 EST
    expect(isNyWeekendClosed(Date.UTC(2026, 11, 16, 12, 0))).toBe(false); // 水
  });
  it('夏時間（EDT = UTC-4）でもニューヨークの時刻で判定する', () => {
    // 2026-07-10 は金曜
    expect(isNyWeekendClosed(Date.UTC(2026, 6, 10, 20, 59))).toBe(false); // 金 16:59 EDT
    expect(isNyWeekendClosed(Date.UTC(2026, 6, 10, 21, 0))).toBe(true); // 金 17:00 EDT
    expect(isNyWeekendClosed(Date.UTC(2026, 6, 12, 20, 59))).toBe(true); // 日 16:59 EDT
    expect(isNyWeekendClosed(Date.UTC(2026, 6, 12, 21, 0))).toBe(false); // 日 17:00 EDT
  });
});
