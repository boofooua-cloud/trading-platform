import type { Bar, ExchangeId, MarketId } from '../types'
import { parseLine, type Setup } from './setup'

/**
 * Журнал тестов: сделки «на бумаге». Запись — день, монета, сторона и уровень входа; стоп и цель
 * либо свои, либо по правилу журнала. Результат считается по свечам: вошла ли сделка, чем
 * закончилась и — главное — как далеко цена прошла в её сторону, пока не выбила стоп.
 * Здесь только расчёты, без хранилища и сети: модулем пользуются и терминал, и журнал сделок.
 */
export interface TestBook {
  id: string
  name: string
  color: string
  /** стоп записей без своего стопа, % от цены входа */
  stopPct: number
  /** цель записей без своей цели, в рисках */
  rr: number
  /** сколько долларов считать одним риском — так тесты попадают в общую статистику журнала */
  riskUsd: number
  /** сколько дней после входа следить за ценой (ход после тейка, сделка без исхода) */
  horizon: number
}

export interface TestEntry {
  id: string
  book: string
  ex: ExchangeId
  mk: MarketId
  sym: string
  side: 1 | -1
  /** день сетапа, «2026-11-29» — по нему запись показывается в списке дня */
  day: string
  /** с какого момента ждём входа, сек UTC: начало дня либо время входа позиции с графика */
  t: number
  /** до какого момента вход ещё возможен, сек UTC */
  until: number
  entry: number
  stop?: number
  target?: number
  note?: string
  /** «ситуация»: общий идентификатор у копий одной записи в разных журналах */
  sit?: string
  /** позиция на графике, с которой запись сделана: её правки переносятся в запись */
  dr?: string
  /** сохранённые графики («сцена», src/lib/scene.ts), с которых запись взята: она открывается как была сохранена */
  sc?: string
  /** создана, мс */
  at: number
  res?: TestResult
}

/**
 * pending — входа ещё не было; open — идёт; tp / sl — закрыта по цели или стопу;
 * closed — срок наблюдения вышел без цели и стопа; missed — цена не дошла до входа; nodata — нет свечей
 */
export type TestStatus = 'pending' | 'open' | 'tp' | 'sl' | 'closed' | 'missed' | 'nodata'

export interface TestResult {
  st: TestStatus
  /** итог в рисках; у открытой — по последней просмотренной свече */
  r: number
  /** время входа и выхода, сек */
  fill?: number
  exit?: number
  /** цена выхода */
  px?: number
  /** наибольший ход в сторону сделки до того, как цена выбила стоп, R — в том числе после тейка */
  peak: number
  peakAt?: number
  /** наибольший ход против сделки до выхода, R */
  dd: number
  /** чем кончилось наблюдение: −1 — стоп выбит, иначе R на момент конца срока; нет — ещё идёт */
  tail?: number
  /** наблюдение закончено: больше свечи не нужны */
  done: boolean
  /** до какого момента свечи уже просмотрены, сек */
  upto: number
  /** подпись условий записи: изменились — результат считается заново */
  k: string
  /** когда результат проверяли последний раз, мс */
  at: number
}

export interface Levels {
  entry: number
  stop: number
  target: number
  risk: number
  rr: number
}

export const DAY_SEC = 86_400
export const DEFAULT_BOOK = { stopPct: 1, rr: 3, riskUsd: 100, horizon: 30 }
export const BOOK_COLORS = ['#4c8dff', '#1fb28a', '#e8a838', '#a78bfa', '#f0566b', '#3fa7a3', '#d86bb0', '#7d8799']

export const uid = () => Math.random().toString(36).slice(2, 10)

