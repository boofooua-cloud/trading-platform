import { dayOf, holdOf, hourOf, pctOf, sizeOf, weekdayOf, type Marks } from './filters'
import { netOf, type Trade } from './types'

/**
 * Движок виджетов: любой показатель (метрика) можно посчитать по всем сделкам или разложить
 * по разрезу — времени, монете, метке, дню недели и так далее. Виджет доски — это пара
 * «метрика + разрез» и способ её показать; готовые виджеты каталога — именованные сочетания.
 */

// ---------- сводка по набору сделок ----------

/** Всё, из чего считаются метрики; собирается за один проход по сделкам в порядке закрытия */
export interface Agg {
  n: number
  wins: number
  losses: number
  profit: number
  loss: number
  net: number
  gross: number
  fees: number
  funding: number
  volume: number
  size: number
  sumPct: number
  sumWinPct: number
  sumLossPct: number
  hold: number
  maxHold: number
  minHold: number
  best: number
  worst: number
  bestPct: number
  worstPct: number
  longs: number
  /** сумма квадратов убытков — для разброса убытков */
  lossSq: number
  /** наибольшее падение накопленного итога от максимума, доллары */
  maxDD: number
  /** накопленный итог в момент перед этой просадкой (её вершина) */
  ddPeak: number
  winStreak: number
  lossStreak: number
  /** число дней, в которые закрывались сделки */
  days: number
  first: number
  last: number
}

export function aggregate(list: Trade[], tzMin = 0): Agg {
  const a: Agg = {
    n: 0, wins: 0, losses: 0, profit: 0, loss: 0, net: 0, gross: 0, fees: 0, funding: 0, volume: 0, size: 0,
    sumPct: 0, sumWinPct: 0, sumLossPct: 0, hold: 0, maxHold: 0, minHold: 0, best: 0, worst: 0, bestPct: 0, worstPct: 0,
    longs: 0, lossSq: 0, maxDD: 0, ddPeak: 0, winStreak: 0, lossStreak: 0, days: 0, first: 0, last: 0,
  }
  const trades = list.filter((t) => t.close > 0 && !t.partial).sort((x, y) => x.close - y.close)
  let peak = 0
  let streak = 0
  let lastDay = NaN
  for (const t of trades) {
    const net = netOf(t)
    const pct = pctOf(t)
    const hold = holdOf(t)
    if (!a.n) {
      a.first = t.close
      a.best = a.worst = net
      a.bestPct = a.worstPct = pct
      a.minHold = hold
    }
    a.n++
    a.last = t.close
    a.net += net
    a.gross += t.gross
    a.fees += t.fee
    a.funding += t.funding
    a.volume += t.vol
    a.size += sizeOf(t)
    a.sumPct += pct
    a.hold += hold
    if (hold > a.maxHold) a.maxHold = hold
    if (hold < a.minHold) a.minHold = hold
    if (net > a.best) a.best = net
    if (net < a.worst) a.worst = net
    if (pct > a.bestPct) a.bestPct = pct
    if (pct < a.worstPct) a.worstPct = pct
    if (t.side > 0) a.longs++
    if (net > 0) {
      a.wins++
      a.profit += net
      a.sumWinPct += pct
      streak = streak > 0 ? streak + 1 : 1
      if (streak > a.winStreak) a.winStreak = streak
    } else if (net < 0) {
      a.losses++
      a.loss -= net
      a.sumLossPct += pct
      a.lossSq += net * net
      streak = streak < 0 ? streak - 1 : -1
      if (-streak > a.lossStreak) a.lossStreak = -streak
    }
    if (a.net > peak) peak = a.net
    if (peak - a.net > a.maxDD) {
      a.maxDD = peak - a.net
      a.ddPeak = peak
    }
    const day = dayOf(t.close, tzMin)
    if (day !== lastDay) {
      a.days++
      lastDay = day
    }
  }
  return a
}

