// Discord 通知に添えるローソク足チャートの PNG（純関数。Alert Worker とテストで共有）。
// Cloudflare Workers には画像を描く仕組み（canvas）が無く、外部の画像サービスに相場のデータを渡したくもないので、
// 色番号の画素の配列に自前で描き、パレット形式の PNG に書き出す（文字は描かない。数値は通知の本文に書く）。
// - 色はパレット（8色）だけなので画素データが小さく、Workers の CPU 時間の上限にも収まる
// - 圧縮（zlib 形式の deflate）は呼び出し側から渡す（Workers は CompressionStream、テストは node:zlib）
import type { Candle } from './stoploss';

/** パレット（色番号 → RGB） */
export const PALETTE: [number, number, number][] = [
  [255, 255, 255], // 0 背景
  [236, 239, 243], // 1 目盛りの線
  [22, 163, 74], // 2 陽線
  [220, 38, 38], // 3 陰線
  [124, 58, 237], // 4 ライン（ローリバ）
  [233, 222, 253], // 5 ラインの許容幅（タッチとみなす帯）
  [107, 114, 128], // 6 現在値
  [148, 163, 184], // 7 枠
];
export const C = { bg: 0, grid: 1, up: 2, down: 3, line: 4, band: 5, price: 6, frame: 7 } as const;

export interface ChartInput {
  candles: Candle[]; // 古い順。open が無い足は前の足の終値を始値にする
  level?: number; // 強調する水平線（ローリバのライン）
  tol?: number; // ラインの許容幅（帯で塗る）
  price?: number; // 現在値（点線）
  marks?: { price: number; color: number; dash?: number }[]; // そのほかの水平線（RR好機の損切り・利確目標など。2px）
  width?: number;
  height?: number;
}

/** チャートを色番号の画素（1画素1バイト）に描く */
export function renderChart(input: ChartInput): { pixels: Uint8Array; width: number; height: number } {
  const width = input.width ?? 560;
  const height = input.height ?? 280;
  const px = new Uint8Array(width * height); // 0=背景
  const set = (x: number, y: number, c: number) => {
    if (x >= 0 && x < width && y >= 0 && y < height) px[y * width + x] = c;
  };
  const rect = (x0: number, y0: number, x1: number, y1: number, c: number) => {
    for (let y = Math.max(0, Math.min(y0, y1)); y <= Math.min(height - 1, Math.max(y0, y1)); y++)
      for (let x = Math.max(0, Math.min(x0, x1)); x <= Math.min(width - 1, Math.max(x0, x1)); x++) px[y * width + x] = c;
  };
  const hline = (y: number, c: number, dash = 0, thick = 1) => {
    for (let t = 0; t < thick; t++) for (let x = 0; x < width; x++) if (!dash || Math.floor(x / dash) % 2 === 0) set(x, y + t, c);
  };

  const bars = input.candles.filter((b) => Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close));
  const pad = 8;
  if (!bars.length) return { pixels: px, width, height };

  // 縦の範囲: 足の高安とライン（許容幅込み）・現在値が全部入るように、上下 6% の余白
  const vals = bars.flatMap((b) => [b.high, b.low]);
  if (input.level != null) vals.push(input.level + (input.tol ?? 0), input.level - (input.tol ?? 0));
  if (input.price != null) vals.push(input.price);
  for (const m of input.marks ?? []) if (Number.isFinite(m.price)) vals.push(m.price);
  let hi = Math.max(...vals);
  let lo = Math.min(...vals);
  const span0 = hi - lo || Math.abs(hi) * 0.001 || 1;
  hi += span0 * 0.06;
  lo -= span0 * 0.06;
  const yOf = (v: number) => Math.round(pad + ((hi - v) / (hi - lo)) * (height - pad * 2));

  // 目盛りの線（横4本）
  for (let i = 1; i < 5; i++) hline(Math.round(pad + ((height - pad * 2) * i) / 5), C.grid);

  // ラインの許容幅（帯）→ ライン
  if (input.level != null) {
    if (input.tol) rect(0, yOf(input.level + input.tol), width - 1, yOf(input.level - input.tol), C.band);
    hline(yOf(input.level) - 1, C.line, 0, 3);
  }

  // ローソク足
  const step = (width - pad * 2) / bars.length;
  const bodyW = Math.max(1, Math.floor(step * 0.6));
  bars.forEach((b, i) => {
    const open = b.open ?? (i > 0 ? bars[i - 1].close : b.close);
    const color = b.close >= open ? C.up : C.down;
    const cx = Math.round(pad + step * i + step / 2);
    rect(cx, yOf(b.high), cx, yOf(b.low), color); // ヒゲ
    const x0 = cx - Math.floor(bodyW / 2);
    rect(x0, yOf(Math.max(open, b.close)), x0 + bodyW - 1, yOf(Math.min(open, b.close)), color); // 実体
  });

  // 損切り・利確目標などの水平線（足の上に重ねる）
  for (const m of input.marks ?? []) if (Number.isFinite(m.price)) hline(yOf(m.price), m.color, m.dash ?? 0, 2);

  // 現在値（点線）
  if (input.price != null) hline(yOf(input.price), C.price, 4);

  // 枠
  hline(0, C.frame);
  hline(height - 1, C.frame);
  for (let y = 0; y < height; y++) {
    set(0, y, C.frame);
    set(width - 1, y, C.frame);
  }
  return { pixels: px, width, height };
}

// ---- PNG（パレット形式・8bit）----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const chunk = (type: string, data: Uint8Array): Uint8Array => {
  const typed = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i++) typed[i] = type.charCodeAt(i);
  typed.set(data, 4);
  const out = new Uint8Array(12 + data.length);
  out.set(u32(data.length), 0);
  out.set(typed, 4);
  out.set(u32(crc32(typed)), 8 + data.length);
  return out;
};

/** 色番号の画素を PNG にする。deflate は zlib 形式（RFC 1950）で圧縮する関数 */
export async function encodePng(
  img: { pixels: Uint8Array; width: number; height: number },
  deflate: (data: Uint8Array) => Promise<Uint8Array>,
  palette: [number, number, number][] = PALETTE,
): Promise<Uint8Array> {
  const { pixels, width, height } = img;
  const raw = new Uint8Array((width + 1) * height); // 各行の先頭はフィルタ種別 0
  for (let y = 0; y < height; y++) raw.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  const ihdr = new Uint8Array([...u32(width), ...u32(height), 8, 3, 0, 0, 0]); // 8bit・パレット
  const plte = new Uint8Array(palette.flat());
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('PLTE', plte),
    chunk('IDAT', await deflate(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
