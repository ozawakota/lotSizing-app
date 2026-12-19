/// <reference types="@cloudflare/workers-types" />
// 通貨強弱 Cloudflare Worker（Cron + KV キャッシュ / OANDA式・累積対数）
// 設計: docs/adr/0005-currency-strength-oanda-cumulative-log.md
//
// - scheduled(): 2つの Cron。
//     "0 0 * * *"    → 日足シリーズ(daily)を更新（年初起点用、1日1回）
//     "0 *\/2 * * *" → 15分足シリーズ(intraday)を更新（4時間前/当日用、2時間ごと）
//   いずれも Twelve Data から7ペアの時系列を取得し KV に保存。失敗時は前回値を保持。
// - fetch(): KV の intraday/daily を返すだけ（無ければ初回のみ算出）。クライアントが
//   起点を選んで累積対数強弱を計算・折れ線表示する。
//
// 強弱の計算式はフロントと共有: ../../src/lib/strength.ts（computeCumulativeStrength）
import { computeCumulativeStrength, findStartIndex, type JpyPairCurrency, type RateSeries } from '../../src/lib/strength';
import { sessionStatusText } from '../../src/lib/session';
// 取引量・センチメント(/flow)のロジック/型もフロントと共有: ../../src/lib/flow.ts
import {
  FLOW_PAIRS,
  computeDelta,
  COT_CONTRACT_CODES,
  classifyOi,
  cotIsBehind,
  expectedCotReportDate,
  mergeGoldOiDay,
  type GoldNet,
  type GoldOi,
  type GoldOiDay,
  normalizeNet,
  toPairCot,
  toPairFlow,
  updatePeak,
  type CotCurrency,
  type FlowPair,
  type FlowSnapshot,
  type PairFlow,
  type VolumePeak,
} from '../../src/lib/flow';
// /news の為替ニュース＋売買シグナルのロジック/型もフロントと共有。
import { filterEconEvents, formatEconDigest, parseRssItems, type EconEvent, type NewsItem } from '../../src/lib/news';
import {
  buildEconContext,
  buildEconExplainPrompt,
  econEventKey,
  econExplainCacheKey,
  parseEconExplain,
  type EconExplainResponse,
} from '../../src/lib/econExplain';
// 五十日・月末・季節性などのアノマリー判定（フロントの為替ニュースタブと共有）。
import { detectAnomalies, formatAnomalyDigest, type Anomaly } from '../../src/lib/anomaly';
// ダウ理論の判定（TF分析・好機ボード・RR好機通知の RR の方向に使う）と、TF分析の抵抗帯。
import { analyzeDow, dowDirection, fibLevels, type DowAnalysis } from '../../src/lib/dow';
// エッジページ（RR好機ボード）の損切り・目標の帯合わせと総合スコア。
import { cardsFromMtf } from '../../src/lib/rankingCards';
import { buildSrZones, type LevelSource, type SrZone } from '../../src/lib/srZones';
// ローソク足パターン（ピンバー/包み足）検出をエッジ分析のロジックから共有流用。
import { type OhlcCandle } from '../../src/lib/edge';
// エントリーサイン（押し目/戻り/反転警戒）の純粋ロジック。
import { computeMaLines, computeMaSet, type MaLines, type MaSet } from '../../src/lib/entrySignal';
import { assessEntryTiming, type EntryTiming } from '../../src/lib/entryTiming';
import { stopEntryForAnalysis, type StopEntryPlan } from '../../src/lib/zoneBreak';
// TF分析カードのローソク足パターン読み（質・場所・確定/否定）。フロントと共有。
// 4時間足の出来高インジケーター(/volume)。フロントと共有。
import {
  VOLUME_SOURCES,
  computeVolumeIndicators,
  computeVolumeProfile,
  mapProfile,
  profileLevels,
  type PairVolume,
  type VolumeProfile,
  type VolumeSnapshot,
} from '../../src/lib/volume';
import { fetchGoldSpot } from '../../src/lib/goldSpot';
// 東京・ロンドン・NY の動きの予想の材料（セッションのくせ・出来高の抵抗線）はフロントと共有。
import { priceRefs, sessionStats, type HourBar, type SessionsPayload, type VolumeLevel } from '../../src/lib/sessionForecast';
import {
  PATTERN_WINDOW_BARS,
  applyPatternToRr,
  patternDetail,
  pickValidPattern,
  readCandlePatterns,
  type PatternRead,
} from '../../src/lib/candleRead';
// RR好機ボード（エッジページ）の型・整形をフロントと共有。
import { RANKING_PAIRS, sortCards, type RrBoardSnapshot, type RrCard } from '../../src/lib/ranking';
import {
  SIGNAL_PAIRS,
  buildJevRequest,
  buildSignalPrompt,
  computeRecentTrend,
  parseJevAnswers,
  parseSignalResponse,
  type PairSignal,
  type PairTrend,
} from '../../src/lib/signal';
import {
  accuracyStats,
  blendSignal,
  blendWeights,
  evaluateHistory,
  makeRecord,
  priceSignals,
  type ForecastAccuracy,
  type ForecastRecord,
} from '../../src/lib/forecast';
// 推定オーダーブック（自作の板情報）の型・推定ロジックはフロントと共有。
import type { BookSide, OrderBookPayload } from '../../src/lib/orderBook';
import {
  estimateOrderBook,
  positionBookFromRecords,
  MIN_POSITION_RECORDS,
  snapshotTime,
  POSITION_HALF_LIFE_H,
  SNAPSHOT_INTERVAL_MS,
  type FlowRecord,
} from '../../src/lib/estimatedBook';
// 個人の建玉の毎時の記録（推定ポジションブック用）は Turso（libSQL）に置く。
import { createClient, type Client } from '@libsql/client/web';
// システムエラーの通知（ヘッダーの ⚠ → モーダル）。判定・整形はフロントと共有。
import {
  activeIssues,
  classifyJevError,
  clearKinds,
  ISSUE_META,
  JEV_KINDS,
  upsertIssue,
  type IssueKind,
  type SystemIssue,
  type SystemStatusPayload,
} from '../../src/lib/systemStatus';
// 損切り提案のロジック/型もフロントと共有。
import {
  computeStructuralStop,
  higherStopLevels,
  rrTargetSwings,
  RR_MIN,
  RR_MIN_DIRECTION_PROB,
  typicalSpreadPips,
  pipSize,
  SL_TIMEFRAMES,
  YAHOO_INTERVAL,
  YAHOO_SYMBOL,
  alignmentLabel,
  assessRiskReward,
  buildPaJevRequest,
  buildPaPrompt,
  buildSessionJevRequest,
  computeStopLoss,
  computeStructure,
  parseBreakoutJev,
  parsePaAi,
  parsePaJev,
  parseSessionJev,
  volumeAnchoredLevel,
  futuresLevelToSpot,
  computeStochastic,
  computeRsi,
  scoreRoleReversal,
  VOLUME_SYMBOL,
  type BreakoutProb,
  type RoleReversal,
  type PaContext,
  type StochReading,
  type Candle,
  type PaResult,
  type RrSetup,
  type SessionOutlook,
  type SessionState,
  type SlDirection,
  type SlStructure,
  type SlSuggestion,
  type SlTimeframe,
} from '../../src/lib/stoploss';

interface Env {
  TWELVE_DATA_API_KEY: string;
  STRENGTH_KV: KVNamespace;
  // /flow のリテールセンチメント用（Myfxbook 無料アカウント）。wrangler secret で登録。
  MYFXBOOK_EMAIL: string;
  MYFXBOOK_PASSWORD: string;
  // /news の要約・シグナル用。Workers AI バインディング（無料枠 10k Neurons/日）。
  AI: Ai;
  // シグナル算出エンジン切替: 未設定/"workers-ai" で Workers AI、"jev" で Jev(typesafe.ai)。
  SIGNAL_ENGINE?: string;
  TYPESAFE_API_KEY?: string; // Jev 利用時のみ（wrangler secret）
  // 個人の建玉（Myfxbook）の毎時の記録先（Turso / libSQL）。/orderbook の推定ポジションブックに使う。wrangler secret で登録。
  // 未設定なら記録せず、/orderbook は注文の推定（価格の構造から）だけを返す。
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
}

const PAIRS: JpyPairCurrency[] = ['USD', 'EUR', 'GBP', 'AUD', 'NZD', 'CAD', 'CHF'];

const KV_INTRADAY = 'intraday';
const KV_NEWS_HIST = 'news:hist'; // ニュースの予測の記録（答え合わせ・的中率用。HISTORY_DAYS 日ぶん）
const KV_DAILY = 'daily';
// /flow 用のキャッシュキー。
const KV_FLOW = 'flow';
const KV_MFB_SESSION = 'mfb_session';
const KV_FLOW_PEAKS = 'flow_peaks'; // ペアごとの合計取引量ピーク（記録開始以降・自前蓄積）
const KV_COT = 'cot'; // 投機筋（CFTC COT）の通貨別ネット（週次・自前キャッシュ）

// 1回の /flow 更新で取得するスポットレートの上限（Twelve Data 8 credits/分 制限の回避）。
const MAX_RATE_FETCH = 7;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

interface TwelveDataValue {
  datetime: string;
  close: string;
}
interface TwelveDataNode {
  status?: string;
  message?: string;
  values?: TwelveDataValue[];
}

// Twelve Data から7ペア＋XAU/USD の時系列を一括取得し、datetime で揃えた RateSeries を作る。
// ゴールドは XAU/JPY = XAU/USD × USD/JPY で合成し rates.XAU に格納（独立したゴールド線用）。
// 7ペアが揃えば成立とし、XAU/USD の欠落時は rates.XAU を省略（7通貨の強弱には影響させない）。
const fetchSeries = async (env: Env, interval: string, outputsize: number): Promise<RateSeries> => {
  const symbols = [...PAIRS.map((c) => `${c}/JPY`), 'XAU/USD'];
  const url =
    'https://api.twelvedata.com/time_series' +
    `?symbol=${encodeURIComponent(symbols.join(','))}` +
    `&interval=${encodeURIComponent(interval)}` +
    `&outputsize=${outputsize}` +
    '&timezone=Asia/Tokyo' +
    `&apikey=${encodeURIComponent(env.TWELVE_DATA_API_KEY)}`;

  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text) as Record<string, TwelveDataNode> & { code?: number; message?: string };
  if (typeof parsed.code === 'number' && parsed.message) {
    throw new Error(`Twelve Data ${parsed.code}: ${parsed.message}`);
  }

  // シンボルごとに datetime→close のマップを作る
  const maps: Record<JpyPairCurrency, Map<string, number>> = {} as Record<JpyPairCurrency, Map<string, number>>;
  for (const c of PAIRS) {
    const node = parsed[`${c}/JPY`];
    if (!node || node.status !== 'ok' || !node.values || node.values.length < 2) {
      throw new Error(`系列不足: ${c}/JPY (${node?.message ?? 'no data'})`);
    }
    const m = new Map<string, number>();
    for (const v of node.values) {
      const close = parseFloat(v.close);
      if (!Number.isNaN(close) && close > 0) m.set(v.datetime, close);
    }
    maps[c] = m;
  }

  // 全ペアに存在する datetime のみ（昇順）を採用して整列
  const first = maps[PAIRS[0]];
  const datetimes = [...first.keys()]
    .filter((dt) => PAIRS.every((c) => maps[c].has(dt)))
    .sort();
  if (datetimes.length < 2) throw new Error('共通の時系列が不足');

  const rates: Record<JpyPairCurrency, number[]> & { XAU?: number[] } = {} as Record<
    JpyPairCurrency,
    number[]
  >;
  for (const c of PAIRS) rates[c] = datetimes.map((dt) => maps[c].get(dt) as number);

  // ゴールド: XAU/USD を取得できていれば XAU/JPY = XAU/USD × USD/JPY を合成し rates.XAU に格納。
  // ゴールドと為替は休場日がずれ datetime が完全一致しないため、採用済み datetimes に対して
  // 前方補完（欠損は直近の既知値、先頭欠損は最初の既知値）して整列する。1つも無ければ省略。
  const xauNode = parsed['XAU/USD'];
  if (xauNode && xauNode.status === 'ok' && xauNode.values && xauNode.values.length >= 2) {
    const xauMap = new Map<string, number>();
    for (const v of xauNode.values) {
      const close = parseFloat(v.close);
      if (!Number.isNaN(close) && close > 0) xauMap.set(v.datetime, close);
    }
    // 前方補完：各 datetime に XAU/USD があれば採用、無ければ直近の既知値を引き継ぐ。
    const xauUsd: (number | null)[] = [];
    let last: number | null = null;
    for (const dt of datetimes) {
      const v = xauMap.get(dt);
      if (v != null) last = v;
      xauUsd.push(last);
    }
    // 先頭の未確定（最初の既知値より前）を最初の既知値でバックフィル。
    const firstKnown = xauUsd.find((v) => v != null) ?? null;
    if (firstKnown != null) {
      rates.XAU = datetimes.map((_, i) => (xauUsd[i] ?? firstKnown) * rates.USD[i]);
    }
  }

  return { interval, datetimes, rates };
};

const updateIntraday = async (env: Env): Promise<RateSeries> => {
  const series = await fetchSeries(env, '15min', 130); // 約32時間分（当日＋4時間前をカバー）
  await env.STRENGTH_KV.put(KV_INTRADAY, JSON.stringify(series));
  // ニュースの予測の答え合わせ（ページが開かれなくても、答えの足が系列から外れる前に判定しておく）。
  try {
    const raw = await env.STRENGTH_KV.get(KV_NEWS_HIST);
    if (raw) {
      const before = JSON.parse(raw) as ForecastRecord[];
      const after = evaluateHistory(before, series, Date.now());
      if (JSON.stringify(after) !== raw) await env.STRENGTH_KV.put(KV_NEWS_HIST, JSON.stringify(after));
    }
  } catch (e) {
    console.error('予測の答え合わせ 失敗:', e);
  }
  return series;
};

const updateDaily = async (env: Env): Promise<RateSeries> => {
  const series = await fetchSeries(env, '1day', 300); // 約1年分（年初起点をカバー）
  await env.STRENGTH_KV.put(KV_DAILY, JSON.stringify(series));
  return series;
};

// ---------------------------------------------------------------------------
// /flow: 取引量・センチメント（Myfxbook Community Outlook の実建玉 volume に一本化）
// ---------------------------------------------------------------------------
// Twelve Data の tick volume は FX では常に 0 で使えなかったため、取引量は
// Myfxbook の longVolume / shortVolume（買い量 / 売り量）を用いる。

// FlowPair('USD/JPY') → Myfxbook のシンボル名('USDJPY')。
const MFB_SYMBOL: Record<FlowPair, string> = {
  'USD/JPY': 'USDJPY',
  'EUR/JPY': 'EURJPY',
  'GBP/JPY': 'GBPJPY',
  'AUD/JPY': 'AUDJPY',
  'NZD/JPY': 'NZDJPY',
  'CAD/JPY': 'CADJPY',
  'CHF/JPY': 'CHFJPY',
  'EUR/USD': 'EURUSD',
  'GBP/USD': 'GBPUSD',
  'AUD/USD': 'AUDUSD',
  'XAU/USD': 'XAUUSD',
};

interface MfbOutlookSymbol {
  name: string;
  longPercentage: number | string;
  shortPercentage: number | string;
  longVolume: number | string;
  shortVolume: number | string;
  avgLongPrice?: number | string; // 買いポジションの平均取得価格
  avgShortPrice?: number | string; // 売りポジションの平均取得価格
}