// ---------- метрики ----------

export type Unit = 'usd' | 'pct' | 'num' | 'ratio' | 'time'

export interface Ctx {
  /** средства на начало периода — для показателей «в процентах от депозита»; 0 — неизвестны */
  balance: number
}

export interface MetricDef {
  id: string
  unit: Unit
  /** что считается хорошим: рост, снижение или ни то ни другое */
  better: 'up' | 'down' | 'none'
  /** значение по объединению групп равно сумме значений групп — можно копить нарастающим итогом */
  additive: boolean
  /** окрашивать ли значение по знаку */
  signed: boolean
  calc(a: Agg, ctx: Ctx): number
}

const div = (x: number, y: number) => (y ? x / y : NaN)
const m = (id: string, unit: Unit, better: MetricDef['better'], additive: boolean, signed: boolean, calc: MetricDef['calc']): MetricDef => ({ id, unit, better, additive, signed, calc })

export const METRICS: MetricDef[] = [
  m('net', 'usd', 'up', true, true, (a) => a.net),
  m('gross', 'usd', 'up', true, true, (a) => a.gross),
  m('profit', 'usd', 'up', true, false, (a) => a.profit),
  m('loss', 'usd', 'down', true, false, (a) => a.loss),
  m('fees', 'usd', 'down', true, false, (a) => a.fees),
  m('funding', 'usd', 'up', true, true, (a) => a.funding),
  m('count', 'num', 'none', true, false, (a) => a.n),
  m('winRate', 'pct', 'up', false, false, (a) => div(a.wins, a.wins + a.losses) * 100),
  m('lossRate', 'pct', 'down', false, false, (a) => div(a.losses, a.wins + a.losses) * 100),
  m('profitFactor', 'ratio', 'up', false, false, (a) => (a.loss ? a.profit / a.loss : a.profit ? Infinity : NaN)),
  m('expectancy', 'usd', 'up', false, true, (a) => div(a.net, a.n)),
  m('avgWin', 'usd', 'up', false, false, (a) => div(a.profit, a.wins)),
  m('avgLoss', 'usd', 'down', false, false, (a) => div(a.loss, a.losses)),
  m('payoff', 'ratio', 'up', false, false, (a) => div(div(a.profit, a.wins), div(a.loss, a.losses))),
  m('avgPct', 'pct', 'up', false, true, (a) => div(a.sumPct, a.n)),
  m('sumPct', 'pct', 'up', true, true, (a) => a.sumPct),
  m('avgWinPct', 'pct', 'up', false, false, (a) => div(a.sumWinPct, a.wins)),
  m('avgLossPct', 'pct', 'down', false, false, (a) => div(-a.sumLossPct, a.losses)),
  m('best', 'usd', 'up', false, true, (a) => (a.n ? a.best : NaN)),
  m('worst', 'usd', 'up', false, true, (a) => (a.n ? a.worst : NaN)),
  m('bestPct', 'pct', 'up', false, true, (a) => (a.n ? a.bestPct : NaN)),
  m('worstPct', 'pct', 'up', false, true, (a) => (a.n ? a.worstPct : NaN)),
  m('avgHold', 'time', 'none', false, false, (a) => div(a.hold, a.n)),
  m('maxHold', 'time', 'none', false, false, (a) => (a.n ? a.maxHold : NaN)),
  m('minHold', 'time', 'none', false, false, (a) => (a.n ? a.minHold : NaN)),
  m('volume', 'usd', 'none', true, false, (a) => a.volume),
  m('avgVolume', 'usd', 'none', false, false, (a) => div(a.volume, a.n)),
  m('size', 'usd', 'none', true, false, (a) => a.size),
  m('avgSize', 'usd', 'none', false, false, (a) => div(a.size, a.n)),
  m('maxDD', 'usd', 'down', false, false, (a) => a.maxDD),
  // просадка в процентах: от средств на её вершине (начальные средства плюс заработанное к тому моменту)
  m('maxDDPct', 'pct', 'down', false, false, (a, c) => (c.balance > 0 ? div(a.maxDD, c.balance + a.ddPeak) * 100 : NaN)),
  m('recovery', 'ratio', 'up', false, false, (a) => (a.maxDD ? a.net / a.maxDD : a.net > 0 ? Infinity : NaN)),
  m('growthPct', 'pct', 'up', true, true, (a, c) => (c.balance > 0 ? (a.net / c.balance) * 100 : NaN)),
  m('avgDay', 'usd', 'up', false, true, (a) => div(a.net, a.days)),
  m('lossDev', 'usd', 'down', false, false, (a) => {
    if (a.losses < 2) return NaN
    const mean = a.loss / a.losses
    return Math.sqrt(Math.max(0, a.lossSq / a.losses - mean * mean))
  }),
  m('longShare', 'pct', 'none', false, false, (a) => div(a.longs, a.n) * 100),
  m('winStreak', 'num', 'up', false, false, (a) => a.winStreak),
  m('lossStreak', 'num', 'down', false, false, (a) => a.lossStreak),
  // сколько от заработанного «по ценам» ушло на комиссии
  m('feeShare', 'pct', 'down', false, false, (a) => (a.profit + a.fees > 0 ? (a.fees / (a.profit + a.fees)) * 100 : NaN)),
  m('tradesPerDay', 'num', 'none', false, false, (a) => div(a.n, a.days)),
]

