// 経済指標の AI 解説（ニュースページの経済指標タブで、行をタップしたときに出す）。
// 予想と前回の比較・上振れ／下振れのシナリオ・アプリ内の状況（予測の買い%・通貨強弱）との関連を、
// Workers AI に厳密な JSON で書かせる。プロンプトの組み立てと応答の読み取りは、副作用のない純関数にしてここに置く。
// 解説は参考情報であり投資助言ではない（画面にも明記する）。
import type { EconEvent } from './news';
import type { PairSignal, SignalPair } from './signal';

/** 解説の本文。AI の応答を読み取れたときだけ作る。 */
export interface EconExplain {
  comparison: string; // 予想と前回の比較（市場が何を織り込んでいるか）
  upside: string; // 予想より強い結果のときの動き方
  downside: string; // 予想より弱い結果のときの動き方
  context: string; // アプリ内の状況（予測・通貨強弱）との関連と、注意するペア
}

/** 解説に添えるアプリ内の状況。 */
export interface EconContext {
  signals: { pair: SignalPair; buyPct: number; confidence: number }[]; // その通貨を含むペアの予測
  strength: { currency: string; score: number }[]; // 当日の通貨強弱（強い順）
}

/** API で返す形。 */
export interface EconExplainResponse {
  event: EconEvent;
  explain: EconExplain;
  context: EconContext;
  generatedAt: number;
}

/** 指標を指す鍵（日時・通貨・指標名）。予想や前回が変わっても同じ指標を指す。 */
export function econEventKey(e: Pick<EconEvent, 'date' | 'country' | 'title'>): string {
  return `${e.date}|${e.country}|${e.title}`;
}

/** 解説の控えの鍵。予想・前回が変われば別の控えにする（古い数字の解説を出さないため）。 */
export function econExplainCacheKey(e: EconEvent): string {
  return `econx:${econEventKey(e)}|${e.forecast}|${e.previous}`;
}

/** その通貨を含むペア（XAU/USD は USD の指標に含める）。 */
export function pairsForCurrency(currency: string, pairs: readonly SignalPair[]): SignalPair[] {
  return pairs.filter((p) => p.split('/').includes(currency));
}

/** ニュースの予測と通貨強弱から、その指標に関係する状況だけを取り出す。 */
export function buildEconContext(
  currency: string,
  signals: readonly PairSignal[],
  strength: readonly { currency: string; changePct: number }[],
): EconContext {
  const related = new Set(pairsForCurrency(currency, signals.map((s) => s.pair)));
  return {
    signals: signals
      .filter((s) => related.has(s.pair))
      .map((s) => ({ pair: s.pair, buyPct: Math.round(s.buyPct), confidence: Math.round(s.confidence * 100) / 100 })),
    strength: [...strength]
      .filter((s) => Number.isFinite(s.changePct))
      .sort((a, b) => b.changePct - a.changePct)
      .map((s) => ({ currency: s.currency, score: Math.round(s.changePct * 100) / 100 })),
  };
}

const JST = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const fmtWhen = (date: string): string => {
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? date : `${JST.format(d)} JST`;
};

/** AI へ渡す指示。厳密な JSON（4 つの文字列）だけを返させる。 */
export function buildEconExplainPrompt(e: EconEvent, ctx: EconContext): string {
  const signalLines = ctx.signals.length
    ? ctx.signals.map((s) => `- ${s.pair}: 買い${s.buyPct}%（売り${100 - s.buyPct}%）・確信度${s.confidence}`).join('\n')
    : '- （該当ペアの予測なし）';
  const strengthLines = ctx.strength.length
    ? ctx.strength.map((s) => `${s.currency} ${s.score > 0 ? '+' : ''}${s.score}`).join(' / ')
    : '（データなし）';
  return [
    '次の経済指標について、FX トレーダー向けに日本語で解説してください。',
    '',
    '# 指標',
    `- 通貨: ${e.country}`,
    `- 指標名: ${e.title}`,
    `- 発表: ${fmtWhen(e.date)}`,
    `- 予想: ${e.forecast || '不明'}`,
    `- 前回: ${e.previous || '不明'}`,
    '',
    `# このアプリの予測（${e.country} を含むペア。ニュースと値動きから推定した買い%）`,
    signalLines,
    '',
    '# 当日の通貨強弱（0 が中立。プラスほど買われている）',
    strengthLines,
    '',
    '# 書くこと（各 2〜3 文。断定は避け、「〜しやすい」「〜の可能性」で）',
    '- comparison: 予想と前回の比較。予想は前回より強いか弱いか、市場が何を織り込んでいるか。数字が不明なら一般論で。',
    `- upside: 結果が予想より強かった（上振れ）とき、${e.country} と関連ペアがどちらに動きやすいか。`,
    `- downside: 結果が予想より弱かった（下振れ）とき、${e.country} と関連ペアがどちらに動きやすいか。`,
    '- context: 上の予測と通貨強弱を踏まえ、発表で予測どおりに伸びやすいペア・逆に振れやすいペアなど、注意すべきペア。発表前後はスプレッドが広がりやすい点にも触れる。',
    '',
    '次の JSON だけを返してください（前後に文章や ``` を付けない）:',
    '{"comparison":"…","upside":"…","downside":"…","context":"…"}',
  ].join('\n');
}

const MAX_LEN = 600;

const extractJson = (raw: string): unknown => {
  const cleaned = raw.replace(/```json\s*|```/gi, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
};

const field = (o: Record<string, unknown>, k: string): string => {
  const v = o[k];
  return typeof v === 'string' ? v.trim().slice(0, MAX_LEN) : '';
};

/** AI の応答（文字列でもオブジェクトでも）を読み取る。比較とシナリオが揃わなければ null。 */
export function parseEconExplain(raw: unknown): EconExplain | null {
  const parsed = typeof raw === 'string' ? extractJson(raw) : raw;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  const out: EconExplain = {
    comparison: field(o, 'comparison'),
    upside: field(o, 'upside'),
    downside: field(o, 'downside'),
    context: field(o, 'context'),
  };
  if (!out.comparison || !out.upside || !out.downside) return null;
  return out;
}
