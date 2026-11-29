import { describe, expect, it } from 'vitest'
import { cleanFilter, filterCount, matchTrades, periodRange, previousRange, type Marks } from '../journal/src/core/filters'
import { aggregate, autoBucket, heatmap, metricOf, METRICS, scalar, series, timeStart, type SeriesOpts } from '../journal/src/core/metrics'
import { backtest, balanceBack, sweep, todayStatus, violations } from '../journal/src/core/risk'
import { netOf, type Trade } from '../journal/src/core/types'

const DAY = 86_400_000
const HOUR = 3_600_000
let n = 0
/** Сделка, закрытая в момент close, с итогом net; вход на 10 минут раньше, позиция 1000 $ */
const tr = (close: number, net: number, x: Partial<Trade> = {}): Trade => ({
  id: 'a:BTCUSDT:L:' + ++n,
  acct: 'a',
  sym: 'BTCUSDT',
  side: 1,
  open: close - 600_000,
  close,
  entry: 100,
  exit: 101,
  qty: 10,
  vol: 2000,
  gross: net,
  fee: 0,
  funding: 0,
  fills: 2,
  ...x,
})
const marksOf = (tags: Record<string, string[]>, exits: Record<string, string[]> = {}, cats: Record<string, string> = {}): Marks => ({ tags: (id) => tags[id], exits: (id) => exits[id], cat: (id) => cats[id] })
const opts = (x: Partial<SeriesOpts> = {}): SeriesOpts => ({ tzMin: 0, weekStart: 0, bucket: 'auto', marks: marksOf({}), ...x })
const ctx = { balance: 1000 }

describe('отбор сделок', () => {
  // 5 января 1970 — понедельник
  const mon = tr(4 * DAY + 10 * HOUR, 50)
  const tue = tr(5 * DAY + 23 * HOUR, -20, { sym: 'ETHUSDT', side: -1, acct: 'b', entry: 10, qty: 10 })
  const open = tr(0, 0, { open: 6 * DAY, close: 0 })
  const list = [mon, tue, open]
  const marks = marksOf({ [mon.id]: ['пробой', 'тренд'] }, { [tue.id]: ['стоп'] }, { [mon.id]: 'А+' })

  it('каждое условие работает само и вместе с другими', () => {
    const pick = (f: Parameters<typeof matchTrades>[1]) => matchTrades(list, f, marks, 0)
    expect(pick({})).toHaveLength(3)
    expect(pick({ accounts: ['b'] })).toEqual([tue])
    expect(pick({ from: 5 * DAY, to: 6 * DAY - 1 })).toEqual([tue])
    expect(pick({ from: 6 * DAY })).toEqual([open]) // открытая сделка — по времени входа
    expect(pick({ syms: ['ETHUSDT', 'SOLUSDT'] })).toEqual([tue])
    expect(pick({ side: 1 })).toEqual([mon, open])
    expect(pick({ tags: ['тренд', 'нет такой'] })).toEqual([mon])
    expect(pick({ exits: ['стоп'] })).toEqual([tue])
    expect(pick({ cats: ['А+'] })).toEqual([mon])
    expect(pick({ result: 'win' })).toEqual([mon])
    expect(pick({ result: 'loss' })).toEqual([tue])
    expect(pick({ pnlMin: -30, pnlMax: -10 })).toEqual([tue])
    expect(pick({ weekdays: [0] })).toEqual([mon])
    expect(pick({ hourFrom: 22, hourTo: 2 })).toEqual([tue, open]) // диапазон через полночь
    expect(pick({ hourFrom: 9, hourTo: 10 })).toEqual([mon])
    expect(pick({ sizeMin: 500 })).toEqual([mon, open])
    expect(pick({ holdMin: 60, holdMax: 600 })).toEqual([mon, tue])
    expect(pick({ side: 1, result: 'win', tags: ['пробой'] })).toEqual([mon])
  })

  it('часовой пояс сдвигает день недели и час входа', () => {
    // вход tue в 22:50 UTC вторника — в поясе +3 это уже среда, 01:50
    expect(matchTrades([tue], { weekdays: [2], hourFrom: 1, hourTo: 1 }, marks, 180)).toEqual([tue])
  })

  it('счётчик условий и приведение к одному виду', () => {
    expect(filterCount({ from: 1, accounts: ['a'], side: 1, tags: ['x'], pnlMin: 1, pnlMax: 2, syms: [] })).toBe(3)
    expect(cleanFilter({ syms: [], side: undefined, tags: ['x'], pnlMin: NaN })).toEqual({ tags: ['x'] })
  })

  it('периоды считаются по календарным дням пользователя', () => {
    const now = 10 * DAY + 5 * HOUR // воскресенье 11 января 1970
    expect(periodRange({ id: 'today' }, now, 0)).toEqual({ from: 10 * DAY })
    expect(periodRange({ id: 'yesterday' }, now, 0)).toEqual({ from: 9 * DAY, to: 10 * DAY - 1 })
    expect(periodRange({ id: '7d' }, now, 0)).toEqual({ from: 4 * DAY })
    expect(periodRange({ id: 'week' }, now, 0)).toEqual({ from: 4 * DAY }) // неделя с понедельника
    expect(periodRange({ id: 'week' }, now, 0, 6)).toEqual({ from: 10 * DAY }) // неделя с воскресенья
    expect(periodRange({ id: 'month' }, now, 0)).toEqual({ from: 0 })
    expect(periodRange({ id: 'today' }, now, 180)).toEqual({ from: 10 * DAY - 3 * HOUR })
    expect(periodRange({ id: 'all' }, now, 0)).toEqual({})
    expect(periodRange({ id: 'custom', from: 5, to: 9 }, now, 0)).toEqual({ from: 5, to: 9 })
    expect(previousRange({ from: 4 * DAY }, now)).toEqual({ from: 4 * DAY - (6 * DAY + 5 * HOUR) - 1, to: 4 * DAY - 1 })
    expect(previousRange({}, now)).toBeNull()
  })
})