export type MetricId = string
const BY_ID = new Map(METRICS.map((x) => [x.id, x]))
export const metricOf = (id: MetricId): MetricDef => BY_ID.get(id) ?? METRICS[0]

// ---------- разрезы ----------

export type DimId = 'time' | 'weekday' | 'hour' | 'session' | 'symbol' | 'side' | 'account' | 'tag' | 'exit' | 'category' | 'combo' | 'hold' | 'size' | 'result'

export type Bucket = 'auto' | 'hour' | 'day' | 'week' | 'month'

/** Разрезы с естественным порядком (время, шкалы) показываются по порядку, остальные — по убыванию значения */
export const ORDERED: DimId[] = ['time', 'weekday', 'hour', 'session', 'hold', 'size', 'result']
export const isOrdered = (d: DimId) => ORDERED.includes(d)

/** Границы длительности удержания, сек */
export const HOLD_EDGES = [300, 900, 3600, 14_400, 86_400, Infinity]
/** Границы стоимости позиции, доллары */
export const SIZE_EDGES = [100, 500, 1000, 5000, 10_000, 50_000, Infinity]
/** Границы итога сделки, доллары: убытки и прибыли разного размера */
export const RESULT_EDGES = [-500, -100, -50, -10, 0, 10, 50, 100, 500, Infinity]
/** Торговые сессии по времени UTC: Азия 00–08, Европа 08–14, США 14–22, вечер после США */
export const SESSIONS = [8, 14, 22, 24]

export interface DimOpts {
  tzMin: number
  /** 0 — неделя с понедельника, 6 — с воскресенья */
  weekStart: number
  marks: Marks
  bucket: Bucket
  /** границы отбора — чтобы на оси времени были и пустые отрезки */
  from?: number
  to?: number
}

const HOUR = 3_600_000
const DAY = 86_400_000

/** Каким шагом резать время, если шаг не задан: чтобы столбиков было не слишком много и не слишком мало */
export function autoBucket(spanMs: number): Exclude<Bucket, 'auto'> {
  if (spanMs <= 2 * DAY) return 'hour'
  if (spanMs <= 100 * DAY) return 'day'
  if (spanMs <= 2 * 366 * DAY) return 'week'
  return 'month'
}