// Myfxbook にログインして session を取得し KV にキャッシュする。
const myfxbookLogin = async (env: Env): Promise<string> => {
  const url =
    'https://www.myfxbook.com/api/login.json' +
    `?email=${encodeURIComponent(env.MYFXBOOK_EMAIL)}` +
    `&password=${encodeURIComponent(env.MYFXBOOK_PASSWORD)}`;
  const res = await fetch(url);
  const data = (await res.json()) as { error: boolean; message: string; session?: string };
  if (data.error || !data.session) throw new Error(`Myfxbook login失敗: ${data.message}`);
  await env.STRENGTH_KV.put(KV_MFB_SESSION, data.session);
  return data.session;
};

// Community Outlook（全シンボルの long/short % と volume）を取得する。
const fetchOutlook = async (session: string): Promise<MfbOutlookSymbol[]> => {
  const url = `https://www.myfxbook.com/api/get-community-outlook.json?session=${encodeURIComponent(session)}`;
  const res = await fetch(url);
  const data = (await res.json()) as { error: boolean; message: string; symbols?: MfbOutlookSymbol[] };
  if (data.error) throw new Error(`Myfxbook outlook失敗: ${data.message}`);
  return data.symbols ?? [];
};

// 指定ペアの現在スポットレートを Twelve Data から取得する（1ペア=1クレジット）。
// レスポンスは複数シンボルで { "USD/JPY": { price }, ... }、単一で { price }。
const fetchSpotRates = async (env: Env, pairs: FlowPair[]): Promise<Partial<Record<FlowPair, number>>> => {
  const out: Partial<Record<FlowPair, number>> = {};
  if (pairs.length === 0) return out;
  const url =
    'https://api.twelvedata.com/price' +
    `?symbol=${encodeURIComponent(pairs.join(','))}` +
    `&apikey=${encodeURIComponent(env.TWELVE_DATA_API_KEY)}`;
  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) throw new Error(`Twelve Data price HTTP ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (pairs.length === 1) {
    const p = Number((parsed as { price?: string }).price);
    if (!Number.isNaN(p)) out[pairs[0]] = p;
    return out;
  }
  for (const pair of pairs) {
    const node = parsed[pair] as { price?: string } | undefined;
    const p = Number(node?.price);
    if (!Number.isNaN(p)) out[pair] = p;
  }
  return out;
};

// 建玉情報(PairFlow)を取得して KV にキャッシュする。あわせて合計取引量のピーク
// （記録開始以降の最大 + その日時 + スポットレート）を自前で蓄積する。
// session 切れ時は再ログインして一度だけ再試行。
const updateFlow = async (env: Env): Promise<PairFlow[]> => {
  let symbols: MfbOutlookSymbol[];
  try {
    const cached = await env.STRENGTH_KV.get(KV_MFB_SESSION);
    const session = cached ?? (await myfxbookLogin(env));
    symbols = await fetchOutlook(session);
  } catch {
    // session 無効 or 失効 → 再ログインしてリトライ
    const session = await myfxbookLogin(env);
    symbols = await fetchOutlook(session);
  }

  const byName = new Map(symbols.map((s) => [s.name, s]));

  // 現在の建玉と合計取引量を集計。
  const base: {
    pair: FlowPair;
    longPct: number;
    shortPct: number;
    longVolume: number;
    shortVolume: number;
    total: number;
    avgLongPrice?: number;
    avgShortPrice?: number;
  }[] = [];
  // 平均取得価格（無い・0・数値でないときは使わない）。
  const avgPrice = (v: number | string | undefined): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  for (const pair of FLOW_PAIRS) {
    const s = byName.get(MFB_SYMBOL[pair]);
    if (!s) continue;
    const longPct = Number(s.longPercentage);
    const shortPct = Number(s.shortPercentage);
    const longVolume = Number(s.longVolume);
    const shortVolume = Number(s.shortVolume);
    if ([longPct, shortPct, longVolume, shortVolume].some((n) => Number.isNaN(n))) continue;
    base.push({
      pair,
      longPct,
      shortPct,
      longVolume,
      shortVolume,
      total: longVolume + shortVolume,
      avgLongPrice: avgPrice(s.avgLongPrice),
      avgShortPrice: avgPrice(s.avgShortPrice),
    });
  }
  if (base.length === 0) throw new Error('建玉データが取得できませんでした');

  // 推定ポジションブック用に、建玉を Turso に記録（未設定なら何もしない。失敗しても /flow は続ける）。
  try {
    await recordFlowSnapshots(env, base);
  } catch (e) {
    console.error('/flow 建玉の記録（Turso）失敗:', e);
  }

  // 前回スナップショット(KV_FLOW)を読み、ペアごとの前回合計取引量をマップ化（前回比デルタ用）。
  // 上書き前に読むことで「今回 − 前回」を算出できる。初回は空マップ＝delta無し。
  const prevFlow = JSON.parse((await env.STRENGTH_KV.get(KV_FLOW)) ?? '[]') as PairFlow[];
  const prevTotals = new Map<FlowPair, number>(prevFlow.map((p) => [p.pair, p.longVolume + p.shortVolume]));

  // 既存ピークを読み込み、新ピーク候補を抽出。
  const prevPeaks = JSON.parse((await env.STRENGTH_KV.get(KV_FLOW_PEAKS)) ?? '{}') as Partial<Record<FlowPair, VolumePeak>>;
  const candidates = base
    .filter((b) => b.total > (prevPeaks[b.pair]?.volume ?? -Infinity))
    .sort((a, b) => b.total - a.total)
    .slice(0, MAX_RATE_FETCH); // 分次クレジット制限を超えないよう上限。残りは次回更新で処理。

  // 新ピークのペアだけスポットレートを取得（失敗しても致命的にしない）。
  let rates: Partial<Record<FlowPair, number>> = {};
  if (candidates.length > 0) {
    try {
      rates = await fetchSpotRates(env, candidates.map((c) => c.pair));
    } catch (e) {
      console.error('/flow スポットレート取得 失敗（rate=null で記録）:', e);
    }
  }

  const now = new Date().toISOString();
  const candidateSet = new Set(candidates.map((c) => c.pair));
  const peaks: Partial<Record<FlowPair, VolumePeak>> = { ...prevPeaks };
  for (const c of candidates) {
    peaks[c.pair] = updatePeak(prevPeaks[c.pair], c.total, now, rates[c.pair] ?? null);
  }
  await env.STRENGTH_KV.put(KV_FLOW_PEAKS, JSON.stringify(peaks));

  const result: PairFlow[] = base.map((b) => ({
    ...toPairFlow(b.pair, b.longPct, b.shortPct, b.longVolume, b.shortVolume),
    // 個人の買い・売りの平均取得価格（TF分析のチャートの背景に描く）。
    ...(b.avgLongPrice != null ? { avgLongPrice: b.avgLongPrice } : {}),
    ...(b.avgShortPrice != null ? { avgShortPrice: b.avgShortPrice } : {}),
    // 上限超過で今回スキップしたペアも、前回ピークがあれば表示する。
    peak: candidateSet.has(b.pair) ? peaks[b.pair] : prevPeaks[b.pair],
    // 前回スナップショット比の合計取引量の動き（初回は undefined）。
    delta: computeDelta(prevTotals.get(b.pair), b.total),
  }));

  // 取得時刻は KV のメタデータに載せる（書き込み回数を増やさない）。/flow が「◯分前に取得」と鮮度の判定に使う。
  await env.STRENGTH_KV.put(KV_FLOW, JSON.stringify(result), { metadata: { at: Date.now() } });
  return result;
};

// ---------------------------------------------------------------------------
// 投機筋（CFTC COT / Legacy 非商業 Non-Commercial）を取得・キャッシュする
// ---------------------------------------------------------------------------
// CFTC Socrata Open Data API（Legacy Futures-only, resource 6dca-aqww）から
// 各通貨先物＋金＋USDインデックスの非商業ネットを取得し、正規化して KV に保存。
// 週次データ（毎週金曜に火曜時点を発表）のため、毎時 /flow cron では「6h超古い時だけ」更新する。
const CFTC_URL = 'https://publicreporting.cftc.gov/resource/6dca-aqww.json';
const COT_UA = 'Mozilla/5.0 (compatible; lotsizing-cot/1.0)';

// CFTC Legacy コントラクトコードは src/lib/flow.ts の COT_CONTRACT_CODES（バックテストと共有）。
const COT_CODE = COT_CONTRACT_CODES;

interface CftcRow {
  cftc_contract_market_code: string;
  report_date_as_yyyy_mm_dd: string;
  noncomm_positions_long_all: string;
  noncomm_positions_short_all: string;
  change_in_noncomm_long_all: string;
  change_in_noncomm_short_all: string;
}

// KV に保存する投機筋キャッシュ（通貨別の正規化ネット・当週/前週）。
interface CotCache {
  reportDate: string; // CFTC 報告日（ISO8601・火曜時点）
  updatedAt: string; // Worker が取得した時刻（ISO8601）
  net: Partial<Record<CotCurrency, number>>; // 当週の正規化ネット
  prevNet: Partial<Record<CotCurrency, number>>; // 前週の正規化ネット（change列から復元）
  gold?: GoldNet; // 金先物の投機筋ネット（枚数）。取引量ページの XAU/USD に枚数で出す
}

// CFTC から対象コントラクトの最新行を取得し、通貨別の正規化ネットに変換する。
const fetchCot = async (): Promise<CotCache> => {
  const codes = Object.values(COT_CODE)
    .map((c) => `'${c}'`)
    .join(',');
  const params = new URLSearchParams({
    $select:
      'cftc_contract_market_code,report_date_as_yyyy_mm_dd,noncomm_positions_long_all,noncomm_positions_short_all,change_in_noncomm_long_all,change_in_noncomm_short_all',
    $where: `cftc_contract_market_code in(${codes})`,
    $order: 'report_date_as_yyyy_mm_dd DESC',
    $limit: '60',
  });
  const res = await fetch(`${CFTC_URL}?${params.toString()}`, { headers: { 'User-Agent': COT_UA } });
  if (!res.ok) throw new Error(`CFTC HTTP ${res.status}`);
  const rows = (await res.json()) as CftcRow[];

  // コードごとに最新行（DESC 並びの先頭）を採用。
  const latest = new Map<string, CftcRow>();
  for (const r of rows) {
    if (!latest.has(r.cftc_contract_market_code)) latest.set(r.cftc_contract_market_code, r);
  }

  const net: Partial<Record<CotCurrency, number>> = {};
  const prevNet: Partial<Record<CotCurrency, number>> = {};
  let reportDate = '';
  let gold: GoldNet | undefined;
  for (const [cur, code] of Object.entries(COT_CODE) as [CotCurrency, string][]) {
    const r = latest.get(code);
    if (!r) continue;
    const long = Number(r.noncomm_positions_long_all);
    const short = Number(r.noncomm_positions_short_all);
    if (Number.isNaN(long) || Number.isNaN(short)) continue;
    net[cur] = normalizeNet(long, short);
    const chLong = Number(r.change_in_noncomm_long_all);
    const chShort = Number(r.change_in_noncomm_short_all);
    const hasChange = !Number.isNaN(chLong) && !Number.isNaN(chShort);
    if (hasChange) {
      // 前週 = 当週 − 週次変化（change列）。
      prevNet[cur] = normalizeNet(long - chLong, short - chShort);
    }
    // ゴールドは枚数のまま残す（取引量ページで「買い越し ◯枚」と出す）
    if (cur === 'XAU') {
      gold = { reportDate: r.report_date_as_yyyy_mm_dd, long, short, net: long - short, ...(hasChange ? { change: chLong - chShort } : {}) };
    }
    if (r.report_date_as_yyyy_mm_dd && r.report_date_as_yyyy_mm_dd > reportDate) reportDate = r.report_date_as_yyyy_mm_dd;
  }
  if (Object.keys(net).length === 0) throw new Error('CFTC データが取得できませんでした');
  return { reportDate, updatedAt: new Date().toISOString(), net, prevNet, ...(gold ? { gold } : {}) };
};

// CFTC を取得して KV に保存する。
const updateCot = async (env: Env): Promise<CotCache> => {
  const cot = await fetchCot();
  await env.STRENGTH_KV.put(KV_COT, JSON.stringify(cot));
  return cot;
};

// 大口（CFTC）は発表スケジュール（毎週金曜 15:30 米東部に火曜時点を公表）に合わせて取り直す。
//   - 手元の報告日が発表済みの最新（expectedCotReportDate）と同じなら何もしない（無駄な取得・書き込みをしない）
//   - 古ければ毎時の cron で取りに行き、新しい週が取れたときだけ KV に書く（祝日で発表が遅れても、出た次の回で取れる）
//   - 失敗、または発表から3日たっても新しい週が取れないときは、ヘッダーの「システムの通知」に出す
const COT_LATE_MS = 3 * 24 * 60 * 60 * 1000;
const refreshCotIfStale = async (env: Env): Promise<void> => {
  const now = new Date();
  let cur: CotCache | null = null;
  try {
    const raw = await env.STRENGTH_KV.get(KV_COT);
    cur = raw ? (JSON.parse(raw) as CotCache) : null;
  } catch {
    // 壊れていれば取り直す
  }
  // 最新の週が取れていて、ゴールドの枚数も入っていれば何もしない（枚数が無い古い保存は1回だけ取り直す）
  if (cur && cur.gold && !cotIsBehind(cur.reportDate, now)) return;
  try {
    const cot = await fetchCot();
    if (!cur || cot.reportDate !== cur.reportDate || (!cur.gold && cot.gold)) await env.STRENGTH_KV.put(KV_COT, JSON.stringify(cot));
    const expected = expectedCotReportDate(now);
    if (cotIsBehind(cot.reportDate, now)) {
      // 金曜の発表から3日（＝祝日の振替も過ぎた頃）たっても前の週のままなら知らせる
      const releasedAt = Date.parse(`${expected}T00:00:00Z`) + 3 * 86_400_000 + 20 * 3_600_000; // 金曜 20:00 UTC ごろ
      if (now.getTime() - releasedAt > COT_LATE_MS) {
        await reportIssue(env, 'data_fetch', `[CFTC] ${expected} 時点の発表をまだ取得できていません（手元は ${cot.reportDate.slice(0, 10)}）`);
      }
    } else {
      await resolveIssues(env, ['data_fetch'], (i) => i.detail.startsWith('[CFTC]'));
    }
  } catch (e) {
    console.error('COT 取得 失敗（前回値を保持）:', e);
    await reportIssue(env, 'data_fetch', `[CFTC] 取得に失敗: ${String(e)}`);
  }
};

// ---- ゴールドの日次の大口推定（CME 金先物 GC の建玉の増減 × 値動き）----
// CFTC（週1回）の間を日次で補う。CME の建玉は Worker から直接取ると CME のボット対策で止められるため、
// GitHub Actions（.github/workflows/cme-gold-oi.yml）が本物のブラウザで取得して KV（gold_oi_cme）に置く。
// Worker は毎時それを読み、Yahoo の金先物 GC=F の日足の値動きと合わせて推定し、変わったときだけ gold_oi に書く。
// Actions からの値が届いていない・古い（4日超）・値動きが取れないときは「システムの通知」に [CME] として出す。
const KV_GOLD_OI = 'gold_oi';
const KV_GOLD_OI_CME = 'gold_oi_cme'; // GitHub Actions が書く { date, oi, change, final, fetchedAt }
const CME_STALE_MS = 4 * 24 * 60 * 60 * 1000;
const NY_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
interface CmeGoldOiRaw {
  date: string; // "YYYY-MM-DD"
  oi: number;
  change: number;
  final: boolean;
  fetchedAt: string; // ISO8601
}
const refreshGoldOi = async (env: Env): Promise<void> => {
  try {
    const rawCme = await env.STRENGTH_KV.get(KV_GOLD_OI_CME);
    if (!rawCme) throw new Error('GitHub Actions（cme-gold-oi）からの建玉がまだ届いていません。Actions の実行結果を確認してください');
    const got = JSON.parse(rawCme) as CmeGoldOiRaw;
    if (!got.date || !(got.oi > 0) || typeof got.change !== 'number') throw new Error(`Actions からの建玉の形が想定と違います: ${rawCme.slice(0, 80)}`);
    if (Date.now() - Date.parse(got.fetchedAt) > CME_STALE_MS) {
      throw new Error(`Actions からの建玉が ${got.fetchedAt.slice(0, 10)} から更新されていません（cme-gold-oi の失敗の可能性）`);
    }
    const raw = await env.STRENGTH_KV.get(KV_GOLD_OI);
    const cur: GoldOi = raw ? (JSON.parse(raw) as GoldOi) : { days: [], updatedAt: '' };
    const prev = cur.days.find((d) => d.date === got.date);
    if (prev && prev.oi === got.oi && prev.oiChange === got.change && prev.final === got.final) {
      await resolveIssues(env, ['data_fetch'], (i) => i.detail.startsWith('[CME]'));
      return; // 取り込み済み
    }
    // 値動き: 金先物の日足で、その取引日の終値の前日比
    const { candles } = await fetchYahooCandles('GC=F', '1d', '1mo');
    const idx = candles.findIndex((c) => c.t != null && NY_DATE.format(new Date(c.t * 1000)) === got.date);
    if (idx < 1) throw new Error(`金先物の値動き（${got.date}）が取れませんでした`);
    const priceChange = Math.round((candles[idx].close - candles[idx - 1].close) * 100) / 100;
    const day: GoldOiDay = { date: got.date, oi: got.oi, oiChange: got.change, priceChange, signal: classifyOi(got.change, priceChange, got.oi), final: got.final };
    const r = mergeGoldOiDay(cur.days, day);
    if (r.changed) await env.STRENGTH_KV.put(KV_GOLD_OI, JSON.stringify({ days: r.days, updatedAt: new Date().toISOString() } satisfies GoldOi));
    await resolveIssues(env, ['data_fetch'], (i) => i.detail.startsWith('[CME]'));
  } catch (e) {
    console.error('CME 金先物の建玉 取り込み失敗（前回値を保持）:', e);
    await reportIssue(env, 'data_fetch', `[CME] 金先物の建玉: ${String(e)}`);
  }
};

// /flow のレスポンスを組み立てる。投機筋(COT)も併せて返す。
// 個人の建玉は、ページを見ているときだけ新しくする: 保存から FLOW_FRESH_MS を過ぎていればその場で Myfxbook から取り直す
// （cron は毎時のまま。KV の書き込みはページが開かれたときだけ増える）。同時に何度も取りに行かないよう、isolate 内で間隔を空ける。
const FLOW_FRESH_MS = 10 * 60 * 1000;
let flowRefreshAt = 0;
let cotLazyAt = 0;
const handleFlow = async (env: Env): Promise<Response> => {
  const { value, metadata } = await env.STRENGTH_KV.getWithMetadata<{ at?: number }>(KV_FLOW);
  let pairsRaw = value;
  let flowAt = metadata?.at ?? 0; // 0 = 取得時刻不明（メタデータ導入前のデータ）
  try {
    // 10分を過ぎたら取り直す（平均取得価格が無い古いデータも、ここで新しくなる）
    const stale = !pairsRaw || Date.now() - flowAt >= FLOW_FRESH_MS;
    if (stale && (!pairsRaw || Date.now() - flowRefreshAt >= 60_000)) {
      flowRefreshAt = Date.now();
      pairsRaw = JSON.stringify(await updateFlow(env));
      flowAt = Date.now();
    }
  } catch (e) {
    console.error('/flow 取り直し 失敗（保存済みを返す）:', e);
  }

  if (!pairsRaw) {
    return new Response(
      JSON.stringify({ error: '準備中です。少し待って「更新」を押してください' }),
      { headers: CORS_HEADERS },
    );
  }

  // 投機筋(COT)を読み、無ければ初回のみ lazy 取得。失敗しても建玉情報だけ返す（非致命的）。
  let cot: CotCache | null = null;
  try {
    const cotRaw = (await env.STRENGTH_KV.get(KV_COT)) ?? JSON.stringify(await updateCot(env));
    cot = JSON.parse(cotRaw) as CotCache;
    // 発表済みの新しい週がまだ無ければ、cron を待たずに取りに行く（isolate ごとに1時間に1回まで）
    if ((cotIsBehind(cot.reportDate, new Date()) || !cot.gold) && Date.now() - cotLazyAt >= 60 * 60 * 1000) {
      cotLazyAt = Date.now();
      await refreshCotIfStale(env);
      const again = await env.STRENGTH_KV.get(KV_COT);
      if (again) cot = JSON.parse(again) as CotCache;
    }
  } catch (e) {
    console.error('/flow COT 取得 失敗:', e);
  }

  const pairs = JSON.parse(pairsRaw) as PairFlow[];
  if (cot) {
    for (const p of pairs) {
      const c = toPairCot(cot.net, cot.prevNet, p.pair);
      if (c) p.cot = c;
    }
  }
  // ゴールドの日次の大口推定（無ければ付けない。壊れていても建玉情報は返す）
  let goldOi: GoldOi | null = null;
  try {
    const raw = await env.STRENGTH_KV.get(KV_GOLD_OI);
    if (raw) goldOi = JSON.parse(raw) as GoldOi;
  } catch (e) {
    console.error('/flow gold_oi 読み込み失敗:', e);
  }
  const snapshot: FlowSnapshot = {
    updatedAt: new Date().toISOString(),
    ...(flowAt ? { flowUpdatedAt: new Date(flowAt).toISOString() } : {}),
    pairs,
    ...(cot ? { cotReportDate: cot.reportDate, cotUpdatedAt: cot.updatedAt } : {}),
    ...(goldOi && goldOi.days.length ? { goldOi } : {}),
    ...(cot?.gold ? { goldNet: cot.gold } : {}),
  };
  return new Response(JSON.stringify(snapshot), { headers: CORS_HEADERS });
};

// ---------------------------------------------------------------------------
// /news: 為替ニュースの日本語要約＋売買シグナル%（＋反転/継続）
// ---------------------------------------------------------------------------
// FXStreet RSS（主）/ Investing.com（予備）→ Workers AI で要約＆シグナル。
// オンデマンド＋KVに TTL キャッシュ（新 Cron なし）。シグナルはエンジン切替可能。
const KV_NEWS = 'news';
const NEWS_TTL_MS = 3 * 60 * 60 * 1000; // 3時間（Workers AI の無料枠 1万 neurons/日 を節約するため 60分から延長）
const SUMMARY_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const SIGNAL_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const RSS_FEEDS = ['https://www.fxstreet.com/rss/news', 'https://www.investing.com/rss/forex.rss'];
const NEWS_UA = 'Mozilla/5.0 (compatible; lotsizing-news/1.0)';
// 経済指標の取得元は独自の UA を断ることがあるため、一般的なブラウザの UA で読む。
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 経済指標カレンダー（ForexFactory 週次JSON・キー不要）。High重要度・対象8通貨を加味する。
const ECON_CALENDAR_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

interface NewsPayload {
  generatedAt: number;
  engine: string; // 'workers-ai' | 'jev'
  summary: string;
  signals: PairSignal[]; // ニュース（AI）と値動きを合成した予測（内訳は parts）
  accuracy: ForecastAccuracy | null; // 直近の的中率（記録が無ければ null）
  items: { title: string; link: string; pubDate: string }[];
  calendar: EconEvent[]; // 高重要度の経済指標（今日〜今週・対象8通貨）
  calendarError?: string | null; // 経済指標を取れなかった理由（取れていれば null。手元の控えを出しているときも理由を載せる）
}

// 経済指標カレンダー（ForexFactory の週次 JSON）。
// - 取得元は短時間に何度も読むと断られる（429 や HTML の拒否ページ）ので、取れた週の分を KV（econ_calendar）に
//   控えて 1時間は使い回す。取れなかったときは控えを使い（過ぎた分は毎回落とす）、ヘッダーの「システムの通知」に出す。
// - 以前は失敗すると空配列のままニュースのキャッシュ（3時間）に入り、経済指標のタブが空になっていた。
const KV_ECON = 'econ_calendar';
const ECON_FRESH_MS = 60 * 60 * 1000; // 控えを使い回す時間
const ECON_KEEP_MS = 8 * 24 * 60 * 60 * 1000; // 控えを使ってよい最長（週が替わったら古い控えは使わない）
interface EconCache {
  fetchedAt: number;
  events: EconEvent[]; // その週の High・対象通貨の全件（過ぎた分も含む。読むときに今日以降へ絞る）
}

const fetchEconCalendarRaw = async (): Promise<EconEvent[]> => {
  const res = await fetch(ECON_CALENDAR_URL, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json,text/plain,*/*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 429 ? '（取得回数の制限）' : ''}`);
  const text = await res.text();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('JSON ではない応答（取得元に断られた可能性）');
  }
  if (!Array.isArray(raw)) throw new Error('想定外の形式の応答');
  return filterEconEvents(raw, new Date(0)); // 週の全件（High・対象通貨）
};

