// 価格の鮮度の判定（アラート Worker 用）。
// 週末・祝日・年末年始の休場や、金の毎日の休み（日本時間の朝 1 時間ほど）の間、Yahoo Finance は
// 最後に取引された足をそのまま返す。止まった足で判定すると、RR好機やローリバのタッチの条件を満たしたままになり、
// 休み（クールダウン）が明けるたびに同じ通知が繰り返し届いてしまう。
// そこで「最後に価格が付いた時刻」が古ければ、そのペアはその回の判定を見送る。
// 曜日や時刻を決め打ちしないので、祝日や夏時間の切り替えにもそのまま効く。
// 念のため、FX・金の週末の休場（ニューヨーク時間の金曜 17 時〜日曜 17 時）は、価格の時刻に関係なく判定しない
// （isNyWeekendClosed）。Yahoo が週末に新しい時刻を返しても、週末の通知は止まる。

/** これより古ければ「市場が閉まっている（価格が止まっている）」とみなす。 */
export const MAX_QUOTE_AGE_MS = 30 * 60 * 1000;

/**
 * 最後に価格が付いた時刻（epoch ミリ秒）が古いか。
 * 時刻が分からないとき（null・NaN）は判定できないので「古くない」とし、従来どおり判定を続ける。
 * 未来の時刻（時計のずれ）も古くないとする。
 */
export function isQuoteStale(lastAtMs: number | null | undefined, nowMs: number, maxAgeMs = MAX_QUOTE_AGE_MS): boolean {
  if (lastAtMs == null || !Number.isFinite(lastAtMs)) return false;
  return nowMs - lastAtMs > maxAgeMs;
}

/**
 * Yahoo Finance の chart 応答から「最後に価格が付いた時刻」（epoch ミリ秒）を取り出す。
 * meta.regularMarketTime（UNIX 秒）を優先し、無ければ足の時刻（timestamp 配列）の最後を使う。どちらも無ければ null。
 */
export function yahooLastTradeMs(meta: { regularMarketTime?: unknown } | undefined, timestamps: readonly unknown[] | undefined): number | null {
  const rmt = Number(meta?.regularMarketTime);
  if (Number.isFinite(rmt) && rmt > 0) return rmt * 1000;
  for (let i = (timestamps?.length ?? 0) - 1; i >= 0; i--) {
    const t = Number(timestamps![i]);
    if (Number.isFinite(t) && t > 0) return t * 1000;
  }
  return null;
}

/** ログ用: 何分前に止まったか（例: "1440分前"）。 */
export function quoteAgeLabel(lastAtMs: number, nowMs: number): string {
  return `${Math.max(0, Math.round((nowMs - lastAtMs) / 60_000))}分前`;
}

const NY_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: 'numeric',
  hourCycle: 'h23',
});

/**
 * FX・金の週末の休場中か（ニューヨーク時間の金曜 17:00 〜 日曜 17:00）。
 * FX は NY の金曜 17 時に閉まり日曜 17 時に開く。金先物（CME）は日曜 18 時に開くが、その 1 時間は isQuoteStale で止まる。
 * ニューヨークの時間帯で計算するので、夏時間の切り替えでもずれない。
 */
export function isNyWeekendClosed(nowMs: number): boolean {
  const parts = NY_PARTS.formatToParts(new Date(nowMs));
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  if (!Number.isFinite(hour)) return false;
  if (weekday === 'Sat') return true;
  if (weekday === 'Fri') return hour >= 17;
  if (weekday === 'Sun') return hour < 17;
  return false;
}