describe('метрики', () => {
  const list = [tr(1 * DAY, 100), tr(2 * DAY, -50), tr(3 * DAY, -30, { side: -1 }), tr(4 * DAY, 60), tr(5 * DAY, 20), tr(6 * DAY, 0)]
  const val = (id: string, c = ctx) => scalar(list, id, c)

  it('считаются по закрытым сделкам с известным входом', () => {
    const more = [...list, tr(0, 999, { close: 0 }), tr(7 * DAY, 999, { partial: true })]
    expect(scalar(more, 'net', ctx)).toBe(100)
    expect(scalar(more, 'count', ctx)).toBe(6)
  })

  it('итоги, доли и отношения', () => {
    expect(val('net')).toBe(100)
    expect(val('profit')).toBe(180)
    expect(val('loss')).toBe(80)
    expect(val('winRate')).toBeCloseTo(60)
    expect(val('lossRate')).toBeCloseTo(40)
    expect(val('profitFactor')).toBeCloseTo(2.25)
    expect(val('expectancy')).toBeCloseTo(100 / 6)
    expect(val('avgWin')).toBeCloseTo(60)
    expect(val('avgLoss')).toBeCloseTo(40)
    expect(val('payoff')).toBeCloseTo(1.5)
    expect(val('best')).toBe(100)
    expect(val('worst')).toBe(-50)
    expect(val('longShare')).toBeCloseTo((5 / 6) * 100)
    expect(val('winStreak')).toBe(2)
    expect(val('lossStreak')).toBe(2)
    expect(val('avgHold')).toBe(600)
    expect(val('avgDay')).toBeCloseTo(100 / 6)
    expect(val('tradesPerDay')).toBe(1)
  })

  it('проценты — от стоимости позиции и от депозита', () => {
    // позиция 1000 $: +100 $ — это +10%
    expect(val('bestPct')).toBeCloseTo(10)
    expect(val('worstPct')).toBeCloseTo(-5)
    expect(val('sumPct')).toBeCloseTo(10)
    expect(val('avgWinPct')).toBeCloseTo(6)
    expect(val('avgLossPct')).toBeCloseTo(4)
    expect(val('growthPct')).toBeCloseTo(10) // +100 $ к 1000 $
    expect(val('growthPct', { balance: 0 })).toBeNaN()
  })

  it('просадка, восстановление и разброс убытков', () => {
    expect(val('maxDD')).toBe(80) // 100 → 20
    expect(val('maxDDPct')).toBeCloseTo((80 / 1100) * 100) // от средств на вершине: 1000 + 100
    expect(val('recovery')).toBeCloseTo(100 / 80)
    expect(val('lossDev')).toBeCloseTo(10) // убытки 50 и 30
    expect(scalar([tr(DAY, 5)], 'recovery', ctx)).toBe(Infinity)
    expect(scalar([tr(DAY, 5)], 'profitFactor', ctx)).toBe(Infinity)
  })

  it('без сделок — «нет значения», а не ноль там, где ноль был бы неправдой', () => {
    expect(scalar([], 'net', ctx)).toBe(0)
    expect(scalar([], 'count', ctx)).toBe(0)
    for (const id of ['winRate', 'profitFactor', 'expectancy', 'avgWin', 'best', 'avgHold', 'payoff']) expect(scalar([], id, ctx)).toBeNaN()
  })

  it('у каждой метрики свой идентификатор; неизвестная заменяется итогом', () => {
    expect(new Set(METRICS.map((x) => x.id)).size).toBe(METRICS.length)
    expect(metricOf('нет такой').id).toBe('net')
    const a = aggregate(list)
    for (const d of METRICS) expect(typeof d.calc(a, ctx)).toBe('number')
  })
})

