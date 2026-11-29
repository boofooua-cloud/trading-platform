import { dayOf } from './filters'
import { netOf, type Trade } from './types'

/**
 * Риск-менеджмент: личные лимиты, проверка истории на их нарушения и бэктест — каким был бы
 * результат, если бы лимиты соблюдались.
 *
 * Журнал ордеров не ставит и торговлю не останавливает: он показывает, где правила были нарушены
 * и во что это обошлось.
 */
export interface RiskRules {
  /** убыток за день, % от средств на начало дня: после него новые сделки в этот день — нарушение */
  dayLossPct?: number
  /** то же в долларах */
  dayLossUsd?: number
  /** убыток одной сделки, % от средств на начало дня */
  tradeLossPct?: number
  /** то же в долларах */
  tradeLossUsd?: number
  /** не больше стольких сделок в день */
  maxTrades?: number
  /** после стольких убыточных сделок подряд за день — остановиться */
  maxLossStreak?: number
}

export type RuleId = keyof RiskRules

export interface Violation {
  rule: RuleId
  trade: Trade
  /** номер дня (в поясе пользователя) */
  day: number
  /** чему равнялся показатель: убыток дня или сделки (в единицах правила), номер сделки, длина серии */
  value: number
  limit: number
}

export interface RiskOpts {
  tzMin: number
  /** средства на момент времени — для правил в процентах; 0 — неизвестны, такие правила пропускаются */
  balanceAt(ms: number): number
}

const closed = (list: Trade[]) => list.filter((t) => t.close > 0 && !t.partial)

/** Сделки по дням входа, внутри дня — по времени входа */
function byDay(list: Trade[], tzMin: number): Map<number, Trade[]> {
  const map = new Map<number, Trade[]>()
  for (const t of closed(list).sort((a, b) => a.open - b.open)) {
    const day = dayOf(t.open, tzMin)
    const g = map.get(day)
    if (g) g.push(t)
    else map.set(day, [t])
  }
  return map
}

interface DayState {
  /** итог дня по сделкам, закрытым к данному моменту */
  net: number
  count: number
  streak: number
}

/** Чем закончились сделки дня, закрытые до момента ms */
function stateAt(day: Trade[], ms: number): DayState {
  const done = day.filter((t) => t.close <= ms).sort((a, b) => a.close - b.close)
  let net = 0
  let streak = 0
  for (const t of done) {
    const v = netOf(t)
    net += v
    streak = v < 0 ? streak + 1 : v > 0 ? 0 : streak
  }
  return { net, count: day.filter((t) => t.open < ms).length, streak }
}

/**
 * Что нарушает сделка в момент входа (dayLoss*, maxTrades, maxLossStreak) и своим итогом
 * (tradeLoss*). balance — средства на начало дня.
 */
function check(t: Trade, day: Trade[], rules: RiskRules, balance: number): { rule: RuleId; value: number; limit: number }[] {
  const out: { rule: RuleId; value: number; limit: number }[] = []
  const st = stateAt(day, t.open)
  const lossPct = balance > 0 ? (-st.net / balance) * 100 : NaN
  if (rules.dayLossPct && lossPct >= rules.dayLossPct) out.push({ rule: 'dayLossPct', value: lossPct, limit: rules.dayLossPct })
  if (rules.dayLossUsd && -st.net >= rules.dayLossUsd) out.push({ rule: 'dayLossUsd', value: -st.net, limit: rules.dayLossUsd })
  if (rules.maxTrades && st.count >= rules.maxTrades) out.push({ rule: 'maxTrades', value: st.count + 1, limit: rules.maxTrades })
  if (rules.maxLossStreak && st.streak >= rules.maxLossStreak) out.push({ rule: 'maxLossStreak', value: st.streak, limit: rules.maxLossStreak })
  const net = netOf(t)
  const tradePct = balance > 0 ? (-net / balance) * 100 : NaN
  if (rules.tradeLossPct && tradePct > rules.tradeLossPct) out.push({ rule: 'tradeLossPct', value: tradePct, limit: rules.tradeLossPct })
  if (rules.tradeLossUsd && -net > rules.tradeLossUsd) out.push({ rule: 'tradeLossUsd', value: -net, limit: rules.tradeLossUsd })
  return out
}

/** Все нарушения правил в истории, от новых к старым */
export function violations(trades: Trade[], rules: RiskRules, o: RiskOpts): Violation[] {
  const out: Violation[] = []
  for (const [day, list] of byDay(trades, o.tzMin)) {
    const balance = o.balanceAt(list[0].open)
    for (const t of list) for (const v of check(t, list, rules, balance)) out.push({ ...v, trade: t, day })
  }
  return out.sort((a, b) => b.trade.open - a.trade.open)
}

/** Состояние лимитов на сегодня: сколько уже «израсходовано» */
export interface TodayStatus {
  net: number
  /** убыток дня в % от средств на начало дня; NaN — средства неизвестны */
  lossPct: number
  count: number
  streak: number
  /** правила, по которым торговать сегодня уже нельзя */
  hit: RuleId[]
}

