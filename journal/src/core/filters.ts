import { netOf, type Trade } from './types'

/**
 * Отбор сделок — общий для досок, отдельных виджетов, списка сделок и риск-менеджмента.
 * Все условия необязательны; заданные объединяются по «и».
 */
export interface TradeFilter {
  /** пусто — все счета */
  accounts?: string[]
  /** мс, включительно; по времени закрытия сделки (у открытой — по времени входа) */
  from?: number
  to?: number
  syms?: string[]
  side?: 1 | -1
  /** сделка подходит, если у неё есть хотя бы одна из меток */
  tags?: string[]
  exits?: string[]
  cats?: string[]
  /** итог сделки */
  result?: 'win' | 'loss'
  /** итог в долларах, от и до */
  pnlMin?: number
  pnlMax?: number
  /** время в сделке, секунды */
  holdMin?: number
  holdMax?: number
  /** дни недели входа: 0 — понедельник … 6 — воскресенье */
  weekdays?: number[]
  /** час входа, от и до включительно (в поясе пользователя); диапазон может идти через полночь */
  hourFrom?: number
  hourTo?: number
  /** стоимость позиции на входе, доллары */
  sizeMin?: number
  sizeMax?: number
}

/** Пометки сделок, по которым идёт отбор */
export interface Marks {
  tags(id: string): string[] | undefined
  exits(id: string): string[] | undefined
  cat(id: string): string | undefined
}

export const NO_MARKS: Marks = { tags: () => undefined, exits: () => undefined, cat: () => undefined }

const DAY = 86_400_000
export const dayOf = (ms: number, tzMin: number) => Math.floor((ms + tzMin * 60_000) / DAY)
export const dayStartMs = (day: number, tzMin: number) => day * DAY - tzMin * 60_000
/** День недели: 0 — понедельник … 6 — воскресенье (1 января 1970 — четверг) */
export const weekdayOf = (ms: number, tzMin: number) => (((dayOf(ms, tzMin) + 3) % 7) + 7) % 7
export const hourOf = (ms: number, tzMin: number) => Math.floor(((((ms + tzMin * 60_000) % DAY) + DAY) % DAY) / 3_600_000)
/** Стоимость позиции на входе */
export const sizeOf = (t: Trade) => t.entry * t.qty
/** Итог сделки в процентах от стоимости позиции */
export const pctOf = (t: Trade) => (t.entry > 0 && t.qty > 0 ? (netOf(t) / sizeOf(t)) * 100 : 0)
export const holdOf = (t: Trade) => (t.close ? (t.close - t.open) / 1000 : 0)

const any = (have: string[] | undefined, want: string[]) => !!have && want.some((x) => have.includes(x))

export function matchTrade(t: Trade, f: TradeFilter, marks: Marks, tzMin: number): boolean {
  if (f.accounts?.length && !f.accounts.includes(t.acct)) return false
  const at = t.close || t.open
  if (f.from != null && at < f.from) return false
  if (f.to != null && at > f.to) return false
  if (f.syms?.length && !f.syms.includes(t.sym)) return false
  if (f.side && t.side !== f.side) return false
  if (f.tags?.length && !any(marks.tags(t.id), f.tags)) return false
  if (f.exits?.length && !any(marks.exits(t.id), f.exits)) return false
  if (f.cats?.length && !f.cats.includes(marks.cat(t.id) ?? '')) return false
  if (f.result || f.pnlMin != null || f.pnlMax != null) {
    const net = netOf(t)
    if (f.result === 'win' && !(net > 0)) return false
    if (f.result === 'loss' && !(net < 0)) return false
    if (f.pnlMin != null && net < f.pnlMin) return false
    if (f.pnlMax != null && net > f.pnlMax) return false
  }
  if (f.holdMin != null || f.holdMax != null) {
    const hold = holdOf(t)
    if (f.holdMin != null && hold < f.holdMin) return false
    if (f.holdMax != null && hold > f.holdMax) return false
  }
  if (f.weekdays?.length && !f.weekdays.includes(weekdayOf(t.open, tzMin))) return false
  if (f.hourFrom != null || f.hourTo != null) {
    const h = hourOf(t.open, tzMin)
    const a = f.hourFrom ?? 0
    const b = f.hourTo ?? 23
    if (a <= b ? h < a || h > b : h < a && h > b) return false
  }
  if (f.sizeMin != null && sizeOf(t) < f.sizeMin) return false
  if (f.sizeMax != null && sizeOf(t) > f.sizeMax) return false
  return true
}