describe('разрезы', () => {
  it('по времени: без дыр, с шагом по длине периода и нарастающим итогом', () => {
    const list = [tr(1 * DAY + HOUR, 10), tr(1 * DAY + 2 * HOUR, 5), tr(4 * DAY + HOUR, -8)]
    const s = series(list, 'net', 'time', ctx, opts({ from: 0, to: 5 * DAY + 1 }))
    expect(s.bucket).toBe('day')
    expect(s.rows.map((r) => r.value)).toEqual([0, 15, 0, 0, -8, 0])
    expect(timeStart(Number(s.rows[1].key), 'day', { tzMin: 0, weekStart: 0 })).toBe(DAY)
    const cum = series(list, 'net', 'time', ctx, opts({ from: 0, to: 5 * DAY + 1, cumulative: true }))
    expect(cum.rows.map((r) => r.value)).toEqual([0, 15, 15, 15, 7, 7])
    // нарастающий винрейт — по всем сделкам к этому дню
    const wr = series(list, 'winRate', 'time', ctx, opts({ from: DAY, to: 5 * DAY, cumulative: true }))
    expect(wr.rows.map((r) => Math.round(r.value))).toEqual([100, 100, 100, 67, 67])
    expect(autoBucket(DAY)).toBe('hour')
    expect(autoBucket(30 * DAY)).toBe('day')
    expect(autoBucket(300 * DAY)).toBe('week')
    expect(autoBucket(3000 * DAY)).toBe('month')
  })

  it('неделя начинается с выбранного дня, месяц — по календарю', () => {
    const sat = tr(2 * DAY + HOUR, 1) // суббота 3 января 1970
    const sun = tr(3 * DAY + HOUR, 1)
    const mon = tr(4 * DAY + HOUR, 1)
    const weeks = (weekStart: number) => series([sat, sun, mon], 'count', 'time', ctx, opts({ bucket: 'week', weekStart })).rows.map((r) => r.value)
    expect(weeks(0)).toEqual([2, 1]) // с понедельника: сб и вс — одна неделя
    expect(weeks(6)).toEqual([1, 2]) // с воскресенья: вс и пн — одна неделя
    const months = series([tr(10 * DAY, 1), tr(40 * DAY, 1), tr(41 * DAY, 1)], 'count', 'time', ctx, opts({ bucket: 'month' }))
    expect(months.rows.map((r) => r.value)).toEqual([1, 2])
    expect(timeStart(Number(months.rows[1].key), 'month', { tzMin: 0, weekStart: 0 })).toBe(31 * DAY)
  })

  it('день недели, час, сессия, длительность, размер, результат — всегда полный набор строк', () => {
    const list = [tr(4 * DAY + 10 * HOUR, 10), tr(10 * DAY + 20 * HOUR, -4, { entry: 5, qty: 10 })]
    const s = (dim: Parameters<typeof series>[2]) => series(list, 'net', dim, ctx, opts())
    expect(s('weekday').rows.map((r) => r.value)).toEqual([10, 0, 0, 0, 0, 0, -4])
    expect(series(list, 'net', 'weekday', ctx, opts({ weekStart: 6 })).rows.map((r) => r.value)).toEqual([-4, 10, 0, 0, 0, 0, 0])
    expect(s('hour').rows).toHaveLength(24)
    expect(s('hour').rows[9].value).toBe(10) // вход в 09:50
    expect(s('session').rows.map((r) => r.agg.n)).toEqual([0, 1, 1, 0])
    expect(s('hold').rows.map((r) => r.agg.n)).toEqual([0, 1 + 1, 0, 0, 0, 0])
    expect(s('size').rows.map((r) => r.agg.n)).toEqual([1, 0, 0, 1, 0, 0, 0])
    expect(s('result').rows.map((r) => r.agg.n)).toEqual([0, 0, 0, 0, 1, 0, 1, 0, 0, 0])
  })

  it('монеты, метки и сочетания меток — по убыванию, с ограничением числа строк', () => {
    const a = tr(DAY, 30, { sym: 'AAA' })
    const b = tr(DAY, -20, { sym: 'BBB' })
    const c = tr(DAY, 5, { sym: 'CCC' })
    const d = tr(DAY, 1, { sym: 'DDD' })
    const marks = marksOf({ [a.id]: ['тренд', 'пробой'], [b.id]: ['пробой'], [c.id]: ['пробой', 'тренд'] }, { [b.id]: ['стоп'] }, { [a.id]: 'А+' })
    const s = (dim: Parameters<typeof series>[2], x: Partial<SeriesOpts> = {}) => series([a, b, c, d], 'net', dim, ctx, opts({ marks, ...x })).rows.map((r) => [r.key, r.value])
    expect(s('symbol')).toEqual([['AAA', 30], ['CCC', 5], ['DDD', 1], ['BBB', -20]])
    expect(s('symbol', { limit: 2 })).toEqual([['AAA', 30], ['CCC', 5]])
    expect(s('symbol', { limit: 2, bothEnds: true })).toEqual([['AAA', 30], ['BBB', -20]])
    expect(s('tag')).toEqual([['тренд', 35], ['пробой', 15]]) // сделка с двумя метками идёт в обе
    expect(s('combo')).toEqual([['пробой + тренд', 35]]) // порядок меток в сочетании не важен
    expect(s('exit')).toEqual([['стоп', -20]])
    expect(s('category')).toEqual([['А+', 30]])
    expect(s('side')).toEqual([['long', 16], ['short', 0]])
    expect(series([a, b, c, d], 'winRate', 'tag', ctx, opts({ marks })).rows.map((r) => [r.key, Math.round(r.value)])).toEqual([['тренд', 100], ['пробой', 67]])
  })

  it('сетка «день недели × час»', () => {
    const h = heatmap([tr(4 * DAY + 10 * HOUR, 10), tr(4 * DAY + 10 * HOUR + 60_000, -30), tr(5 * DAY + HOUR, 7)], 'net', ctx, { tzMin: 0, weekStart: 0 })
    expect(h.cells).toHaveLength(7)
    expect(h.cells[0][9]).toMatchObject({ value: -20 })
    expect(h.cells[1][0]).toMatchObject({ value: 7 })
    expect(h.cells[3][3]).toBeNull()
    expect(h.max).toBe(20)
  })
})