// 経済指標（今日以降）と、取れなかったときの理由を返す。force=true なら控えが新しくても取り直す。
const getEconCalendar = async (env: Env, force = false): Promise<{ events: EconEvent[]; error: string | null }> => {
  const now = Date.now();
  let cache: EconCache | null = null;
  try {
    const raw = await env.STRENGTH_KV.get(KV_ECON);
    cache = raw ? (JSON.parse(raw) as EconCache) : null;
  } catch {
    cache = null;
  }
  const usable = cache && now - cache.fetchedAt < ECON_KEEP_MS ? cache : null;
  if (usable && !force && now - usable.fetchedAt < ECON_FRESH_MS) {
    return { events: filterEconEvents(usable.events, new Date(now)), error: null };
  }
  try {
    const events = await fetchEconCalendarRaw();
    await env.STRENGTH_KV.put(KV_ECON, JSON.stringify({ fetchedAt: now, events } satisfies EconCache));
    await resolveIssues(env, ['data_fetch'], (i) => i.detail.startsWith('[経済指標]'));
    return { events: filterEconEvents(events, new Date(now)), error: null };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error('経済指標の取得失敗:', reason);
    await reportIssue(env, 'data_fetch', `[経済指標] ForexFactory から取得できません: ${reason}`);
    if (usable) {
      const ago = Math.round((now - usable.fetchedAt) / 60_000);
      return { events: filterEconEvents(usable.events, new Date(now)), error: `最新の取得に失敗（${reason}）。${ago}分前の控えを表示中` };
    }
    return { events: [], error: `取得に失敗しました（${reason}）` };
  }
};

// RSS を主→予備の順に取得。最初に項目が取れたフィードを採用。
const fetchNewsItems = async (): Promise<NewsItem[]> => {
  for (const url of RSS_FEEDS) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': NEWS_UA } });
      if (!res.ok) continue;
      const items = parseRssItems(await res.text(), 10);
      if (items.length > 0) return items;
    } catch {
      // 次のフィードへ
    }
  }
  throw new Error('ニュースRSSの取得に失敗しました');
};

// Workers AI の応答 response を文字列化（string はそのまま、object は JSON 文字列に）。
const aiText = (r: unknown): string => {
  const resp = (r as { response?: unknown })?.response;
  if (typeof resp === 'string') return resp;
  if (resp == null) return '';
  try {
    return JSON.stringify(resp);
  } catch {
    return '';
  }
};

// Workers AI で日本語要約。econNote（高重要度の経済指標）があれば文脈に加える。
const summarizeNews = async (env: Env, items: NewsItem[], econNote = '', anomalyNote = ''): Promise<string> => {
  const list = items.map((it, i) => `${i + 1}. ${it.title} — ${it.description}`).join('\n');
  const econSection = econNote ? `\n\n# 今週の主要経済指標（高重要度）\n${econNote}` : '';
  const anomalySection = anomalyNote ? `\n\n# いま意識されやすいアノマリー（経験則）\n${anomalyNote}` : '';
  const r = await env.AI.run(SUMMARY_MODEL, {
    messages: [
      { role: 'system', content: 'あなたはFXアナリストです。英語の為替ニュースを日本語で簡潔に要約します。' },
      {
        role: 'user',
        content:
          '次の為替ニュースを日本語で要約してください。全体トレンドを2〜3行、続けて主要トピックを3〜5個の箇条書きで。' +
          '直近に高重要度の経済指標の発表予定があれば、その点にも触れてください。' +
          'アノマリーの一覧があれば、最後に「アノマリー」として、ニュースと合わせてどう意識されそうかを1〜2行で添えてください。' +
          '断定的な予測は避け、事実ベースで。\n\n' +
          list +
          econSection +
          anomalySection,
      },
    ],
  });
  return aiText(r).trim();
};

// シグナル算出（Workers AI）: 厳密JSONを要求し、string/object どちらの応答でもパース。
const computeSignalsWorkersAI = async (
  env: Env,
  items: NewsItem[],
  trends: PairTrend[],
  econNote = '',
  anomalyNote = '',
): Promise<PairSignal[]> => {
  const r = await env.AI.run(SIGNAL_MODEL, {
    messages: [
      { role: 'system', content: 'あなたはFXの短期シグナル推定器です。指示されたJSONのみを厳密に返します。' },
      { role: 'user', content: buildSignalPrompt(items, trends, undefined, econNote, anomalyNote) },
    ],
  });
  // response は文字列・オブジェクトどちらでも来得るため、そのまま parse に委ねる。
  return parseSignalResponse((r as { response?: unknown }).response);
};

// シグナル算出（Jev / typesafe.ai）: 1リクエストに state と全ペア×2問(買い/反転継続)を詰める。
// 買い%=Choice{buy,sell} の buy 確率、反転継続=Choice{continuation,reversal,neutral}。
const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

// ---- システムエラーの記録（/system-status で画面に通知）----
// KV の書き込みを抑えるため、同じ種類は10分に1回だけ保存（upsertIssue）。読み込みは isolate のメモリに1分キャッシュ。
const KV_SYSTEM_ISSUES = 'system_issues';
let systemIssuesMem: { at: number; list: SystemIssue[] } | null = null;
const loadIssues = async (env: Env): Promise<SystemIssue[]> => {
  if (systemIssuesMem && Date.now() - systemIssuesMem.at < 60_000) return systemIssuesMem.list;
  let list: SystemIssue[] = [];
  try {
    const raw = await env.STRENGTH_KV.get(KV_SYSTEM_ISSUES);
    if (raw) list = JSON.parse(raw) as SystemIssue[];
  } catch (e) {
    console.error('system_issues 読み込み失敗:', e);
  }
  systemIssuesMem = { at: Date.now(), list };
  return list;
};
const saveIssues = async (env: Env, list: SystemIssue[]): Promise<void> => {
  systemIssuesMem = { at: Date.now(), list };
  await env.STRENGTH_KV.put(KV_SYSTEM_ISSUES, JSON.stringify(list));
};
// 記録の失敗で本来の処理を止めない。
const reportIssue = async (env: Env, kind: IssueKind, detail: string): Promise<void> => {
  try {
    const r = upsertIssue(await loadIssues(env), kind, detail, Date.now());
    if (r.changed) await saveIssues(env, r.list);
  } catch (e) {
    console.error('system_issues 記録失敗:', e);
  }
};
const resolveIssues = async (env: Env, kinds: IssueKind[], match?: (i: SystemIssue) => boolean): Promise<void> => {
  try {
    const list = await loadIssues(env);
    const targets = list.filter((i) => kinds.includes(i.kind) && (!match || match(i))).map((i) => i.kind);
    if (!targets.length) return;
    const r = clearKinds(list, targets);
    if (r.changed) await saveIssues(env, r.list);
  } catch (e) {
    console.error('system_issues 解消の記録失敗:', e);
  }
};