const pad = (n: number) => String(n).padStart(2, '0')
export const dayKey = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`
export function parseDayKey(day: string): { y: number; m: number; d: number } {
  const [y, m, d] = day.split('-').map(Number)
  return { y, m, d }
}
/** Соседний день: step = ±1 */
export function shiftDay(day: string, step: number): string {
  const { y, m, d } = parseDayKey(day)
  const x = new Date(Date.UTC(y, m - 1, d + step))
  return dayKey(x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate())
}
/** День (по часам пояса со сдвигом offSec), в который попадает момент sec */
export function dayOfSec(sec: number, offSec: number): string {
  const x = new Date((sec + offSec) * 1000)
  return dayKey(x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate())
}

/** Цены записи: свои либо по правилу журнала (стоп — % от входа, цель — в рисках) */
export function levelsOf(e: Pick<TestEntry, 'side' | 'entry' | 'stop' | 'target'>, b: Pick<TestBook, 'stopPct' | 'rr'>): Levels {
  const entry = e.entry
  const own = e.stop !== undefined && e.stop > 0 && (e.side > 0 ? e.stop < entry : e.stop > entry)
  const stop = own ? e.stop! : entry * (1 - (e.side * Math.max(0.01, b.stopPct)) / 100)
  const risk = Math.abs(entry - stop)
  const ownT = e.target !== undefined && e.target > 0 && (e.side > 0 ? e.target > entry : e.target < entry)
  const target = ownT ? e.target! : entry + e.side * risk * Math.max(0.1, b.rr)
  return { entry, stop, target, risk, rr: risk ? Math.abs(target - entry) / risk : 0 }
}

const sigOf = (e: TestEntry, l: Levels, horizon: number) => [e.ex, e.mk, e.sym, e.side, e.t, e.until, l.entry, +l.stop.toPrecision(10), +l.target.toPrecision(10), horizon].join('|')

export function freshResult(e: TestEntry, b: TestBook): TestResult {
  return { st: 'pending', r: 0, peak: 0, dd: 0, done: false, upto: e.t, k: sigOf(e, levelsOf(e, b), b.horizon), at: 0 }
}

/** Результат записи посчитан для её нынешних условий */
export const resultValid = (e: TestEntry, b: TestBook) => !!e.res && e.res.k === sigOf(e, levelsOf(e, b), b.horizon)

/**
 * Проводит сделку по очередной порции свечей (по возрастанию времени, только закрытые свечи).
 * Свечи можно подавать частями и разных интервалов: уже просмотренное время пропускается.
 * Внутри свечи порядок цен неизвестен, поэтому оценка осторожная, как у позиции на графике:
 * задетый стоп важнее цели, а на свече входа цель и ход в плюс засчитываются, только если
 * свеча открылась со стороны стопа.
 */
export function walk(prev: TestResult, bars: Bar[], e: Pick<TestEntry, 'side' | 't' | 'until'>, l: Levels, tfSec: number, horizonDays: number): TestResult {
  const res = { ...prev }
  const { entry, stop, target, risk } = l
  const sign = e.side
  if (!(risk > 0)) return { ...res, st: 'nodata', done: true }
  const rOf = (price: number) => (sign * (price - entry)) / risk
  for (const b of bars) {
    if (res.done) break
    if (b.time < res.upto || b.time + tfSec <= e.t) continue
    let fillBar = false
    if (res.fill === undefined) {
      if (b.time >= e.until) {
        res.st = 'missed'
        res.done = true
        break
      }
      res.upto = b.time + tfSec
      if (b.low > entry || b.high < entry) continue
      res.fill = b.time
      res.st = 'open'
      fillBar = true
    }
    const hitStop = sign > 0 ? b.low <= stop : b.high >= stop
    const fromStopSide = sign > 0 ? b.open <= entry : b.open >= entry
    const clean = !fillBar || fromStopSide
    // срок наблюдения вышел: открытая сделка закрывается по цене этой свечи
    if (b.time >= res.fill + horizonDays * DAY_SEC) {
      if (res.st === 'open') {
        res.st = 'closed'
        res.r = rOf(b.open)
        res.exit = b.time
        res.px = b.open
      }
      res.tail = res.st === 'closed' ? res.r : rOf(b.open)
      res.done = true
      break
    }
    res.upto = b.time + tfSec
    if (hitStop) {
      if (res.st === 'open') {
        res.st = 'sl'
        res.r = -1
        res.exit = b.time
        res.px = stop
        res.dd = 1
      }
      res.tail = -1
      res.done = true
      break
    }
    const fav = clean ? rOf(sign > 0 ? b.high : b.low) : Math.max(0, rOf(b.close))
    if (fav > res.peak) {
      res.peak = fav
      res.peakAt = b.time
    }
    if (res.st === 'open') {
      const adv = Math.min(1, Math.max(0, -rOf(sign > 0 ? b.low : b.high)))
      if (!(fillBar && fromStopSide) && adv > res.dd) res.dd = adv
      const hitTarget = clean && (sign > 0 ? b.high >= target : b.low <= target)
      if (hitTarget) {
        res.st = 'tp'
        res.r = l.rr
        res.exit = b.time
        res.px = target
      } else res.r = rOf(b.close)
    }
  }
  return res
}

/** Сделка вошла (в отличие от ждущих, пропущенных и без данных) */
export const isFilled = (r?: TestResult): r is TestResult => !!r && r.fill !== undefined

export interface TestStats {
  n: number
  filled: number
  wins: number
  losses: number
  open: number
  missed: number
  sumR: number
  avgR: number
  /** доля прибыльных среди закрытых, 0..1; NaN — закрытых нет */
  winRate: number
  /** средний и медианный наибольший ход, R */
  avgPeak: number
  medPeak: number
}

export function statsOf(entries: TestEntry[]): TestStats {
  const s: TestStats = { n: entries.length, filled: 0, wins: 0, losses: 0, open: 0, missed: 0, sumR: 0, avgR: 0, winRate: NaN, avgPeak: 0, medPeak: 0 }
  const peaks: number[] = []
  for (const e of entries) {
    const r = e.res
    if (r?.st === 'missed') s.missed++
    if (!isFilled(r)) continue
    s.filled++
    peaks.push(r.peak)
    if (r.st === 'open') {
      s.open++
      continue
    }
    s.sumR += r.r
    if (r.r > 0) s.wins++
    else if (r.r < 0) s.losses++
  }
  const closed = s.filled - s.open
  s.avgR = closed ? s.sumR / closed : 0
  s.winRate = s.wins + s.losses ? s.wins / (s.wins + s.losses) : NaN
  if (peaks.length) {
    peaks.sort((a, b) => a - b)
    s.avgPeak = peaks.reduce((a, b) => a + b, 0) / peaks.length
    const m = peaks.length >> 1
    s.medPeak = peaks.length % 2 ? peaks[m] : (peaks[m - 1] + peaks[m]) / 2
  }
  return s
}

export interface WhatIfRow {
  /** цель в рисках */
  k: number
  wins: number
  losses: number
  /** сделки, вышедшие по сроку: ни цели, ни стопа */
  timed: number
  /** сделки, по которым ещё неясно: цель не достигнута, стоп не выбит, срок не вышел */
  undecided: number
  winRate: number
  sumR: number
  /** средний итог на сделку, R */
  exp: number
}

export const WHAT_IF_TARGETS = [1, 1.5, 2, 3, 4, 5, 7, 10]

/**
 * «Что, если бы цель была k рисков»: сделка в плюс, если её наибольший ход до стопа не меньше k;
 * в минус — если стоп выбит раньше. Показывает, какой тейк дал бы больше всего на тех же входах и стопах.
 */
export function whatIf(entries: TestEntry[], targets = WHAT_IF_TARGETS): WhatIfRow[] {
  const filled = entries.map((e) => e.res).filter(isFilled)
  return targets.map((k) => {
    const row: WhatIfRow = { k, wins: 0, losses: 0, timed: 0, undecided: 0, winRate: NaN, sumR: 0, exp: 0 }
    for (const r of filled) {
      if (r.peak >= k) {
        row.wins++
        row.sumR += k
      } else if (r.tail === undefined) row.undecided++
      else if (r.tail <= -1) {
        row.losses++
        row.sumR -= 1
      } else {
        row.timed++
        row.sumR += r.tail
      }
    }
    const decided = row.wins + row.losses + row.timed
    row.winRate = row.wins + row.losses ? row.wins / (row.wins + row.losses) : NaN
    row.exp = decided ? row.sumR / decided : 0
    return row
  })
}

/** Цель с наибольшим суммарным итогом; null — считать не по чему */
export function bestTarget(rows: WhatIfRow[]): WhatIfRow | null {
  let best: WhatIfRow | null = null
  for (const r of rows) if (r.wins + r.losses + r.timed > 0 && (!best || r.sumR > best.sumR)) best = r
  return best
}

// ---------- записи из текста ----------

export interface FromSetups {
  entries: TestEntry[]
  /** строки, которым не хватило данных: нет монеты, стороны или уровня */
  skipped: Setup[]
  /** сколько строк совпало с уже имеющимися записями журнала или друг с другом */
  dups: number
}

export const entryKey = (e: Pick<TestEntry, 'day' | 'sym' | 'side' | 'entry'>) => `${e.day}|${e.sym}|${e.side}|${e.entry}`

/**
 * Записи журнала из разобранных строк «29.11.2026 #SSVUSDT Short 2,493». Строка без даты относится
 * к today. dayStart — начало дня (сек UTC) в поясе пользователя. Повторы (тот же день, монета,
 * сторона и уровень) пропускаются.
 */
export function entriesFromSetups(
  list: Setup[],
  o: { book: string; exchange: ExchangeId; market: MarketId; today: string; dayStart: (day: string) => number; existing?: TestEntry[]; now?: number },
): FromSetups {
  const seen = new Set((o.existing ?? []).filter((e) => e.book === o.book).map(entryKey))
  const out: FromSetups = { entries: [], skipped: [], dups: 0 }
  const now = o.now ?? Date.now()
  for (const s of list) {
    if (!s.symbol || !s.side || !(s.level !== undefined && s.level > 0)) {
      out.skipped.push(s)
      continue
    }
    const day = s.date ? dayKey(s.date.y, s.date.m, s.date.d) : o.today
    const t = o.dayStart(day)
    const e: TestEntry = { id: uid(), book: o.book, ex: s.exchange ?? o.exchange, mk: s.market ?? o.market, sym: s.symbol, side: s.side === 'long' ? 1 : -1, day, t, until: t + DAY_SEC, entry: s.level, at: now }
    const key = entryKey(e)
    if (seen.has(key)) {
      out.dups++
      continue
    }
    seen.add(key)
    out.entries.push(e)
  }
  return out
}

/** Строки текста по одной: что удалось разобрать как сетап и что нет */
export function parseTestText(text: string): { list: Setup[]; lines: string[] } {
  const list: Setup[] = []
  const lines: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const s = parseLine(line)?.setup
    if (s?.symbol && s.side && s.level !== undefined && s.level > 0) list.push(s)
    else lines.push(line)
  }
  return { list, lines }
}

/** «+1.2R», «−1R», «0R» */
export function fmtR(r: number, digits = 1): string {
  if (!isFinite(r)) return '—'
  const v = +r.toFixed(Math.abs(r) >= 10 ? 0 : digits)
  return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v) + 'R'
}