export const matchTrades = (trades: Trade[], f: TradeFilter, marks: Marks = NO_MARKS, tzMin = 0) => trades.filter((t) => matchTrade(t, f, marks, tzMin))

/** Сколько условий задано — для подписи «фильтры: 3» */
export function filterCount(f: TradeFilter, skip: (keyof TradeFilter)[] = ['from', 'to', 'accounts']): number {
  let n = 0
  for (const [k, v] of Object.entries(f)) {
    if (skip.includes(k as keyof TradeFilter) || v == null) continue
    if (Array.isArray(v) ? v.length : true) n++
  }
  // «от» и «до» одного условия считаем один раз
  for (const [a, b] of [['pnlMin', 'pnlMax'], ['holdMin', 'holdMax'], ['hourFrom', 'hourTo'], ['sizeMin', 'sizeMax']] as const) if (f[a] != null && f[b] != null) n--
  return n
}

/** Убирает пустые условия, чтобы отбор сравнивался и хранился в одном виде */
export function cleanFilter(f: TradeFilter): TradeFilter {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(f)) {
    if (v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'number' && !isFinite(v))) continue
    out[k] = v
  }
  return out as TradeFilter
}

// ---------- периоды ----------

export type PeriodId = 'today' | 'yesterday' | 'week' | '7d' | 'month' | '30d' | '90d' | 'ytd' | '365d' | 'all' | 'custom'

export interface Period {
  id: PeriodId
  /** для custom: границы, мс */
  from?: number
  to?: number
}

export interface Range {
  from?: number
  to?: number
}

/**
 * Границы периода, мс. Дни — календарные, в поясе пользователя; weekStart — с какого дня
 * начинается неделя (0 — понедельник, 6 — воскресенье).
 */
export function periodRange(p: Period, now: number, tzMin: number, weekStart = 0): Range {
  const today = dayOf(now, tzMin)
  const start = (day: number) => dayStartMs(day, tzMin)
  switch (p.id) {
    case 'today':
      return { from: start(today) }
    case 'yesterday':
      return { from: start(today - 1), to: start(today) - 1 }
    case 'week':
      return { from: start(today - ((weekdayOf(now, tzMin) - weekStart + 7) % 7)) }
    case '7d':
      return { from: start(today - 6) }
    case 'month': {
      const d = new Date(today * DAY)
      return { from: start(Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / DAY)) }
    }
    case '30d':
      return { from: start(today - 29) }
    case '90d':
      return { from: start(today - 89) }
    case 'ytd':
      return { from: start(Math.floor(Date.UTC(new Date(today * DAY).getUTCFullYear(), 0, 1) / DAY)) }
    case '365d':
      return { from: start(today - 364) }
    case 'custom': {
      const r: Range = {}
      if (p.from != null) r.from = p.from
      if (p.to != null) r.to = p.to
      return r
    }
    default:
      return {}
  }
}

/** Такой же по длине отрезок прямо перед данным — для сравнения «было / стало». Без начала — не с чем сравнивать */
export function previousRange(r: Range, now: number): Range | null {
  if (r.from == null) return null
  const to = r.to ?? now
  const len = to - r.from
  if (!(len > 0)) return null
  return { from: r.from - len - 1, to: r.from - 1 }
}