export function todayStatus(trades: Trade[], rules: RiskRules, now: number, o: RiskOpts): TodayStatus {
  const today = dayOf(now, o.tzMin)
  const list = byDay(trades, o.tzMin).get(today) ?? []
  const st = stateAt(list, now)
  const balance = list.length ? o.balanceAt(list[0].open) : o.balanceAt(now)
  const lossPct = balance > 0 ? (-st.net / balance) * 100 : NaN
  const hit: RuleId[] = []
  if (rules.dayLossPct && lossPct >= rules.dayLossPct) hit.push('dayLossPct')
  if (rules.dayLossUsd && -st.net >= rules.dayLossUsd) hit.push('dayLossUsd')
  if (rules.maxTrades && st.count >= rules.maxTrades) hit.push('maxTrades')
  if (rules.maxLossStreak && st.streak >= rules.maxLossStreak) hit.push('maxLossStreak')
  return { net: st.net, lossPct, count: st.count, streak: st.streak, hit }
}

// ---------- бэктест ----------

export interface Backtest {
  /** как было на самом деле */
  actual: number
  /** как было бы при соблюдении правил */
  limited: number
  /** сделок, которых бы не было */
  skipped: number
  /** сделок, убыток которых был бы ограничен */
  capped: number
  /** дней, когда правила что-то изменили */
  days: number
  trades: number
}

/**
 * Проигрывает историю по правилам. Сделка, открытая после срабатывания дневного правила,
 * не совершается; убыток сделки сверх лимита на сделку обрезается до лимита (как если бы стоял стоп).
 * Пропуск сделки меняет дальнейший ход дня, поэтому состояние дня ведётся по уже «разрешённым» сделкам.
 */
export function backtest(trades: Trade[], rules: RiskRules, o: RiskOpts): Backtest {
  const res: Backtest = { actual: 0, limited: 0, skipped: 0, capped: 0, days: 0, trades: 0 }
  for (const list of byDay(trades, o.tzMin).values()) {
    const balance = o.balanceAt(list[0].open)
    const kept: Trade[] = []
    /** итог каждой оставленной сделки после ограничения убытка */
    const result = new Map<string, number>()
    let touched = false
    for (const t of list) {
      const net = netOf(t)
      res.actual += net
      res.trades++
      // состояние дня — только по сделкам, которые остались, и с их ограниченными итогами
      const done = kept.filter((k) => k.close <= t.open).sort((a, b) => a.close - b.close)
      let dayNet = 0
      let streak = 0
      for (const k of done) {
        const v = result.get(k.id)!
        dayNet += v
        streak = v < 0 ? streak + 1 : v > 0 ? 0 : streak
      }
      const lossPct = balance > 0 ? (-dayNet / balance) * 100 : NaN
      const stop =
        (rules.dayLossPct && lossPct >= rules.dayLossPct) ||
        (rules.dayLossUsd && -dayNet >= rules.dayLossUsd) ||
        (rules.maxTrades && kept.length >= rules.maxTrades) ||
        (rules.maxLossStreak && streak >= rules.maxLossStreak)
      if (stop) {
        res.skipped++
        touched = true
        continue
      }
      let allowed = net
      const caps = [rules.tradeLossUsd, rules.tradeLossPct && balance > 0 ? (rules.tradeLossPct / 100) * balance : undefined].filter((x): x is number => !!x && x > 0)
      if (caps.length && -net > Math.min(...caps)) {
        allowed = -Math.min(...caps)
        res.capped++
        touched = true
      }
      kept.push(t)
      result.set(t.id, allowed)
      res.limited += allowed
    }
    if (touched) res.days++
  }
  return res
}

/** Бэктест одного правила на ряде значений — чтобы подобрать лимит под свой стиль */
export function sweep(trades: Trade[], rule: RuleId, values: number[], o: RiskOpts, base: RiskRules = {}): { value: number; result: Backtest }[] {
  return values.map((value) => ({ value, result: backtest(trades, { ...base, [rule]: value }, o) }))
}

/** Значения для подбора каждого правила */
export const SWEEP: Record<RuleId, number[]> = {
  dayLossPct: [0.5, 1, 1.5, 2, 3, 4, 5],
  dayLossUsd: [25, 50, 100, 200, 300, 500],
  tradeLossPct: [0.25, 0.5, 0.75, 1, 1.5, 2],
  tradeLossUsd: [10, 25, 50, 100, 200],
  maxTrades: [2, 3, 5, 8, 10, 15],
  maxLossStreak: [1, 2, 3, 4, 5],
}

/**
 * Средства на момент времени, восстановленные от текущих: нынешние средства минус всё, что
 * заработано позже. Пополнения и выводы не учитываются — журнал о них не знает.
 */
export function balanceBack(trades: Trade[], equityNow: number): (ms: number) => number {
  if (!(equityNow > 0)) return () => 0
  const list = closed(trades).sort((a, b) => a.close - b.close)
  const times = list.map((t) => t.close)
  // suffix[i] — итог сделок, закрытых начиная с i-й
  const suffix = new Array<number>(list.length + 1).fill(0)
  for (let i = list.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + netOf(list[i])
  return (ms: number) => {
    let lo = 0
    let hi = times.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (times[mid] < ms) lo = mid + 1
      else hi = mid
    }
    return Math.max(0, equityNow - suffix[lo])
  }
}