// Jev 呼び出しの共通部分。失敗は種類（課金・キー・上限・障害）を記録して投げ、成功したら Jev の記録を消す。
type JevAnswers = Record<string, { choice?: string; probabilities?: Record<string, number>; confidence?: number }>;
const callJev = async (env: Env, body: unknown): Promise<JevAnswers | undefined> => {
  if (!env.TYPESAFE_API_KEY) throw new Error('TYPESAFE_API_KEY 未設定');
  let res: Response;
  try {
    res = await fetch(JEV_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.TYPESAFE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    await reportIssue(env, 'jev_down', `通信エラー: ${String(e)}`);
    throw e;
  }
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200);
    await reportIssue(env, classifyJevError(res.status, text), `HTTP ${res.status}: ${text}`);
    throw new Error(`Jev HTTP ${res.status}: ${text}`);
  }
  const data = (await res.json()) as { answers?: JevAnswers };
  await resolveIssues(env, JEV_KINDS);
  return data.answers;
};

// /system-status: 記録されたエラー（24時間以内）＋設定の不足（キー・Turso 未設定）を返す。
const handleSystemStatus = async (env: Env): Promise<Response> => {
  const now = Date.now();
  const issues = activeIssues(await loadIssues(env), now);
  // 設定の不足は記録ではなく毎回その場で判定（時刻は 0 = 設定の問題）
  const configIssue = (kind: IssueKind, detail: string): SystemIssue => ({ kind, ...ISSUE_META[kind], detail, firstAt: 0, lastAt: 0 });
  if (!env.TYPESAFE_API_KEY) issues.push(configIssue('jev_key_missing', 'TYPESAFE_API_KEY が登録されていません'));
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) issues.push(configIssue('turso_missing', 'TURSO_DATABASE_URL / TURSO_AUTH_TOKEN が登録されていません'));
  const body: SystemStatusPayload = { issues, checkedAt: now };
  return new Response(JSON.stringify(body), { headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } });
};

const computeSignalsJev = async (
  env: Env,
  items: NewsItem[],
  trends: PairTrend[],
  econEvents: EconEvent[] = [],
  anomalies: Anomaly[] = [],
): Promise<PairSignal[]> => {
  if (!env.TYPESAFE_API_KEY) throw new Error('SIGNAL_ENGINE=jev ですが TYPESAFE_API_KEY が未設定です');
  const body = { model: 'jev-latest', ...buildJevRequest(items, trends, undefined, econEvents, anomalies) };
  return parseJevAnswers(await callJev(env, body));
};

// エンジン切替。SIGNAL_ENGINE=jev のときは Jev を使い、失敗時は Workers AI にフォールバック。
const computeSignals = async (
  env: Env,
  items: NewsItem[],
  trends: PairTrend[],
  calendar: EconEvent[] = [],
  anomalies: Anomaly[] = [],
): Promise<PairSignal[]> => {
  if (env.SIGNAL_ENGINE === 'jev') {
    try {
      return await computeSignalsJev(env, items, trends, calendar, anomalies);
    } catch (e) {
      console.error('Jev 失敗 → Workers AI にフォールバック:', e);
    }
  }
  return computeSignalsWorkersAI(env, items, trends, formatEconDigest(calendar), formatAnomalyDigest(anomalies));
};

// ニュース取得→要約＆シグナルを算出して KV に保存。
const buildNews = async (env: Env): Promise<NewsPayload> => {
  const items = await fetchNewsItems();

  // 反転/継続判定用の直近トレンドは、強弱用に取得済みの intraday シリーズから求める。
  const intradayRaw = await env.STRENGTH_KV.get(KV_INTRADAY);
  const series = intradayRaw ? (JSON.parse(intradayRaw) as RateSeries) : null;
  const trends = SIGNAL_PAIRS.map((p) => computeRecentTrend(series, p));

  // 経済指標カレンダー（高重要度・今週）。取得失敗は非致命的（控え or 空配列）＝要約/シグナルは従来どおり。
  const { events: calendar, error: calendarError } = await getEconCalendar(env);
  const econNote = formatEconDigest(calendar);
  // 五十日・月末・季節性・指標前後などのアノマリー（経験則）。要約とシグナルの両方に加味する。
  const anomalies = detectAnomalies(new Date(), calendar);

  // 要約とシグナルは独立コール（シグナルだけ後で Jev に差替え可能）。失敗は安全側に倒す。
  const [summary, signals] = await Promise.all([
    summarizeNews(env, items, econNote, formatAnomalyDigest(anomalies)).catch((e) => {
      console.error('/news 要約失敗:', e);
      return '';
    }),
    computeSignals(env, items, trends, calendar, anomalies).catch((e) => {
      console.error('/news シグナル失敗:', e);
      return parseSignalResponse(''); // 全ペア中立で返す
    }),
  ]);

  // 精度向上: 値動きの予測と合成し、過去の予測を答え合わせして的中率と合成の重みを求める。
  const now = Date.now();
  const histRaw = await env.STRENGTH_KV.get(KV_NEWS_HIST);
  let history: ForecastRecord[] = [];
  try {
    history = histRaw ? (JSON.parse(histRaw) as ForecastRecord[]) : [];
  } catch {
    history = [];
  }
  history = evaluateHistory(history, series, now);
  const stats = accuracyStats(history, now);
  const weights = blendWeights(stats);
  const prices = priceSignals(series, SIGNAL_PAIRS);
  const blended = signals.map((s) => blendSignal(s, prices.get(s.pair) ?? null, weights));
  const record = series ? makeRecord(now, series, blended, new Map(signals.map((s) => [s.pair, s.buyPct]))) : null;
  // 同じ足を基準にした記録は1つだけ（短時間に作り直しても重複して数えない）。
  if (record && !history.some((r) => r.baseTime === record.baseTime)) history.push(record);
  await env.STRENGTH_KV.put(KV_NEWS_HIST, JSON.stringify(history));

  const payload: NewsPayload = {
    generatedAt: now,
    engine: env.SIGNAL_ENGINE === 'jev' ? 'jev' : 'workers-ai',
    summary,
    signals: blended,
    accuracy: stats.final.n + stats.news.n + stats.price.n > 0 || history.length > 0 ? { ...stats, weights } : null,
    items: items.map((it) => ({ title: it.title, link: it.link, pubDate: it.pubDate })),
    calendar,
    calendarError,
  };
  await env.STRENGTH_KV.put(KV_NEWS, JSON.stringify(payload));
  return payload;
};

// /econ-explain: 経済指標の AI 解説（ニュースページの経済指標タブで、行をタップしたときに作る）。
// - 指標は ?date=&country=&title= で指し、手元の経済指標カレンダーにあるものだけ解説する（任意の文章を AI に渡さない）。
// - 予想と前回の比較・上振れ／下振れのシナリオ・アプリ内の状況（予測の買い%・当日の通貨強弱）との関連を書かせる。
// - 結果は KV に 3 時間控える（予想・前回が変われば別の控え）。AI の無料枠をほとんど使わない。
const ECON_EXPLAIN_TTL_S = 3 * 60 * 60;
const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });

