import type { Bar } from '../types'

/**
 * Симулятор: свечи любого интервала на «текущий момент симуляции» собираются из минутных.
 * Последняя минута показывается недорисованной — так, как она выглядела в этот момент.
 * Только расчёты: часы симуляции — в stores/sim.ts, показ — в chart/controller.ts.
 */

/**
 * Минутная свеча, какой она была бы через долю frac (0…1) от её начала. Путь цены внутри минуты
 * неизвестен — берётся обычное приближение: открытие → крайность против закрытия → вторая
 * крайность → закрытие (у растущей свечи сначала лоу, потом хай).
 */
export function partialBar(b: Bar, frac: number): Bar {
  if (frac >= 1) return b
  const f = Math.max(0, frac)
  const pts = b.close >= b.open ? [b.open, b.low, b.high, b.close] : [b.open, b.high, b.low, b.close]
  const seg = Math.min(2, Math.floor(f * 3))
  const price = pts[seg] + (pts[seg + 1] - pts[seg]) * (f * 3 - seg)
  let high = Math.max(b.open, price)
  let low = Math.min(b.open, price)
  for (let i = 1; i <= seg; i++) {
    high = Math.max(high, pts[i])
    low = Math.min(low, pts[i])
  }
  return { time: b.time, open: b.open, high, low, close: price, volume: b.volume * f }
}

/** Начало свечи интервала, в которую попадает момент t: недели — с понедельника, месяцы — по календарю (UTC) */
export function bucketStart(t: number, tfId: string, tfSec: number): number {
  if (tfId === '1M') {
    const d = new Date(t * 1000)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000
  }
  // 1 января 1970 — четверг; первый понедельник — через 4 дня
  if (tfId === '1w') return Math.floor((t - 4 * 86_400) / 604_800) * 604_800 + 4 * 86_400
  return Math.floor(t / tfSec) * tfSec
}

/**
 * Дописывает в out свечи интервала, собранные из более мелких src (длиной srcSec) до момента now.
 * Свеча src, которая в момент now ещё идёт, берётся частично, если это минутка; более крупная — пропускается.
 */
export function aggregate(src: Bar[], srcSec: number, now: number, bucket: (t: number) => number, out: Bar[] = []): Bar[] {
  for (const b of src) {
    if (b.time >= now) break
    let x = b
    if (b.time + srcSec > now) {
      if (srcSec !== 60) break
      x = partialBar(b, (now - b.time) / 60)
    }
    const start = bucket(b.time)
    const last = out[out.length - 1]
    if (last && last.time === start) {
      if (x.high > last.high) last.high = x.high
      if (x.low < last.low) last.low = x.low
      last.close = x.close
      last.volume += x.volume
    } else out.push({ time: start, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume })
  }
  return out
}

/** Индекс первой свечи с time >= t */
export function lowerBound(bars: Bar[], t: number): number {
  let lo = 0
  let hi = bars.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (bars[mid].time < t) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Цена в момент now по минутным свечам; null — данных к этому моменту нет */
export function priceAt(m1: Bar[], now: number): number | null {
  const i = lowerBound(m1, now + 1e-9) - 1
  if (i < 0) return null
  const b = m1[i]
  return now < b.time + 60 ? partialBar(b, (now - b.time) / 60).close : b.close
}

/**
 * Момент, когда цена на отрезке (from, to] дошла до level: вверх (dir = 'up') или вниз.
 * Возвращает время (сек) и цену; null — не дошла.
 */
export function crossTime(m1: Bar[], from: number, to: number, level: number, dir: 'up' | 'down'): { t: number; price: number } | null {
  for (let i = Math.max(0, lowerBound(m1, from) - 1); i < m1.length; i++) {
    const b = m1[i]
    if (b.time >= to) break
    if (b.time + 60 <= from) continue
    const x = b.time + 60 > to ? partialBar(b, (to - b.time) / 60) : b
    if (dir === 'up' ? x.high >= level : x.low <= level) return { t: Math.min(to, b.time + 60), price: dir === 'up' ? Math.max(level, x.open) : Math.min(level, x.open) }
  }
  return null
}
