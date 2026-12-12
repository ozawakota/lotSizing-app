import { describe, it, expect } from 'vitest';
import { deflateSync, inflateSync } from 'node:zlib';
import { C, encodePng, renderChart } from '../chartPng';

const deflate = async (d: Uint8Array) => new Uint8Array(deflateSync(d));
const bars = Array.from({ length: 30 }, (_, i) => {
  const o = 150 + Math.sin(i / 3) * 0.5;
  const c = o + (i % 2 ? 0.2 : -0.2);
  return { open: o, close: c, high: Math.max(o, c) + 0.1, low: Math.min(o, c) - 0.1 };
});

describe('renderChart', () => {
  it('指定の大きさで、ライン・帯・陽線/陰線の色が入る', () => {
    const img = renderChart({ candles: bars, level: 150.0, tol: 0.05, price: 150.2, width: 300, height: 150 });
    expect(img.width).toBe(300);
    expect(img.pixels.length).toBe(300 * 150);
    const used = new Set(img.pixels);
    for (const c of [C.bg, C.up, C.down, C.line, C.band, C.price, C.frame]) expect(used.has(c)).toBe(true);
  });
  it('損切り・利確目標の線は範囲外でも縦の範囲に入れて描く', () => {
    const img = renderChart({ candles: bars, marks: [{ price: 148.0, color: C.down, dash: 6 }, { price: 152.5, color: C.up, dash: 6 }], width: 200, height: 100 });
    // 一番上と一番下の近く（余白の内側）に線がある
    const rowHas = (y: number, c: number) => img.pixels.slice(y * 200, (y + 1) * 200).some((p) => p === c);
    const rows = Array.from({ length: 100 }, (_, y) => y);
    expect(rows.some((y) => y < 20 && rowHas(y, C.up))).toBe(true);
    expect(rows.some((y) => y > 80 && rowHas(y, C.down))).toBe(true);
  });
  it('足が無くても落ちない（背景だけ）', () => {
    const img = renderChart({ candles: [], width: 10, height: 5 });
    expect([...img.pixels].every((p) => p === C.bg)).toBe(true);
  });
});

describe('encodePng', () => {
  it('PNG の署名・IHDR（パレット形式）を持ち、画素データを復元できる', async () => {
    const img = renderChart({ candles: bars, level: 150, width: 64, height: 32 });
    const png = await encodePng(img, deflate);
    expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(String.fromCharCode(...png.slice(12, 16))).toBe('IHDR');
    const dv = new DataView(png.buffer, png.byteOffset);
    expect(dv.getUint32(16)).toBe(64); // 幅
    expect(dv.getUint32(20)).toBe(32); // 高さ
    expect(png[24]).toBe(8); // 8bit
    expect(png[25]).toBe(3); // パレット
    // IDAT を探して展開すると (幅+1)×高さ バイト
    let off = 8;
    let idat: Uint8Array | null = null;
    while (off < png.length) {
      const len = dv.getUint32(off);
      const type = String.fromCharCode(...png.slice(off + 4, off + 8));
      if (type === 'IDAT') idat = png.slice(off + 8, off + 8 + len);
      off += 12 + len;
    }
    expect(idat).not.toBeNull();
    const raw = inflateSync(idat!);
    expect(raw.length).toBe(65 * 32);
    expect(raw[0]).toBe(0); // 行のフィルタ種別
    expect(raw[1 + 5]).toBe(img.pixels[5]);
  });
});