/** Номер отрезка времени и его начало */
function timeKey(ms: number, bucket: Exclude<Bucket, 'auto'>, o: DimOpts): number {
  const local = ms + o.tzMin * 60_000
  if (bucket === 'hour') return Math.floor(local / HOUR)
  const day = Math.floor(local / DAY)
  if (bucket === 'day') return day
  if (bucket === 'week') return Math.floor((day + 3 - o.weekStart) / 7)
  const d = new Date(day * DAY)
  return d.getUTCFullYear() * 12 + d.getUTCMonth()
}

/** Начало отрезка времени, мс */
export function timeStart(key: number, bucket: Exclude<Bucket, 'auto'>, o: Pick<DimOpts, 'tzMin' | 'weekStart'>): number {
  const off = o.tzMin * 60_000
  if (bucket === 'hour') return key * HOUR - off
  if (bucket === 'day') return key * DAY - off
  if (bucket === 'week') return (key * 7 - 3 + o.weekStart) * DAY - off
  return Date.UTC(Math.floor(key / 12), key % 12, 1) - off
}

const edgeIndex = (edges: number[], v: number) => edges.findIndex((lim) => v < lim)

/** Ключ (или ключи) сделки в разрезе; null — сделка в разрез не попадает */
function keysOf(t: Trade, dim: DimId, o: DimOpts, bucket: Exclude<Bucket, 'auto'>): string | string[] | null {
  switch (dim) {
    case 'time':
      return String(timeKey(t.close, bucket, o))
    case 'weekday':
      return String((weekdayOf(t.close, o.tzMin) - o.weekStart + 7) % 7)
    case 'hour':
      return String(hourOf(t.open, o.tzMin))
    case 'session':
      return String(SESSIONS.findIndex((end) => new Date(t.open).getUTCHours() < end))
    case 'symbol':
      return t.sym
    case 'side':
      return t.side > 0 ? 'long' : 'short'
    case 'account':
      return t.acct
    case 'tag':
      return o.marks.tags(t.id) ?? null
    case 'exit':
      return o.marks.exits(t.id) ?? null
    case 'category':
      return o.marks.cat(t.id) || null
    case 'combo': {
      const tags = o.marks.tags(t.id)
      return tags && tags.length > 1 ? tags.slice().sort().join(' + ') : null
    }
    case 'hold':
      return String(edgeIndex(HOLD_EDGES, holdOf(t)))
    case 'size':
      return String(edgeIndex(SIZE_EDGES, sizeOf(t)))
    case 'result':
      return String(edgeIndex(RESULT_EDGES, netOf(t)))
  }
}

export interface Row {
  key: string
  agg: Agg
  value: number
}

export interface Series {
  rows: Row[]
  /** шаг времени, если разрез — время */
  bucket?: Exclude<Bucket, 'auto'>
}

export interface SeriesOpts extends DimOpts {
  /** нарастающим итогом (для разрезов с порядком) */
  cumulative?: boolean
  /** сколько строк оставить (для разрезов без порядка); остальное отбрасывается */
  limit?: number
  /** показать и лучшие, и худшие: по половине limit с каждого края */
  bothEnds?: boolean
}

/** Значение метрики по всем сделкам набора */
export function scalar(trades: Trade[], metric: MetricId, ctx: Ctx, tzMin = 0): number {
  return metricOf(metric).calc(aggregate(trades, tzMin), ctx)
}