describe('риск-менеджмент', () => {
  const o = { tzMin: 0, balanceAt: () => 1000 }
  // один день: −15, −10, +30, −40; второй день: одна сделка −5
  const d1 = [tr(DAY + 1 * HOUR, -15), tr(DAY + 2 * HOUR, -10), tr(DAY + 3 * HOUR, 30), tr(DAY + 4 * HOUR, -40)]
  const d2 = [tr(2 * DAY + HOUR, -5)]
  const all = [...d1, ...d2]

  it('дневной убыток: нарушение — каждая сделка, открытая после достижения лимита', () => {
    const v = violations(all, { dayLossPct: 2 }, o)
    // к третьей сделке убыток дня 25 $ = 2,5% → третья нарушает; после неё день в плюсе (+5) → четвёртая не нарушает
    expect(v.map((x) => [x.rule, x.trade.id])).toEqual([['dayLossPct', d1[2].id]])
    expect(v[0].value).toBeCloseTo(2.5)
    expect(violations(all, { dayLossUsd: 10 }, o).map((x) => x.trade.id)).toEqual([d1[2].id, d1[1].id])
  })

  it('убыток на сделку, число сделок и серия убытков', () => {
    expect(violations(all, { tradeLossPct: 3 }, o).map((x) => x.trade.id)).toEqual([d1[3].id])
    expect(violations(all, { tradeLossUsd: 12 }, o).map((x) => x.trade.id)).toEqual([d1[3].id, d1[0].id])
    expect(violations(all, { maxTrades: 3 }, o).map((x) => [x.trade.id, x.value])).toEqual([[d1[3].id, 4]])
    expect(violations(all, { maxLossStreak: 2 }, o).map((x) => x.trade.id)).toEqual([d1[2].id])
    expect(violations(all, {}, o)).toEqual([])
  })

  it('без сведений о средствах правила в процентах молчат, в долларах — работают', () => {
    const blind = { tzMin: 0, balanceAt: () => 0 }
    expect(violations(all, { dayLossPct: 0.1, tradeLossPct: 0.1 }, blind)).toEqual([])
    expect(violations(all, { dayLossUsd: 10 }, blind)).toHaveLength(2)
  })

  it('бэктест: пропуск сделок после лимита меняет дальнейший ход дня', () => {
    // лимит 20 $: после −15 и −10 день остановлен — третьей (+30) и четвёртой (−40) нет
    const r = backtest(all, { dayLossUsd: 20 }, o)
    expect(r.actual).toBe(-40)
    expect(r.limited).toBe(-30)
    expect(r.skipped).toBe(2)
    expect(r.days).toBe(1)
    expect(r.trades).toBe(5)
    // лимит на сделку обрезает убыток до лимита
    const cap = backtest(all, { tradeLossUsd: 12 }, o)
    expect(cap.limited).toBe(-12 - 10 + 30 - 12 - 5)
    expect(cap.capped).toBe(2)
    // не больше двух сделок в день
    expect(backtest(all, { maxTrades: 2 }, o)).toMatchObject({ limited: -30, skipped: 2 })
    expect(backtest(all, {}, o)).toMatchObject({ actual: -40, limited: -40, skipped: 0, capped: 0, days: 0 })
  })

  it('подбор лимита и состояние на сегодня', () => {
    const rows = sweep(all, 'dayLossUsd', [10, 20, 100], o)
    expect(rows.map((x) => [x.value, x.result.limited])).toEqual([[10, -20], [20, -30], [100, -40]])
    const st = todayStatus(all, { dayLossPct: 2, maxTrades: 4, maxLossStreak: 1 }, DAY + 5 * HOUR, o)
    expect(st).toMatchObject({ net: -35, count: 4, streak: 1 })
    expect(st.lossPct).toBeCloseTo(3.5)
    expect(st.hit.sort()).toEqual(['dayLossPct', 'maxLossStreak', 'maxTrades'])
    expect(todayStatus(all, { dayLossPct: 2 }, 9 * DAY, o)).toMatchObject({ net: 0, count: 0, hit: [] })
  })

  it('средства в прошлом восстанавливаются от нынешних', () => {
    const bal = balanceBack(all, 1000)
    expect(bal(9 * DAY)).toBe(1000)
    expect(bal(2 * DAY)).toBe(1005) // до последней сделки (−5)
    expect(bal(0)).toBe(1040)
    expect(balanceBack(all, 0)(0)).toBe(0)
    expect(all.reduce((s, t) => s + netOf(t), 0)).toBe(-40)
  })
})
