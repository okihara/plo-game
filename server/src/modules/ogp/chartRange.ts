// 収支推移グラフの値域を求める（純関数）

export interface ChartSeriesPoint {
  c: number;
  e: number;
  s: number;
  n: number;
}

/**
 * 全系列（累積・EV・SD・NoSD）を通した最小値・最大値を返す。0 は常に範囲に含める。
 *
 * Math.min(...values) のようにスプレッドで渡すと、要素数が多いとき
 * 引数の上限を超えて RangeError (Maximum call stack size exceeded) になるため、
 * ループで求める。
 */
export function profitChartRange(points: readonly ChartSeriesPoint[]): { min: number; max: number } {
  let min = 0;
  let max = 0;
  for (const pt of points) {
    for (const v of [pt.c, pt.e, pt.s, pt.n]) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return { min, max };
}