/** Метрика, разложенная по разрезу */
export function series(trades: Trade[], metric: MetricId, dim: DimId, ctx: Ctx, o: SeriesOpts): Series {
  const def = metricOf(metric)
  const list = trades.filter((t) => t.close > 0 && !t.partial)
  let bucket: Exclude<Bucket, 'auto'> = 'day'
  if (dim === 'time') {
    const first = o.from ?? list.reduce((v, t) => Math.min(v, t.close), Infinity)
    const last = o.to ?? list.reduce((v, t) => Math.max(v, t.close), 0)
    bucket = o.bucket === 'auto' ? autoBucket(Math.max(0, last - first)) : o.bucket
  }
  const groups = new Map<string, Trade[]>()
  for (const t of list) {
    const k = keysOf(t, dim, o, bucket)
    if (k == null) continue
    for (const key of Array.isArray(k) ? k : [k]) {
      const g = groups.get(key)
      if (g) g.push(t)
      else groups.set(key, [t])
    }
  }

  let keys: string[]
  if (dim === 'time') {
    // ось времени — без дыр: пустые отрезки тоже есть, от начала отбора (или первой сделки) до его конца
    const have = [...groups.keys()].map(Number)
    if (!have.length && o.from == null) return { rows: [], bucket }
    const lo = Math.min(...have, o.from != null ? timeKey(o.from, bucket, o) : Infinity)
    const hi = Math.max(...have, o.to != null ? timeKey(o.to, bucket, o) : -Infinity)
    keys = []
    for (let k = lo; k <= hi && keys.length < 2000; k++) keys.push(String(k))
  } else if (dim === 'weekday') keys = ['0', '1', '2', '3', '4', '5', '6']
  else if (dim === 'hour') keys = Array.from({ length: 24 }, (_, i) => String(i))
  else if (dim === 'session') keys = SESSIONS.map((_, i) => String(i))
  else if (dim === 'hold') keys = HOLD_EDGES.map((_, i) => String(i))
  else if (dim === 'size') keys = SIZE_EDGES.map((_, i) => String(i))
  else if (dim === 'result') keys = RESULT_EDGES.map((_, i) => String(i))
  else if (dim === 'side') keys = ['long', 'short']
  else keys = [...groups.keys()]

  let rows: Row[]
  if (o.cumulative && isOrdered(dim)) {
    // нарастающий итог: метрика по всем сделкам от начала до этого отрезка включительно
    const acc: Trade[] = []
    rows = keys.map((key) => {
      const g = groups.get(key)
      if (g) acc.push(...g)
      const agg = aggregate(acc, o.tzMin)
      return { key, agg, value: def.calc(agg, ctx) }
    })
  } else {
    rows = keys.map((key) => {
      const agg = aggregate(groups.get(key) ?? [], o.tzMin)
      return { key, agg, value: def.calc(agg, ctx) }
    })
  }

  if (!isOrdered(dim) && dim !== 'side') {
    const val = (r: Row) => (isFinite(r.value) ? r.value : r.value === Infinity ? Number.MAX_VALUE : -Number.MAX_VALUE)
    rows = rows.filter((r) => r.agg.n > 0).sort((a, b) => val(b) - val(a) || (a.key < b.key ? -1 : 1))
    const limit = o.limit ?? 0
    if (limit > 0 && rows.length > limit) {
      if (o.bothEnds) {
        const half = Math.floor(limit / 2)
        rows = [...rows.slice(0, limit - half), ...rows.slice(rows.length - half)]
      } else rows = rows.slice(0, limit)
    }
  }
  return dim === 'time' ? { rows, bucket } : { rows }
}

/** Сетка «день недели × час входа»: значение метрики в каждой клетке */
export function heatmap(trades: Trade[], metric: MetricId, ctx: Ctx, o: Pick<DimOpts, 'tzMin' | 'weekStart'>): { cells: (Row | null)[][]; max: number } {
  const def = metricOf(metric)
  const buckets: Trade[][][] = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => []))
  for (const t of trades) {
    if (!t.close || t.partial) continue
    buckets[(weekdayOf(t.open, o.tzMin) - o.weekStart + 7) % 7][hourOf(t.open, o.tzMin)].push(t)
  }
  let max = 0
  const cells = buckets.map((row, d) =>
    row.map((list, h) => {
      if (!list.length) return null
      const agg = aggregate(list, o.tzMin)
      const value = def.calc(agg, ctx)
      if (isFinite(value) && Math.abs(value) > max) max = Math.abs(value)
      return { key: `${d}:${h}`, agg, value }
    }),
  )
  return { cells, max }
}