const handleEconExplain = async (env: Env, reqUrl: URL): Promise<Response> => {
  const want = {
    date: reqUrl.searchParams.get('date') ?? '',
    country: reqUrl.searchParams.get('country') ?? '',
    title: reqUrl.searchParams.get('title') ?? '',
  };
  if (!want.date || !want.country || !want.title) return jsonRes({ error: '指標の指定がありません' }, 400);
  const { events } = await getEconCalendar(env);
  const event = events.find((e) => econEventKey(e) === econEventKey(want));
  if (!event) return jsonRes({ error: 'この指標は今週の一覧にありません。ページを更新してください' }, 404);

  const cacheKey = econExplainCacheKey(event);
  const cached = await env.STRENGTH_KV.get(cacheKey);
  if (cached) return new Response(cached, { headers: CORS_HEADERS });

  // アプリ内の状況: ニュースの予測（3時間ごと）と、当日の通貨強弱（intraday の 15 分足）。
  let signals: PairSignal[] = [];
  try {
    const newsRaw = await env.STRENGTH_KV.get(KV_NEWS);
    signals = newsRaw ? ((JSON.parse(newsRaw) as NewsPayload).signals ?? []) : [];
  } catch {
    signals = [];
  }
  let strength: { currency: string; changePct: number }[] = [];
  try {
    const intradayRaw = await env.STRENGTH_KV.get(KV_INTRADAY);
    const series = intradayRaw ? (JSON.parse(intradayRaw) as RateSeries) : null;
    if (series?.datetimes?.length) {
      strength = computeCumulativeStrength(series, findStartIndex(series.datetimes, 'today', new Date())).latest;
    }
  } catch {
    strength = [];
  }
  const context = buildEconContext(event.country, signals, strength);

  try {
    const r = await env.AI.run(SUMMARY_MODEL, {
      messages: [
        { role: 'system', content: 'あなたはFXアナリストです。経済指標を日本語でわかりやすく解説し、指示されたJSONのみを厳密に返します。' },
        { role: 'user', content: buildEconExplainPrompt(event, context) },
      ],
    });
    const explain = parseEconExplain((r as { response?: unknown }).response);
    if (!explain) return jsonRes({ error: 'AI の解説を読み取れませんでした。少し待ってからもう一度お試しください' }, 502);
    const body: EconExplainResponse = { event, explain, context, generatedAt: Date.now() };
    const text = JSON.stringify(body);
    await env.STRENGTH_KV.put(cacheKey, text, { expirationTtl: ECON_EXPLAIN_TTL_S });
    return new Response(text, { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/econ-explain 生成失敗:', e);
    return jsonRes({ error: `AI の解説を作れませんでした（${String(e).slice(0, 120)}）` }, 502);
  }
};

// /news: KV が新しければ返す。古い/無ければ再生成。失敗時は古いキャッシュで代替。
const handleNews = async (env: Env): Promise<Response> => {
  const cached = await env.STRENGTH_KV.get(KV_NEWS);
  if (cached) {
    try {
      const p = JSON.parse(cached) as NewsPayload;
      if (Date.now() - p.generatedAt < NEWS_TTL_MS) {
        // ニュースは3時間使い回すが、経済指標は控え（1時間ごとに取り直し）から毎回付け直す。
        // 取れなかった回のキャッシュでも、取れ次第タブに出る。過ぎた日の分も落ちる。
        const econ = await getEconCalendar(env);
        if (econ.events.length || !p.calendar?.length) {
          p.calendar = econ.events;
          p.calendarError = econ.error;
        }
        return new Response(JSON.stringify(p), { headers: CORS_HEADERS });
      }
    } catch {
      // 壊れていれば作り直す
    }
  }
  try {
    const payload = await buildNews(env);
    return new Response(JSON.stringify(payload), { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/news 生成失敗:', e);
    if (cached) return new Response(cached, { headers: CORS_HEADERS }); // 古くても返す
    return new Response(JSON.stringify({ error: 'ニュースを準備中です。少し待って更新してください' }), {
      headers: CORS_HEADERS,
    });
  }
};

// ---------------------------------------------------------------------------
// /stoploss: 損切り位置提案＋プライスアクション判定（Yahoo足＋Workers AI＋Jev）
// ---------------------------------------------------------------------------
// Yahoo v8/chart で OHLC ロウソク足＋現在レートを取得→構造(スイング高安/トレンド)から
// 損切り価格を機械算出。プライスアクション分類(反転/戻り売り/押し目買い/レンジ)は Jev、
// 失敗時は Workers AI。相場解説(日本語)は Workers AI。PA＋解説は (ペア,足) 単位で TTL キャッシュ。
const KV_SL_PREFIX = 'sl:';
const SL_TTL_MS = 10 * 60 * 1000; // 10分

interface StopLossPayload {
  instrument: string;
  direction: SlDirection;
  timeframe: SlTimeframe;
  currentRate: number;
  entry: number | null;
  structure: SlStructure;
  stopLoss: SlSuggestion;
  pa: PaResult;
  paEngine: string; // 'jev' | 'workers-ai'
  comment: string;
  generatedAt: number;
}

interface YahooChart {
  chart?: {
    result?: {
      meta?: { regularMarketPrice?: number };
      timestamp?: number[];
      indicators?: {
        quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[];
      };
    }[];
  };
}

const fetchYahooCandles = async (symbol: string, interval: string, range = '1mo'): Promise<{ candles: Candle[]; currentRate: number }> => {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
  const res = await fetch(url, { headers: { 'User-Agent': NEWS_UA } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const r = ((await res.json()) as YahooChart).chart?.result?.[0];
  const q = r?.indicators?.quote?.[0];
  const opens = q?.open ?? [];
  const highs = q?.high ?? [];
  const lows = q?.low ?? [];
  const closes = q?.close ?? [];
  const volumes = q?.volume ?? [];
  const times = r?.timestamp ?? [];
  const candles: Candle[] = [];
  for (let i = 0; i < closes.length; i++) {
    const h = highs[i];
    const l = lows[i];
    const c = closes[i];
    if (typeof h === 'number' && typeof l === 'number' && typeof c === 'number') {
      const o = opens[i];
      const v = volumes[i];
      const t = times[i];
      candles.push({
        open: typeof o === 'number' ? o : undefined,
        high: h,
        low: l,
        close: c,
        volume: typeof v === 'number' ? v : undefined,
        t: typeof t === 'number' ? t : undefined,
      });
    }
  }
  const currentRate = Number(r?.meta?.regularMarketPrice);
  if (candles.length === 0 || !Number.isFinite(currentRate)) throw new Error('Yahoo: ロウソク足データが不足');
  return { candles, currentRate };
};

// プライスアクション分類（Jev 優先、失敗で Workers AI）。/stoploss と /mtf で共有。
const classifyPa = async (
  env: Env,
  structure: SlStructure,
  recentCloses: number[],
  ctx: PaContext = {}, // セッション状況・出来高の節目・ストキャスティクス等の判定材料
): Promise<{ pa: PaResult; breakout: BreakoutProb | null; paEngine: string }> => {
  try {
    if (!env.TYPESAFE_API_KEY) throw new Error('TYPESAFE_API_KEY 未設定');
    const body = { model: 'jev-latest', ...buildPaJevRequest(structure, recentCloses, ctx) };
    const answers = await callJev(env, body);
    // ブレイク確率は Jev のみ（失敗時は null＝判定不可）。
    return { pa: parsePaJev(answers), breakout: parseBreakoutJev(answers), paEngine: 'jev' };
  } catch (e) {
    console.error('プライスアクション Jev 失敗 → Workers AI:', e);
    const r = await env.AI.run(SIGNAL_MODEL, {
      messages: [
        { role: 'system', content: 'あなたは相場のプライスアクション分類器です。指示されたJSONのみ返します。' },
        { role: 'user', content: buildPaPrompt(structure, recentCloses, ctx) },
      ],
    });
    return { pa: parsePaAi((r as { response?: unknown }).response), breakout: null, paEngine: 'workers-ai' };
  }
};

// プライスアクション分類＋日本語の相場解説（/stoploss 用）。
const computeMarketRead = async (
  env: Env,
  structure: SlStructure,
  recentCloses: number[],
): Promise<{ pa: PaResult; paEngine: string; comment: string }> => {
  const { pa, paEngine } = await classifyPa(env, structure, recentCloses);

  let comment = '';
  try {
    const r = await env.AI.run(SUMMARY_MODEL, {
      messages: [
        { role: 'system', content: 'あなたは日本語で簡潔に相場解説するFXアナリストです。' },
        {
          role: 'user',
          content:
            `トレンド:${structure.trend} / 現在値:${structure.currentRate} / 直近高値:${structure.swingHigh} / 直近安値:${structure.swingLow} / プライスアクション:${pa.pa}。` +
            'この相場観と、損切り設定の考え方（どこまで動いたら想定が崩れ撤退すべきか）を3〜4行の日本語で解説してください。断定や投資助言は避け、参考情報として。',
        },
      ],
    });
    comment = aiText(r).trim();
  } catch (e) {
    console.error('SL 解説生成 失敗:', e);
  }
  return { pa, paEngine, comment };
};

const handleStopLoss = async (env: Env, url: URL): Promise<Response> => {
  const p = url.searchParams;
  const instrument = p.get('instrument') || 'GBP_USD';
  const direction: SlDirection = p.get('direction') === 'short' ? 'short' : 'long';
  const tfRaw = p.get('timeframe') as SlTimeframe | null;
  const timeframe: SlTimeframe = tfRaw && SL_TIMEFRAMES.includes(tfRaw) ? tfRaw : '1h';
  const entryRaw = parseFloat(p.get('entry') || '');
  const entry = Number.isFinite(entryRaw) && entryRaw > 0 ? entryRaw : null;

  const symbol = YAHOO_SYMBOL[instrument];
  if (!symbol) return new Response(JSON.stringify({ error: '未対応のペアです' }), { headers: CORS_HEADERS });

  try {
    const { candles, currentRate } = await fetchYahooCandles(symbol, YAHOO_INTERVAL[timeframe]);
    const structure = computeStructure(candles, currentRate);
    const stopLoss = computeStopLoss(structure, direction, entry, instrument);
    const recentCloses = candles.slice(-12).map((c) => c.close);

    // PA＋解説は (ペア,足) 単位でキャッシュ（Jev/AI 呼び出しを抑制）。SL・現在値は毎回新鮮。
    const key = `${KV_SL_PREFIX}${instrument}:${timeframe}`;
    let read: { pa: PaResult; paEngine: string; comment: string } | null = null;
    const cached = await env.STRENGTH_KV.get(key);
    if (cached) {
      try {
        const c = JSON.parse(cached) as { at: number; read: { pa: PaResult; paEngine: string; comment: string } };
        if (Date.now() - c.at < SL_TTL_MS) read = c.read;
      } catch {
        // 無視して作り直す
      }
    }
    if (!read) {
      read = await computeMarketRead(env, structure, recentCloses);
      await env.STRENGTH_KV.put(key, JSON.stringify({ at: Date.now(), read }));
    }

    const payload: StopLossPayload = {
      instrument,
      direction,
      timeframe,
      currentRate,
      entry,
      structure,
      stopLoss,
      pa: read.pa,
      paEngine: read.paEngine,
      comment: read.comment,
      generatedAt: Date.now(),
    };
    return new Response(JSON.stringify(payload), { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/stoploss 失敗:', e);
    return new Response(JSON.stringify({ error: 'データ取得に失敗しました。少し待って再試行してください' }), {
      headers: CORS_HEADERS,
    });
  }
};

// ---------------------------------------------------------------------------
// /mtf: マルチタイムフレーム分析（15m/30m/1h/4h のトレンド＋PA＋総合）
// ---------------------------------------------------------------------------
const KV_MTF_PREFIX = 'mtf:';
const MTF_TTL_MS = 8 * 60 * 1000; // 8分
const CHART_BARS = 36; // ローソク足チャートに載せる確定足の本数（パターンの探索期間 24 本＋前の文脈）
const MTF_TIMEFRAMES: SlTimeframe[] = ['15m', '30m', '1h', '4h'];

interface MtfTf {
  tf: SlTimeframe;
  trend: SlStructure['trend'];
  swingHigh: number;
  swingLow: number;
  pa: PaResult['pa'];
  paPct: number;
  confidence: number;
  breakout: BreakoutProb | null; // レンジ上抜け/下抜け/継続の確率（Jev。失敗時 null）
  rr: RrSetup | null; // 上位TFスイング（4時間足は自分の直近の高値・安値）を目標にした RR 評価（目標無しは null）
  volumeLevel: number | null; // 過去の高出来高の節目価格（30m/1h=2日前・4h=2週前付近。出来高無し=null）
  stoch: StochReading | null; // ストキャスティクス(%K/%D)。足から自前計算（算出不可は null）
  roleReversal: RoleReversal | null; // ロールリバーサル・ブレイク信用度（0–100・状態・側）。評価不能は null
  candlePattern: { key: string; label: string; barsAgo: number } | null; // 直近ウィンドウのローソク足パターン(ピンバー/包み足)。Jev の判定材料
  candlePatterns: PatternRead[]; // カード表示用: 足ごとの期間内のパターン（新しい順・最大3件、質・場所・確定/否定つき）
  dow: DowAnalysis | null; // ダウ理論（スイングの切り上げ/切り下げ・押し安値/戻り高値）。表示用。スイング不足は null
  zones: { res: SrZone[]; sup: SrZone[] } | null; // 抵抗帯（近い順・★1〜3・根拠つき）。表示用
  rsi: number | null; // RSI(14)。抵抗帯のオシレーター加点と表示に使う。算出不可は null
  bars: OhlcCandle[]; // ローソク足チャート用の直近の確定足（古い順・最大 CHART_BARS 本。末尾=最新確定足=barsAgo 0）
  forming: OhlcCandle | null; // 形成中の足（チャートの右端に薄く描く）
  ma: MaSet; // 確定足の終値から求めた 21SMA・75EMA・200EMA（本数不足は null）。入りどき判定に使う
  maLines: MaLines; // チャートに描く移動平均の線（bars と同じ長さ・古い順。本数不足の位置は null）
  timing: EntryTiming | null; // 入りどき（高値掴み・安値売りの回避）。方向が無い（レンジ等）・足不足は null。自動売買（infra/autotrade）が使う
  stopEntry: StopEntryPlan | null; // ブレイクを狙う逆指値の目安（すぐ前の帯を抜けやすいときだけ）。自動売買が使う
}
interface MtfPayload {
  instrument: string;
  currentRate: number;
  timeframes: MtfTf[];
  alignment: string;
  comment: string;
  paEngine: string;
  rrOpportunity: (RrSetup & { tf: SlTimeframe }) | null; // 全TFで狙える最良 setup（ポップアップ用）
  sessionOutlook: SessionOutlook | null; // 東京/ロンドン/NY のシナリオ予測（Jev。失敗時 null）
  generatedAt: number;
}

// 各TFの出来高アンカー: 参照する過去時点と前後の窓（ミリ秒）。30m/1h=2日前±12h, 4h=2週前±2日。
const DAY_MS = 86_400_000;
const VOLUME_ANCHOR: Record<SlTimeframe, { agoMs: number; windowMs: number }> = {
  '15m': { agoMs: 2 * DAY_MS, windowMs: 12 * 3_600_000 },
  '30m': { agoMs: 2 * DAY_MS, windowMs: 12 * 3_600_000 },
  '1h': { agoMs: 2 * DAY_MS, windowMs: 12 * 3_600_000 },
  '4h': { agoMs: 14 * DAY_MS, windowMs: 2 * DAY_MS },
};

// opts.light: RR好機ボード用。セッション予測と AI の解説を省く（Jev/Workers AI の呼び出しを節約）。
// opts.skipPa: Jev が使用上限などで止まっている間は、プライスアクション分類（Jev→Workers AI）を呼ばず、
//   ブレイク確率なし（breakout=null）で計算する。RR の方向はダウ理論なので、確率条件なしで判定される。
const buildMtf = async (env: Env, instrument: string, opts: { light?: boolean; skipPa?: boolean } = {}): Promise<MtfPayload> => {
  const symbol = YAHOO_SYMBOL[instrument];
  const timeframes: MtfTf[] = [];
  let currentRate = 0;
  let paEngine = 'jev';
  let sessionCloses: number[] = []; // セッション予測用の代表的な終値列（1h優先）
  const sessionStatus = sessionStatusText(new Date()); // 東京/ロンドン/NY の開閉を各TF判定に反映
  const now = Date.now();
  const tfCandles: Candle[][] = []; // ロールリバーサル評価用に各TFの足を保持（index は timeframes と対応）
  const tfOhlc: OhlcCandle[][] = []; // パターン読み用の確定足（OHLC。index は timeframes と対応）
  const tfForming: (OhlcCandle | null)[] = []; // 形成中の足（チャート表示用）
  let volProfile: VolumeProfile | null = null; // 1時間足の価格帯別出来高（現物の目盛り）。損切り・パターンの場所判定に使う
  // 1パス目で集める各TFの材料（パターンの読みは全TFの構造がそろってから）。
  const prep: {
    tf: SlTimeframe;
    structure: SlStructure;
    recentCloses: number[];
    volumeLevel: number | null;
    stoch: StochReading | null;
    dow: DowAnalysis | null;
    rsi: number | null;
    ma: MaSet;
  }[] = [];
  for (const tf of MTF_TIMEFRAMES) {
    const { candles, currentRate: cr } = await fetchYahooCandles(symbol, YAHOO_INTERVAL[tf]);
    currentRate = cr;
    tfCandles.push(candles);
    const structure = computeStructure(candles, cr);
    const recentCloses = candles.slice(-12).map((c) => c.close);
    if (tf === '1h' || sessionCloses.length === 0) sessionCloses = recentCloses;
    // 過去時点の高出来高の節目。Jev の判定材料にも含める。
    // XAU(GC=F)はロウソク足に出来高があるのでそのまま。FXスポット(=X)は出来高が無いため、
    // 対応ペアは CME通貨先物から出来高節目を取りスポット目盛りへ変換（クロス円は null のまま）。
    const { agoMs, windowMs } = VOLUME_ANCHOR[tf];
    let volumeLevel = volumeAnchoredLevel(candles, now, agoMs, windowMs);
    if (volumeLevel == null && VOLUME_SYMBOL[instrument]) {
      try {
        const { symbol: vSym, invert } = VOLUME_SYMBOL[instrument];
        const fut = await fetchYahooCandles(vSym, YAHOO_INTERVAL[tf]);
        const futLevel = volumeAnchoredLevel(fut.candles, now, agoMs, windowMs);
        if (futLevel != null) volumeLevel = futuresLevelToSpot(futLevel, fut.currentRate, cr, invert);
        // 1時間足の先物から価格帯別出来高（出来高由来のレジサポ）を求め、現物の目盛りに換算して保持。
        if (tf === '1h') {
          const p = computeVolumeProfile(fut.candles.slice(0, -1));
          if (p) volProfile = mapProfile(p, (x) => futuresLevelToSpot(x, fut.currentRate, cr, invert));
        }
      } catch (e) {
        console.error(`/mtf 出来高(先物)取得 失敗 ${instrument} ${tf}:`, e);
      }
    }
    // XAU（GC=F）のように足そのものに出来高がある場合は、その1時間足から価格帯別出来高を求める。
    if (tf === '1h' && !volProfile) volProfile = computeVolumeProfile(candles.slice(0, -1));
    // ストキャスティクス(%K/%D)を足から自前計算（API不要）。Jev の判定材料にも含める。
    const stoch = computeStochastic(candles);
    // 直近ウィンドウ(2日・4hは2週)のローソク足からピンバー/包み足を検出。末尾(形成中)の足は除外。
    const ohlc: OhlcCandle[] = candles
      .filter((c) => typeof c.open === 'number')
      .map((c) => ({ open: c.open as number, high: c.high, low: c.low, close: c.close, t: c.t }));
    tfOhlc.push(ohlc.slice(0, -1)); // パターン読みに使う確定足（末尾の形成中の足は除外）
    tfForming.push(ohlc.at(-1) ?? null);
    // ダウ理論は確定足だけで判定する（末尾の形成中の足は除外）。
    const dow = analyzeDow(candles.slice(0, -1));
    const rsi = computeRsi(candles);
    const ma = computeMaSet(candles.slice(0, -1).map((c) => c.close));
    prep.push({ tf, structure, recentCloses, volumeLevel, stoch, dow, rsi, ma });
  }

  // 全TFの足がそろってから、パターンの読み（質・出た場所・確定/否定）を求め、
  // 「有効なパターン」（確定・ライン上・質が高い）だけを Jev の判定材料に渡す。
  // 出た場所の判定には上位足の高安と出来高節目を使う（ロールリバーサルは Jev の結果に依存するため含めない）。
  for (let i = 0; i < prep.length; i++) {
    const { tf, structure, recentCloses, volumeLevel, stoch, dow, rsi, ma } = prep[i];
    const higherTfs = prep.slice(i + 1).map((h) => ({ tf: h.tf, structure: h.structure }));
    const candlePatterns = readCandlePatterns(tfOhlc[i] ?? [], {
      instrument,
      windowBars: PATTERN_WINDOW_BARS[tf],
      levels: [
        ...higherStopLevels(higherTfs, 'long'),
        ...higherStopLevels(higherTfs, 'short'),
        ...(volumeLevel != null ? [{ price: volumeLevel, label: '出来高節目' }] : []),
        ...(volProfile ? profileLevels(volProfile) : []),
      ],
    });
    const valid = pickValidPattern(candlePatterns);
    const candlePattern = valid ? { key: valid.key, label: valid.label, barsAgo: valid.barsAgo } : null;

    const { pa, breakout, paEngine: eng } = opts.skipPa
      ? { pa: { pa: 'range' as const, paPct: 0, confidence: 0 }, breakout: null, paEngine: 'none' }
      : await classifyPa(env, structure, recentCloses, {
          sessionStatus,
          volumeLevel,
          stoch,
          candlePattern: valid ? { label: valid.label, barsAgo: valid.barsAgo, detail: patternDetail(valid) } : null,
        });
    paEngine = eng;
    timeframes.push({
      tf,
      trend: structure.trend,
      swingHigh: structure.swingHigh,
      swingLow: structure.swingLow,
      pa: pa.pa,
      paPct: pa.paPct,
      confidence: pa.confidence,
      breakout,
      rr: null, // 下の2パス目で算出（上位TFのスイングが必要なため）
      volumeLevel,
      stoch,
      roleReversal: null, // 下の2パス目で算出（上位TFのコンフルエンスが必要なため）
      candlePattern,
      candlePatterns,
      dow,
      zones: null, // 下の2パス目で算出（上位TFの高安・ロールリバーサルが必要なため）
      rsi,
      bars: (tfOhlc[i] ?? []).slice(-CHART_BARS),
      forming: tfForming[i] ?? null,
      ma,
      maLines: computeMaLines((tfOhlc[i] ?? []).map((b) => b.close), Math.min(CHART_BARS, (tfOhlc[i] ?? []).length)),
      timing: null, // 下の2パス目で算出（RR の損切り・目標が必要なため）
      stopEntry: null, // 同上
    });
  }

  // ロールリバーサルの「注文の集中」用の推定オーダーブック（/orderbook と同じ推定。1時間足の構造＋個人の建玉の偏り）。
  // この足と同じ価格の基準（XAU は金先物のまま）で作るので、ラインの価格とそのまま比べられる。作れなければ配点から外す。
  let rrBook: BookSide | null = null;
  try {
    const h1 = tfCandles[MTF_TIMEFRAMES.indexOf('1h')];
    if (h1) {
      const retail = (await loadRetailMix(env)).get(instrument.replace('_', '/')) ?? null;
      rrBook = estimateOrderBook(h1.slice(0, -1), currentRate, instrument, { retail, now });
    }
  } catch (e) {
    console.error('/mtf 推定オーダーブック（ロールリバーサル用）失敗:', e);
  }

  // RR 評価: 各TFを上位TF（配列後方＝長い足）のスイングを目標に判定し、最良の好機を1件選ぶ。
  let rrOpportunity: (RrSetup & { tf: SlTimeframe }) | null = null;
  timeframes.forEach((t, i) => {
    const structure = { trend: t.trend, swingHigh: t.swingHigh, swingLow: t.swingLow, currentRate };
    // ロールリバーサル・ブレイク信用度（上位TFのスイングをコンフルエンス材料に渡す）。
    const higherLevels = timeframes.slice(i + 1).flatMap((h) => [h.swingHigh, h.swingLow]);
    t.roleReversal = scoreRoleReversal(tfCandles[i], structure, {
      instrument,
      breakout: t.breakout,
      stoch: t.stoch,
      volumeLevel: t.volumeLevel,
      higherLevels,
      orderBook: rrBook,
    });
    // 抵抗帯（表示用）: この足のスイングに、上位足の高安・出来高・ロールリバーサル・ダウ理論のラインを重ねて帯にする。
    const zoneExtra: LevelSource[] = [
      ...timeframes.slice(i + 1).flatMap((h) => [
        { price: h.swingHigh, kind: 'higher_tf' as const, label: `${h.tf}の高値` },
        { price: h.swingLow, kind: 'higher_tf' as const, label: `${h.tf}の安値` },
      ]),
      ...(t.volumeLevel != null ? [{ price: t.volumeLevel, kind: 'volume' as const, label: '出来高節目' }] : []),
      // 出来高の POC（最も取引された価格）は重め、バリューエリアの上限/下限・山は通常の重み。
      ...(volProfile
        ? profileLevels(volProfile).map((l) => ({ ...l, kind: 'volume' as const, weight: l.label === '出来高POC' ? 1.5 : undefined }))
        : []),
      ...(t.roleReversal ? [{ price: t.roleReversal.level, kind: 'role_reversal' as const, label: 'ロールリバーサル' }] : []),
      ...(t.dow?.keyLevel
        ? [{ price: t.dow.keyLevel.price, kind: 'dow' as const, label: t.dow.keyLevel.kind === 'pullback_low' ? '押し安値' : '戻り高値' }]
        : []),
      // 直近のスイングの値幅に対するフィボナッチの押し・戻し（38.2/50/61.8%）。
      ...(t.dow ? fibLevels(t.dow).map((f) => ({ price: f.price, kind: 'fib' as const, label: f.label })) : []),
    ];
    const z = buildSrZones(tfCandles[i].slice(0, -1), currentRate, {
      instrument,
      extra: zoneExtra,
      oscillator: { rsi: t.rsi, stochK: t.stoch?.k ?? null },
    });
    t.zones = { res: z.res, sup: z.sup };
    // RR 評価: 方向は RR好機通知と同じくダウ理論で決める（上昇=ロング・下降=ショート。レンジ・転換の兆しは対象外）。基準も通知と共通
    // （RR_MIN・スプレッド込み）。Jev のブレイク確率が取れたときだけ「その方向の確率 ≥ RR_MIN_DIRECTION_PROB」を
    // 追加条件にする（取れないときは確率条件なし＝通知と同じ判定）。
    const direction = dowDirection(t.dow);
    if (!direction) return;
    const dirProb = t.breakout ? (direction === 'long' ? t.breakout.up : t.breakout.down) : 100;
    // 利確目標は上位足のスイング。一番長い足（4時間足）は自分の足の直近の高値・安値（rrTargetSwings）。
    const higherSwings = rrTargetSwings(
      timeframes.slice(i + 1).map((h) => ({ swingHigh: h.swingHigh, swingLow: h.swingLow })),
      structure,
    );
    // 損切りは構造的ライン（ピボット＋ATR＋コンフルエンス）。上位足スイング・ロールリバーサル・出来高節目との一致を加点。
    const extraLevels = [
      ...(t.roleReversal ? [{ price: t.roleReversal.level, label: 'ロールリバーサルのライン' }] : []),
      ...(t.volumeLevel != null ? [{ price: t.volumeLevel, label: '出来高節目' }] : []),
      ...(volProfile ? profileLevels(volProfile) : []), // 価格帯別出来高の POC・バリューエリア・山
    ];
    const stop = computeStructuralStop(tfCandles[i], direction, currentRate, {
      instrument,
      spreadPips: typicalSpreadPips(instrument),
      higherLevels: higherStopLevels(
        timeframes.slice(i + 1).map((h) => ({ tf: h.tf, structure: h })),
        direction,
      ),
      extraLevels,
    });
    t.rr = assessRiskReward(
      structure,
      direction,
      dirProb,
      higherSwings,
      instrument,
      RR_MIN,
      RR_MIN_DIRECTION_PROB,
      typicalSpreadPips(instrument),
      stop,
    );
    // 有効なローソク足パターン（確定・ライン上・質が高い）で補正: 同じ向き=裏付け / 逆向き=見送り。
    t.rr = applyPatternToRr(t.rr, pickValidPattern(t.candlePatterns));
    // 入りどき（TF分析の画面と同じ判定）。自動売買はこれを見て、成行・指値・見送りを決める。
    t.timing = assessEntryTiming({
      direction,
      price: currentRate,
      instrument,
      bars: t.bars,
      dow: t.dow,
      zones: t.zones,
      rsi: t.rsi,
      stochK: t.stoch?.k ?? null,
      rr: t.rr ? { stop: t.rr.stop, target: t.rr.target, spreadPips: t.rr.spreadPips } : null,
      ma: t.ma,
    });
    // ブレイクを狙う逆指値の目安（画面の「注文の目安」と同じ計算）。
    t.stopEntry = stopEntryForAnalysis({
      direction,
      price: currentRate,
      pip: pipSize(instrument),
      bars: t.bars,
      zones: t.zones,
      dow: t.dow,
      breakout: t.breakout,
      rsi: t.rsi,
      ma: t.ma,
      rr: t.rr ? { stop: t.rr.stop, target: t.rr.target, spreadPips: t.rr.spreadPips } : null,
    });
    if (t.rr?.qualifies && (!rrOpportunity || t.rr.rr > rrOpportunity.rr)) {
      rrOpportunity = { ...t.rr, tf: t.tf };
    }
  });

  const alignment = alignmentLabel(timeframes.map((t) => t.trend));

  // セッション別シナリオ予測: 各TFを統合した相場観で東京/ロンドン/NYを一括判定（Jev 1呼び出し）。
  const top = timeframes[timeframes.length - 1]; // 最上位TF(4h)を代表の相場観に
  const breakoutBias = timeframes
    .map((t) => {
      const d = dirFromBreakout(t.breakout);
      return `${t.tf}:${d ? (d.direction === 'long' ? '上' : '下') : '継続'}`;
    })
    .join(' ');
  const sessionOutlook = opts.light
    ? null
    : await buildSessionOutlook(env, {
    trend: top.trend,
    currentRate,
    swingHigh: top.swingHigh,
    swingLow: top.swingLow,
    alignment,
    breakoutBias,
    recentCloses: sessionCloses,
    sessionStatus: sessionStatusText(new Date()),
  });

  let comment = '';
  if (!opts.light) try {
    const table = timeframes
      .map((t) => {
        const bk = t.breakout ? ` ブレイク上${t.breakout.up}%/下${t.breakout.down}%/継続${t.breakout.range}%` : '';
        return `${t.tf}: トレンド${t.trend}/PA ${t.pa}(${t.paPct}%)${bk}`;
      })
      .join(' / ');
    const r = await env.AI.run(SUMMARY_MODEL, {
      messages: [
        { role: 'system', content: 'あなたは日本語で簡潔に相場解説するFXアナリストです。' },
        {
          role: 'user',
          content:
            `${instrument} の各タイムフレーム分析（整合:${alignment}）: ${table}。` +
            'これらを統合し、全体の方向性・どの時間軸で反転/継続しそうか・注意点を3〜4行の日本語で解説してください。断定や投資助言は避け、参考情報として。',
        },
      ],
    });
    comment = aiText(r).trim();
  } catch (e) {
    console.error('/mtf 解説生成 失敗:', e);
  }

  return { instrument, currentRate, timeframes, alignment, comment, paEngine, rrOpportunity, sessionOutlook, generatedAt: Date.now() };
};

// セッション別シナリオ予測を Jev で判定（1呼び出しに東京/ロンドン/NYの3問）。未設定/失敗は null。
const buildSessionOutlook = async (env: Env, state: SessionState): Promise<SessionOutlook | null> => {
  try {
    if (!env.TYPESAFE_API_KEY) return null;
    const body = { model: 'jev-latest', ...buildSessionJevRequest(state) };
    return parseSessionJev(await callJev(env, body));
  } catch (e) {
    console.error('/mtf セッション予測 Jev 失敗:', e);
    return null;
  }
};

// ブレイク確率から RR 評価の方向と確率を決める。レンジ継続優勢/未取得は null（方向なし）。
const dirFromBreakout = (bk: BreakoutProb | null): { direction: SlDirection; prob: number } | null => {
  if (!bk) return null;
  const max = Math.max(bk.up, bk.down, bk.range);
  if (max === bk.range) return null;
  return bk.up >= bk.down ? { direction: 'long', prob: bk.up } : { direction: 'short', prob: bk.down };
};

const handleMtf = async (env: Env, url: URL): Promise<Response> => {
  const instrument = url.searchParams.get('instrument') || 'USD_JPY';
  if (!YAHOO_SYMBOL[instrument]) return new Response(JSON.stringify({ error: '未対応のペアです' }), { headers: CORS_HEADERS });

  const key = `${KV_MTF_PREFIX}${instrument}`;
  const cached = await env.STRENGTH_KV.get(key);
  if (cached) {
    try {
      const p = JSON.parse(cached) as MtfPayload;
      if (Date.now() - p.generatedAt < MTF_TTL_MS) return new Response(cached, { headers: CORS_HEADERS });
    } catch {
      // 作り直す
    }
  }
  try {
    const payload = await buildMtf(env, instrument);
    await env.STRENGTH_KV.put(key, JSON.stringify(payload));
    return new Response(JSON.stringify(payload), { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/mtf 失敗:', e);
    if (cached) return new Response(cached, { headers: CORS_HEADERS });
    return new Response(JSON.stringify({ error: 'データ取得に失敗しました。少し待って再試行してください' }), {
      headers: CORS_HEADERS,
    });
  }
};

// ---------------------------------------------------------------------------
// /ltf: 下位足（1分足・5分足）。TF分析で上位足のプランが出たとき、入るタイミングを下位足で確かめるため（AI なし）。
// 1分足は古いと意味がないので、キャッシュは 60 秒だけ。判定（ltfTrigger）は画面側の純関数で行う。
// KV は使わない（無料枠の書き込みは 1日 1,000 回で、パネルを開いている間は毎分書くことになるため）。
// 代わりに (1) Worker のメモリ（同じインスタンス内で有効。*.workers.dev でも効く）と
// (2) Cache API（独自ドメイン・ルート経由のときだけ効く。*.workers.dev では何もしない）を使う。どちらも無料・回数制限なし。
// ---------------------------------------------------------------------------
const LTF_TTL_MS = 60 * 1000;
const LTF_BARS = 90; // 返す確定足の本数（1分足=1.5時間・5分足=7.5時間）
const LTF_DEFS: { tf: '1m' | '5m'; interval: string; range: string }[] = [
  { tf: '1m', interval: '1m', range: '1d' },
  { tf: '5m', interval: '5m', range: '5d' },
];

interface LtfPayload {
  instrument: string;
  currentRate: number;
  tfs: { tf: '1m' | '5m'; bars: OhlcCandle[]; forming: OhlcCandle | null }[];
  generatedAt: number;
}

const ltfMemCache = new Map<string, { body: string; generatedAt: number }>();
// Cache API のキー（実在しない URL でよい。ペアごと）
const ltfCacheKey = (instrument: string) => new Request(`https://ltf-cache.internal/${encodeURIComponent(instrument)}`);

const ltfCacheGet = async (instrument: string): Promise<{ body: string; generatedAt: number } | null> => {
  const mem = ltfMemCache.get(instrument);
  if (mem) return mem;
  try {
    const hit = await caches.default.match(ltfCacheKey(instrument));
    if (!hit) return null;
    const body = await hit.text();
    const p = JSON.parse(body) as LtfPayload;
    return { body, generatedAt: p.generatedAt };
  } catch {
    return null;
  }
};

const ltfCachePut = async (instrument: string, body: string, generatedAt: number): Promise<void> => {
  ltfMemCache.set(instrument, { body, generatedAt });
  try {
    await caches.default.put(
      ltfCacheKey(instrument),
      new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${LTF_TTL_MS / 1000}` } }),
    );
  } catch (e) {
    console.error('/ltf キャッシュ保存 失敗:', e); // 保存できなくても応答は返す
  }
};

const handleLtf = async (url: URL): Promise<Response> => {
  const instrument = url.searchParams.get('instrument') || 'USD_JPY';
  const symbol = YAHOO_SYMBOL[instrument];
  if (!symbol) return new Response(JSON.stringify({ error: '未対応のペアです' }), { headers: CORS_HEADERS });
  const hit = await ltfCacheGet(instrument);
  if (hit && Date.now() - hit.generatedAt < LTF_TTL_MS) return new Response(hit.body, { headers: CORS_HEADERS });
  try {
    let currentRate = 0;
    const tfs: LtfPayload['tfs'] = [];
    for (const d of LTF_DEFS) {
      const { candles, currentRate: cr } = await fetchYahooCandles(symbol, d.interval, d.range);
      currentRate = cr;
      const ohlc: OhlcCandle[] = candles
        .filter((c) => typeof c.open === 'number')
        .map((c) => ({ open: c.open as number, high: c.high, low: c.low, close: c.close, t: c.t }));
      tfs.push({ tf: d.tf, bars: ohlc.slice(0, -1).slice(-LTF_BARS), forming: ohlc.at(-1) ?? null });
    }
    const payload: LtfPayload = { instrument, currentRate, tfs, generatedAt: Date.now() };
    const body = JSON.stringify(payload);
    await ltfCachePut(instrument, body, payload.generatedAt);
    return new Response(body, { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/ltf 失敗:', e);
    if (hit) return new Response(hit.body, { headers: CORS_HEADERS }); // 古くても無いよりよい
    return new Response(JSON.stringify({ error: '下位足を取得できませんでした。少し待って再試行してください' }), {
      headers: CORS_HEADERS,
    });
  }
};

// ---------------------------------------------------------------------------
// /orderbook: 自作の推定オーダーブック（OANDA の板情報の代わり。推定ロジックは src/lib/estimatedBook.ts）。
// 集計の仕方は OANDA に合わせる:
//   - 20 分ごと（:00 / :20 / :40）のスナップショット。Cron（5分ごと）が各スロットの最初の回に全ペア分を作って Turso に保存する
//   - /orderbook?instrument=USD_JPY → いちばん新しいスナップショット。&time=ISO8601（または ms）→ その時刻以前でいちばん新しいもの
//   - バケツごとの % は板全体の合計に対する割合
// 中身は推定（注文 = 1時間足の構造＋個人の建玉の偏り、ポジション = 個人の建玉の毎時の記録の積み上げ）。
// Turso が未設定なら保存はせず、リクエストのたびにその場で推定する（過去の時刻の指定は不可）。
// ---------------------------------------------------------------------------
const FLOW_RECORD_KEEP_DAYS = 30; // 個人の建玉の記録を残す日数
const BOOK_SNAPSHOT_KEEP_DAYS = 14; // 板のスナップショットを残す日数
const POSITION_LOOKBACK_H = POSITION_HALF_LIFE_H * 4; // ポジションの推定に使う記録の期間
const BOOK_INSTRUMENTS = Object.keys(YAHOO_SYMBOL);

const obMemCache = new Map<string, { body: string; generatedAt: number }>();
const obCacheKey = (instrument: string) => new Request(`https://orderbook-cache.internal/${encodeURIComponent(instrument)}`);

// Turso: 未設定なら null。テーブルは初回に作る（同じインスタンスでは一度だけ）。
let bookTablesReady = false;
const tursoClient = (env: Env): Client | null =>
  env.TURSO_DATABASE_URL && env.TURSO_AUTH_TOKEN ? createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN }) : null;
const ensureBookTables = async (db: Client) => {
  if (bookTablesReady) return;
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS flow_snapshots (
        pair TEXT NOT NULL,
        ts INTEGER NOT NULL,
        long_pct REAL, short_pct REAL,
        long_volume REAL, short_volume REAL,
        avg_long REAL, avg_short REAL,
        PRIMARY KEY (pair, ts)
      )`,
      `CREATE TABLE IF NOT EXISTS book_snapshots (
        instrument TEXT NOT NULL,
        ts INTEGER NOT NULL,
        price REAL NOT NULL,
        order_book TEXT,
        position_book TEXT,
        PRIMARY KEY (instrument, ts)
      )`,
    ],
    'write',
  );
  bookTablesReady = true;
};

/** Myfxbook の建玉（ペアごと）を Turso に1行ずつ記録し、古い記録を消す。失敗しても /flow は止めない（呼び出し側で握りつぶす）。 */
const recordFlowSnapshots = async (
  env: Env,
  rows: { pair: FlowPair; longPct: number; shortPct: number; longVolume: number; shortVolume: number; avgLongPrice?: number; avgShortPrice?: number }[],
): Promise<void> => {
  const db = tursoClient(env);
  if (!db || rows.length === 0) return;
  await ensureBookTables(db);
  const ts = Date.now();
  await db.batch(
    [
      ...rows.map((r) => ({
        sql: 'INSERT OR REPLACE INTO flow_snapshots (pair, ts, long_pct, short_pct, long_volume, short_volume, avg_long, avg_short) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        args: [r.pair, ts, r.longPct, r.shortPct, r.longVolume, r.shortVolume, r.avgLongPrice ?? null, r.avgShortPrice ?? null],
      })),
      { sql: 'DELETE FROM flow_snapshots WHERE ts < ?', args: [ts - FLOW_RECORD_KEEP_DAYS * 86_400_000] },
    ],
    'write',
  );
};

/** ポジションの推定に使う記録（ペアごと・古い順）。1回の問い合わせで全ペア分を読む。 */
const loadFlowRecordsByPair = async (db: Client, now: number): Promise<Map<string, FlowRecord[]>> => {
  const res = await db.execute({
    sql: 'SELECT pair, ts, avg_long, avg_short, long_volume, short_volume FROM flow_snapshots WHERE ts >= ? ORDER BY ts',
    args: [now - POSITION_LOOKBACK_H * 3_600_000],
  });
  const num = (v: unknown): number | null => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  const by = new Map<string, FlowRecord[]>();
  for (const r of res.rows) {
    const pair = String(r.pair);
    const list = by.get(pair) ?? [];
    list.push({ ts: Number(r.ts), avgLong: num(r.avg_long), avgShort: num(r.avg_short), longVolume: num(r.long_volume) ?? 0, shortVolume: num(r.short_volume) ?? 0 });
    by.set(pair, list);
  }
  return by;
};

/**
 * ポジションの分布が無いときの理由。records = null は Turso 未設定。
 * 記録の数は「平均取得価格のある記録」（positionBookFromRecords が使うもの）を数える。
 */
const positionStatusOf = (positionBook: OrderBookPayload['positionBook'], records: FlowRecord[] | null): OrderBookPayload['positionStatus'] => {
  if (positionBook) return undefined;
  if (records == null) return { reason: 'no_db' };
  return { reason: 'collecting', records: records.filter((r) => r.avgLong != null || r.avgShort != null).length, needed: MIN_POSITION_RECORDS };
};

/** 1ペアの板（注文・ポジション）を推定する。ts はスナップショットの時刻（:00 / :20 / :40）。 */
const computeBook = async (
  instrument: string,
  ts: number,
  // records: null = Turso 未設定 / undefined = 読み込み失敗
  ctx: { retail: Map<string, { longPct: number; shortPct: number }>; records: Map<string, FlowRecord[]> | null | undefined; goldSpot: number | null },
): Promise<OrderBookPayload | null> => {
  const pair = instrument.replace('_', '/');
  // 1時間足。XAU は金先物なので、現物価格との差だけ平行移動する（取れなければ先物のまま）。
  const h1 = await fetchYahooCandles(YAHOO_SYMBOL[instrument], YAHOO_INTERVAL['1h']);
  const shift = instrument === 'XAU_USD' && ctx.goldSpot != null ? ctx.goldSpot - h1.currentRate : 0;
  const bars = h1.candles.slice(0, -1).map((c) => ({ high: c.high + shift, low: c.low + shift, close: c.close + shift }));
  const price = h1.currentRate + shift;
  const orderBook = estimateOrderBook(bars, price, instrument, { retail: ctx.retail.get(pair) ?? null, now: ts });
  const records = ctx.records?.get(pair) ?? [];
  const positionBook = ctx.records ? positionBookFromRecords(records, price, instrument, ts) : null;
  if (!orderBook && !positionBook) return null;
  const positionStatus: OrderBookPayload['positionStatus'] =
    ctx.records === undefined ? { reason: 'error' } : positionStatusOf(positionBook, ctx.records ? records : null);
  return { instrument, orderBook, positionBook, generatedAt: ts, source: 'estimate', positionStatus };
};

/** /flow の保存データから、ペアごとの個人の建玉の割合（偏り）を読む。 */
const loadRetailMix = async (env: Env): Promise<Map<string, { longPct: number; shortPct: number }>> => {
  const out = new Map<string, { longPct: number; shortPct: number }>();
  try {
    for (const pf of JSON.parse((await env.STRENGTH_KV.get(KV_FLOW)) ?? '[]') as PairFlow[]) out.set(pf.pair, { longPct: pf.longPct, shortPct: pf.shortPct });
  } catch {
    // 偏りなしとして推定
  }
  return out;
};

/**
 * Cron（5分ごと）から呼ぶ: 20 分スロットの最初の回（:00〜:04 / :20〜:24 / :40〜:44）に、全ペアのスナップショットを作って Turso に保存する。
 * サブリクエストは Yahoo 8 ＋ 金の現物 1 ＋ KV 1 ＋ Turso 3 程度。Turso 未設定なら何もしない。
 */
const storeBookSnapshots = async (env: Env): Promise<void> => {
  const db = tursoClient(env);
  if (!db) return;
  const now = Date.now();
  if (now - snapshotTime(now) >= 5 * 60 * 1000) return; // このスロットの最初の回だけ
  const ts = snapshotTime(now);
  await ensureBookTables(db);
  const ctx = { retail: await loadRetailMix(env), records: await loadFlowRecordsByPair(db, now), goldSpot: await fetchGoldSpot().catch(() => null) };
  const books: OrderBookPayload[] = [];
  for (const instrument of BOOK_INSTRUMENTS) {
    try {
      const b = await computeBook(instrument, ts, ctx);
      if (b) books.push(b);
    } catch (e) {
      console.error(`板のスナップショット ${instrument} 失敗:`, e);
    }
  }
  if (!books.length) return;
  await db.batch(
    [
      ...books.map((b) => ({
        sql: 'INSERT OR IGNORE INTO book_snapshots (instrument, ts, price, order_book, position_book) VALUES (?, ?, ?, ?, ?)',
        args: [b.instrument, ts, b.orderBook?.price ?? b.positionBook?.price ?? 0, b.orderBook ? JSON.stringify(b.orderBook) : null, b.positionBook ? JSON.stringify(b.positionBook) : null],
      })),
      { sql: 'DELETE FROM book_snapshots WHERE ts < ?', args: [ts - BOOK_SNAPSHOT_KEEP_DAYS * 86_400_000] },
    ],
    'write',
  );
};

/** 保存済みのスナップショット（at 以前でいちばん新しいもの。at 省略でいちばん新しいもの）。無ければ null。 */
const loadBookSnapshot = async (db: Client, instrument: string, at: number | null): Promise<OrderBookPayload | null> => {
  await ensureBookTables(db);
  const res = await db.execute({
    sql: 'SELECT ts, order_book, position_book FROM book_snapshots WHERE instrument = ? AND ts <= ? ORDER BY ts DESC LIMIT 1',
    args: [instrument, at ?? Number.MAX_SAFE_INTEGER],
  });
  const r = res.rows[0];
  if (!r) return null;
  const parse = (v: unknown) => (v == null ? null : (JSON.parse(String(v)) as OrderBookPayload['orderBook']));
  const positionBook = parse(r.position_book);
  let positionStatus: OrderBookPayload['positionStatus'];
  if (!positionBook) {
    // 保存時にポジションが無かったスナップショット: いまの記録の数を数えて理由に出す
    try {
      const pair = instrument.replace('_', '/');
      positionStatus = positionStatusOf(null, (await loadFlowRecordsByPair(db, Date.now())).get(pair) ?? []);
    } catch {
      positionStatus = { reason: 'error' };
    }
  }
  return { instrument, orderBook: parse(r.order_book), positionBook, generatedAt: Number(r.ts), source: 'estimate', positionStatus };
};

const handleOrderBook = async (env: Env, url: URL): Promise<Response> => {
  const instrument = url.searchParams.get('instrument') || 'USD_JPY';
  if (!YAHOO_SYMBOL[instrument]) return new Response(JSON.stringify({ error: '未対応のペアです' }), { headers: CORS_HEADERS });
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: CORS_HEADERS });
  const db = tursoClient(env);

  // 過去の時刻を指定（OANDA の time パラメータと同じ）: 保存済みのスナップショットから返す。
  const timeParam = url.searchParams.get('time');
  if (timeParam) {
    const at = /^\d+$/.test(timeParam) ? Number(timeParam) : Date.parse(timeParam);
    if (!Number.isFinite(at)) return json({ error: 'time は ISO8601 か ms で指定してください' });
    if (!db) return json({ error: '過去の板は、Turso を設定するとスナップショットが保存されて見られるようになります' });
    try {
      const snap = await loadBookSnapshot(db, instrument, at);
      return snap ? new Response(JSON.stringify(snap), { headers: CORS_HEADERS }) : json({ error: 'その時刻のスナップショットはまだありません' });
    } catch (e) {
      console.error('/orderbook 過去のスナップショット 失敗:', e);
      return json({ error: 'スナップショットを読めませんでした' });
    }
  }

  // いちばん新しいスナップショット（直近のスロットのもの）があればそれを返す。
  const now = Date.now();
  if (db) {
    try {
      const snap = await loadBookSnapshot(db, instrument, null);
      if (snap && snap.generatedAt >= snapshotTime(now) - SNAPSHOT_INTERVAL_MS) return new Response(JSON.stringify(snap), { headers: CORS_HEADERS });
    } catch (e) {
      console.error('/orderbook スナップショット 読み込み失敗:', e);
    }
  }

  // 無ければ（Turso 未設定・最初のスロット前など）、いまのスロットの時刻でその場で推定する（スロットの間は Worker のメモリ＋Cache API に置く）。
  let hit = obMemCache.get(instrument) ?? null;
  if (!hit) {
    try {
      const c = await caches.default.match(obCacheKey(instrument));
      if (c) {
        const body = await c.text();
        hit = { body, generatedAt: (JSON.parse(body) as OrderBookPayload).generatedAt };
      }
    } catch {
      // キャッシュが読めなければ作り直す
    }
  }
  // 同じスロット（20分）の推定はスナップショットと同じく固定（OANDA も 20 分の間は同じ板を返す）。
  if (hit && hit.generatedAt === snapshotTime(now)) return new Response(hit.body, { headers: CORS_HEADERS });
  try {
    const ctx = {
      retail: await loadRetailMix(env),
      records: db ? await loadFlowRecordsByPair(db, now).catch(() => undefined) : null, // undefined = 読み込み失敗
      goldSpot: instrument === 'XAU_USD' ? await fetchGoldSpot().catch(() => null) : null,
    };
    const payload = await computeBook(instrument, snapshotTime(now), ctx);
    if (!payload) return json({ error: '推定に必要な足が足りません。少し待って再試行してください' });
    const body = JSON.stringify(payload);
    obMemCache.set(instrument, { body, generatedAt: payload.generatedAt });
    try {
      await caches.default.put(
        obCacheKey(instrument),
        new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${SNAPSHOT_INTERVAL_MS / 1000}` } }),
      );
    } catch (e) {
      console.error('/orderbook キャッシュ保存 失敗:', e);
    }
    return new Response(body, { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/orderbook 失敗:', e);
    if (hit) return new Response(hit.body, { headers: CORS_HEADERS }); // 古くても無いよりよい
    return json({ error: '推定オーダーブックを作れませんでした。少し待って再試行してください' });
  }
};

// ---------------------------------------------------------------------------
// /sessions: 東京・ロンドン・NY の動きの予想に使う材料（予想そのものは画面側の forecastSessions。src/lib/sessionForecast.ts）。
//   - セッションのくせ: 現物の1時間足（1か月）から、セッションごとの平均値幅・上げの割合・前のセッションの高安を抜ける割合
//   - 出来高の抵抗線: 価格帯別出来高（POC・VAH・VAL・山）。先物の出来高があるペアは出来高、無いペア（クロス円）は滞在時間で代用
//   - セッションごとの出来高の割合（先物の出来高を、時刻で現物の足に合わせる）
// 価格は現物の基準（XAU は金先物 GC=F を現物価格との差だけ平行移動）。Worker のメモリ＋Cache API に 30 分置く。
// ---------------------------------------------------------------------------
const SESSIONS_TTL_MS = 30 * 60 * 1000;
const sessionsMemCache = new Map<string, { body: string; generatedAt: number }>();
const sessionsCacheKey = (instrument: string) => new Request(`https://sessions-cache.internal/${encodeURIComponent(instrument)}`);

const buildSessions = async (instrument: string): Promise<SessionsPayload> => {
  const spotRes = await fetchYahooCandles(YAHOO_SYMBOL[instrument], '60m', '1mo');
  // XAU は金先物の足なので、現物価格との差だけ平行移動（出来高は先物のものをそのまま使う）
  let shift = 0;
  if (instrument === 'XAU_USD') {
    const spot = await fetchGoldSpot().catch(() => null);
    if (spot != null) shift = spot - spotRes.currentRate;
  }
  const closed = spotRes.candles.slice(0, -1).filter((c) => typeof c.t === 'number' && typeof c.open === 'number');
  const volumeByT = new Map<number, number>();
  let levels: VolumeLevel[] = [];
  let levelSource: SessionsPayload['levelSource'] = 'time';
  const currentRate = spotRes.currentRate + shift;
  const fut = VOLUME_SYMBOL[instrument];
  if (instrument === 'XAU_USD') {
    for (const c of closed) if (typeof c.volume === 'number' && c.volume > 0) volumeByT.set(c.t as number, c.volume);
    const raw = computeVolumeProfile(closed);
    if (raw) {
      levels = profileToLevels(mapProfile(raw, (x) => x + shift));
      levelSource = 'volume';
    }
  } else if (fut) {
    try {
      const f = await fetchYahooCandles(fut.symbol, '60m', '1mo');
      const fClosed = f.candles.slice(0, -1);
      for (const c of fClosed) if (typeof c.t === 'number' && typeof c.volume === 'number' && c.volume > 0) volumeByT.set(c.t, c.volume);
      const raw = computeVolumeProfile(fClosed);
      if (raw) {
        levels = profileToLevels(mapProfile(raw, (x) => futuresLevelToSpot(x, f.currentRate, spotRes.currentRate, fut.invert)));
        levelSource = 'volume';
      }
    } catch (e) {
      console.error(`/sessions ${instrument} 先物の出来高 失敗:`, e);
    }
  }
  if (!levels.length) {
    // 出来高が無いペア: 各足に同じ重みを付けて「滞在時間」で価格帯別の分布を作る
    const raw = computeVolumeProfile(closed.map((c) => ({ ...c, volume: 1 })));
    if (raw) levels = profileToLevels(mapProfile(raw, (x) => x + shift));
    levelSource = 'time';
  }
  const bars: HourBar[] = closed.map((c) => ({
    t: c.t as number,
    open: (c.open as number) + shift,
    high: c.high + shift,
    low: c.low + shift,
    close: c.close + shift,
    volume: volumeByT.get(c.t as number),
  }));
  return {
    instrument,
    currentRate,
    stats: sessionStats(bars, pipSize(instrument)),
    levels,
    levelSource,
    refs: priceRefs(bars), // 前日・今日・直前のセッションの高値/安値
    generatedAt: Date.now(),
  };
};

/** ボリュームプロファイル → 抵抗線の一覧（POC・VAH・VAL・山）。 */
const profileToLevels = (p: VolumeProfile): VolumeLevel[] => [
  { kind: 'poc', price: p.poc },
  { kind: 'vah', price: p.vah },
  { kind: 'val', price: p.val },
  ...p.hvns.map((price) => ({ kind: 'hvn' as const, price })),
];

const handleSessions = async (url: URL): Promise<Response> => {
  const instrument = url.searchParams.get('instrument') || 'USD_JPY';
  if (!YAHOO_SYMBOL[instrument]) return new Response(JSON.stringify({ error: '未対応のペアです' }), { headers: CORS_HEADERS });
  let hit = sessionsMemCache.get(instrument) ?? null;
  if (!hit) {
    try {
      const c = await caches.default.match(sessionsCacheKey(instrument));
      if (c) {
        const body = await c.text();
        hit = { body, generatedAt: (JSON.parse(body) as SessionsPayload).generatedAt };
      }
    } catch {
      // 作り直す
    }
  }
  if (hit && Date.now() - hit.generatedAt < SESSIONS_TTL_MS) return new Response(hit.body, { headers: CORS_HEADERS });
  try {
    const payload = await buildSessions(instrument);
    const body = JSON.stringify(payload);
    sessionsMemCache.set(instrument, { body, generatedAt: payload.generatedAt });
    try {
      await caches.default.put(
        sessionsCacheKey(instrument),
        new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${SESSIONS_TTL_MS / 1000}` } }),
      );
    } catch (e) {
      console.error('/sessions キャッシュ保存 失敗:', e);
    }
    return new Response(body, { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/sessions 失敗:', e);
    if (hit) return new Response(hit.body, { headers: CORS_HEADERS });
    return new Response(JSON.stringify({ error: 'セッションの材料を取得できませんでした。少し待って再試行してください' }), { headers: CORS_HEADERS });
  }
};

// ---------------------------------------------------------------------------
// /ranking: RR好機ボード（cron で KV キャッシュ）
// ---------------------------------------------------------------------------
// RR好機ボード（エッジページ）。各ペアの TF分析（/mtf と同じ buildMtf）から、RR が出た時間足を1カードにする
// （cardsFromMtf）。RR・損切り・目標・入りどき・逆指値の目安は TF分析ページと同じ。
// /mtf のキャッシュが新しければそれを使い、古ければ軽量版（セッション予測・AI 解説なし）で作り直す。
// Jev が使用上限/失敗（プライスアクション分類が Workers AI に落ちた）なら一定時間 Jev を止め、ブレイク確率なしで計算する。
// 1リクエスト50サブリクエスト上限を超えないよう、cron でペアをローテーション構築して KV に蓄積する。
const KV_RANKING = 'ranking';
const RANKING_GROUP_SIZE = 2; // 1 tick で構築するペア数（1ペア ≒ 足4＋先物出来高≤4＋Jev 4 = 12 サブリクエスト）
const RANKING_TICK_MS = 5 * 60 * 1000; // cron 間隔（ローテーションの単位）
const RANKING_JEV_COOLDOWN_MS = 30 * 60 * 1000; // Jev 使用上限/失敗時に Jev を止める時間
const RANKING_MTF_MAX_AGE_MS = 15 * 60 * 1000; // これより新しい /mtf のキャッシュはそのまま使う

interface RankingKv {
  pairs: Record<string, RrCard[]>; // instrument -> 好機カード
  perPairAt: Record<string, number>; // instrument -> 最終構築時刻
  jevCooldownUntil: number; // この時刻まで Jev を使わない（0=制限なし）
  failed: string[];
}

// 1ペアの TF分析（/mtf のキャッシュ or 軽量版で作り直し）→ 好機カード。
const buildPairCards = async (env: Env, instrument: string, jevState: { paused: boolean }): Promise<RrCard[]> => {
  let payload: MtfPayload | null = null;
  const cached = await env.STRENGTH_KV.get(`${KV_MTF_PREFIX}${instrument}`);
  if (cached) {
    try {
      const p = JSON.parse(cached) as MtfPayload;
      if (Date.now() - p.generatedAt < RANKING_MTF_MAX_AGE_MS && p.timeframes.every((t) => 'timing' in t)) payload = p;
    } catch {
      // 作り直す
    }
  }
  if (!payload) {
    payload = await buildMtf(env, instrument, { light: true, skipPa: jevState.paused });
    if (payload.paEngine === 'workers-ai') jevState.paused = true; // Jev が失敗して Workers AI に落ちた
  }
  return cardsFromMtf(payload);
};

// cron 用: ローテーションで RANKING_GROUP_SIZE ペアずつ構築し、KV にマージする（他ペアは保持）。
const updateRankingGroup = async (env: Env): Promise<void> => {
  const raw = await env.STRENGTH_KV.get(KV_RANKING);
  const kv: RankingKv = raw ? (JSON.parse(raw) as RankingKv) : { pairs: {}, perPairAt: {}, jevCooldownUntil: 0, failed: [] };
  const now = Date.now();
  const groups = Math.ceil(RANKING_PAIRS.length / RANKING_GROUP_SIZE);
  const groupIdx = Math.floor(now / RANKING_TICK_MS) % groups;
  const group = RANKING_PAIRS.slice(groupIdx * RANKING_GROUP_SIZE, groupIdx * RANKING_GROUP_SIZE + RANKING_GROUP_SIZE);
  const wasCooling = now < kv.jevCooldownUntil;
  const jevState = { paused: wasCooling };
  const failed = new Set(kv.failed ?? []);
  for (const instrument of group) {
    try {
      kv.pairs[instrument] = await buildPairCards(env, instrument, jevState);
      kv.perPairAt[instrument] = now;
      failed.delete(instrument);
    } catch (e) {
      console.error(`/ranking ${instrument} 失敗:`, e);
      failed.add(instrument);
    }
  }
  // この回に新たに Jev 上限/失敗を踏んだら（冷却中でなかったのに停止したら）冷却を開始する。
  if (jevState.paused && !wasCooling) kv.jevCooldownUntil = now + RANKING_JEV_COOLDOWN_MS;
  kv.failed = [...failed];
  await env.STRENGTH_KV.put(KV_RANKING, JSON.stringify(kv));
};

// クライアント向け: KV の全ペアのカードを集約して返す。未構築なら現グループだけ lazy 構築。
const handleRanking = async (env: Env): Promise<Response> => {
  let raw = await env.STRENGTH_KV.get(KV_RANKING);
  if (!raw) {
    try {
      await updateRankingGroup(env);
      raw = await env.STRENGTH_KV.get(KV_RANKING);
    } catch (e) {
      console.error('/ranking lazy 構築 失敗:', e);
    }
  }
  const now = Date.now();
  if (!raw) {
    const empty: RrBoardSnapshot = { cards: [], jevPaused: false, failed: [], generatedAt: now };
    return new Response(JSON.stringify(empty), { headers: CORS_HEADERS });
  }
  const kv = JSON.parse(raw) as RankingKv;
  const times = Object.values(kv.perPairAt ?? {});
  const snap: RrBoardSnapshot = {
    cards: sortCards(Object.values(kv.pairs ?? {}).flat()),
    jevPaused: now < (kv.jevCooldownUntil ?? 0),
    failed: kv.failed ?? [],
    generatedAt: times.length ? Math.max(...times) : now,
  };
  return new Response(JSON.stringify(snap), { headers: CORS_HEADERS });
};

// ---- 4時間足の出来高インジケーター(/volume): CME 先物の出来高から RVOL・増減トレンド・OBV の向き ----
// 表示されたときだけ作り直す（30分 TTL の KV キャッシュ。Cron は使わない＝KV 書き込みは閲覧時のみ）。
const KV_VOLUME = 'volume';
const VOLUME_TTL_MS = 30 * 60 * 1000;

const buildVolume = async (): Promise<VolumeSnapshot> => {
  const pairs: PairVolume[] = [];
  for (const { instrument, symbol, invert } of VOLUME_SOURCES) {
    if (!symbol) {
      pairs.push({ instrument, source: null, indicators: null }); // クロス円は単独の先物が無い
      continue;
    }
    try {
      const { candles } = await fetchYahooCandles(symbol, YAHOO_INTERVAL['4h']);
      const indicators = computeVolumeIndicators(candles.slice(0, -1), invert); // 形成中の足は除外
      // 価格帯別出来高は解像度のため1時間足（1か月分）で集計し、現物の目盛りに換算する。
      let profile: VolumeProfile | null = null;
      let spotRate: number | null = null;
      try {
        const h1 = await fetchYahooCandles(symbol, YAHOO_INTERVAL['1h']);
        spotRate =
          instrument === 'XAU_USD' ? await fetchGoldSpot() : (await fetchYahooCandles(YAHOO_SYMBOL[instrument], YAHOO_INTERVAL['4h'])).currentRate;
        const raw = computeVolumeProfile(h1.candles.slice(0, -1));
        if (raw && spotRate != null) {
          const spot = spotRate;
          profile = mapProfile(raw, (x) => futuresLevelToSpot(x, h1.currentRate, spot, invert));
        }
      } catch (e) {
        console.error(`/volume ${instrument} 価格帯別出来高 失敗:`, e);
      }
      pairs.push({ instrument, source: symbol, indicators, profile, spotRate });
    } catch (e) {
      console.error(`/volume ${instrument} 取得失敗:`, e);
      pairs.push({ instrument, source: symbol, indicators: null });
    }
  }
  return { timeframe: '4h', pairs, generatedAt: Date.now() };
};

const handleVolume = async (env: Env): Promise<Response> => {
  const cached = await env.STRENGTH_KV.get(KV_VOLUME);
  if (cached) {
    try {
      if (Date.now() - (JSON.parse(cached) as VolumeSnapshot).generatedAt < VOLUME_TTL_MS) {
        return new Response(cached, { headers: CORS_HEADERS });
      }
    } catch {
      // 作り直す
    }
  }
  try {
    const snap = await buildVolume();
    if (snap.pairs.some((p) => p.indicators)) await env.STRENGTH_KV.put(KV_VOLUME, JSON.stringify(snap));
    return new Response(JSON.stringify(snap), { headers: CORS_HEADERS });
  } catch (e) {
    console.error('/volume 失敗:', e);
    if (cached) return new Response(cached, { headers: CORS_HEADERS });
    return new Response(JSON.stringify({ error: 'データ取得に失敗しました。少し待って再試行してください' }), { headers: CORS_HEADERS });
  }
};

export default {
  // Cron: event.cron でジョブを出し分け。失敗時は前回値を保持。
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    let job: (env: Env) => Promise<unknown>;
    switch (event.cron) {
      case '30 0 * * *':
        job = updateDaily; // 日足（年初起点）1日1回
        break;
      case '15 * * * *':
        // /flow の建玉情報（Myfxbook）、毎時。あわせて投機筋(CFTC COT)を stale 時だけ更新し、
        // ゴールドの日次の大口推定（CME 金先物の建玉）も新しい取引日があれば取り込む。
        job = async (e: Env) => {
          await updateFlow(e);
          await refreshCotIfStale(e);
          await refreshGoldOi(e);
        };
        break;
      case '*/5 * * * *':
        // RR好機ボード（ペアをローテーション構築・5分ごと）。20分スロットの最初の回は、推定オーダーブックのスナップショットも保存。
        job = async (e: Env) => {
          await updateRankingGroup(e);
          try {
            await storeBookSnapshots(e);
          } catch (err) {
            console.error('板のスナップショット保存 失敗:', err);
          }
        };
        break;
      default:
        job = updateIntraday; // '0 */2 * * *' 15分足（4時間前/当日）2時間ごと
    }
    // 失敗は「データの定期取得の失敗」として通知に記録。同じ cron が次に成功したら消す。
    const tag = `[${event.cron}]`;
    ctx.waitUntil(
      job(env).then(
        () => resolveIssues(env, ['data_fetch'], (i) => i.detail.startsWith(tag)),
        (e) => {
          console.error(`Cron 失敗（前回値を保持）${tag}:`, e);
          return reportIssue(env, 'data_fetch', `${tag} ${String(e)}`);
        },
      ),
    );
  },

  // クライアント向け: KV の intraday/daily を返す。無ければ初回のみ算出（cold-start解消）。
  // Twelve Data は 8 credits/分の制限があり、8シンボル一括(7ペア+XAU/USD)=8 credits のため、
  // 1リクエストで取得するデータセットは最大1つに絞る（intraday優先）。
  async fetch(req: Request, env: Env): Promise<Response> {
    // CORS プリフライト。
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
    // ルーティング: /flow=取引量、/news=ニュース、/econ-explain=経済指標のAI解説、/stoploss=損切り提案、/mtf=TF分析、/ltf=下位足、/ranking=ランキング、/volume=4h出来高、/system-status=エラー通知、他=通貨強弱。
    const reqUrl = new URL(req.url);
    const pathname = reqUrl.pathname;
    if (pathname === '/flow') return handleFlow(env);
    if (pathname === '/news') return handleNews(env);
    if (pathname === '/econ-explain') return handleEconExplain(env, reqUrl);
    if (pathname === '/stoploss') return handleStopLoss(env, reqUrl);
    if (pathname === '/mtf') return handleMtf(env, reqUrl);
    if (pathname === '/ltf') return handleLtf(reqUrl);
    if (pathname === '/orderbook') return handleOrderBook(env, reqUrl);
    if (pathname === '/sessions') return handleSessions(reqUrl);
    if (pathname === '/ranking') return handleRanking(env);
    if (pathname === '/volume') return handleVolume(env);
    if (pathname === '/system-status') return handleSystemStatus(env);

    let intradayRaw = await env.STRENGTH_KV.get(KV_INTRADAY);
    let dailyRaw = await env.STRENGTH_KV.get(KV_DAILY);

    try {
      if (!intradayRaw) {
        intradayRaw = JSON.stringify(await updateIntraday(env)); // 8 credits
      } else if (!dailyRaw) {
        dailyRaw = JSON.stringify(await updateDaily(env)); // 8 credits（別リクエストで）
      }
    } catch (e) {
      // lazy取得の失敗（分次レート制限など）は致命的にしない。キャッシュ済み分だけ返す。
      console.error('通貨強弱 lazy取得 失敗:', e);
    }

    if (!intradayRaw && !dailyRaw) {
      return new Response(
        JSON.stringify({ error: '準備中です。少し待って「更新」を押してください' }),
        { headers: CORS_HEADERS },
      );
    }
    const body = `{"computedAt":${Date.now()},"intraday":${intradayRaw ?? 'null'},"daily":${dailyRaw ?? 'null'}}`;
    return new Response(body, { headers: CORS_HEADERS });
  },
};
