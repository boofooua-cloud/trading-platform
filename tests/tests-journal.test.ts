import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Bar } from '../src/types'
import { DAY_SEC, DEFAULT_BOOK, bestTarget, entriesFromSetups, fmtR, freshResult, levelsOf, parseTestText, statsOf, walk, whatIf, type TestBook, type TestEntry } from '../src/lib/tests'
import { aggregate, bucketStart, crossTime, partialBar, priceAt } from '../src/lib/replay'
import { dayInTz, dayStartSec } from '../src/lib/tzoffset'

const SAMPLE = readFileSync(join(__dirname, 'fixtures/tests-sample.txt'), 'utf8')
const book: TestBook = { id: 'b1', name: 'Тесты', color: '#4c8dff', ...DEFAULT_BOOK }
const dayStart = (day: string) => dayStartSec(day, 'UTC')
const from = (text: string, existing: TestEntry[] = []) =>
  entriesFromSetups(parseTestText(text).list, { book: 'b1', exchange: 'binance', market: 'futures', today: '2026-12-02', dayStart, existing })

const T0 = dayStart('2026-11-27')
const bar = (i: number, open: number, high: number, low: number, close: number): Bar => ({ time: T0 + i * 60, open, high, low, close, volume: 1 })
const entry = (side: 1 | -1, price: number, extra: Partial<TestEntry> = {}): TestEntry => ({
  id: 'e', book: 'b1', ex: 'binance', mk: 'futures', sym: 'XUSDT', side, day: '2026-11-27', t: T0, until: T0 + DAY_SEC, entry: price, at: 0, ...extra,
})
const run = (e: TestEntry, bars: Bar[], b = book) => walk(freshResult(e, b), bars, e, levelsOf(e, b), 60, b.horizon)

describe('журнал тестов: список текстом', () => {
  it('список из 27 строк разбирается целиком: 24 записи и три повтора', () => {
    const parsed = parseTestText(SAMPLE)
    expect(parsed.lines).toEqual([])
    expect(parsed.list.length).toBe(27)
    const made = from(SAMPLE)
    expect(made.entries.length).toBe(24)
    expect(made.dups).toBe(3)
    expect(made.skipped).toEqual([])
    const days = (d: string) => made.entries.filter((e) => e.day === d).length
    expect([days('2026-11-29'), days('2026-11-28'), days('2026-11-27')]).toEqual([7, 5, 12])
    // запятая и точка в цене, сторона в любом регистре
    const ssv = made.entries.find((e) => e.sym === 'SSVUSDT' && e.day === '2026-11-29')!
    expect([ssv.side, ssv.entry]).toEqual([-1, 2.493])
    const ondo = made.entries.find((e) => e.sym === 'ONDOUSDT')!
    expect([ondo.side, ondo.entry]).toEqual([-1, 0.2798])
    expect(made.entries.find((e) => e.sym === 'AAVEUSDT')!.side).toBe(1)
    // запись ждёт входа только в свой день
    expect([ssv.t, ssv.until]).toEqual([dayStart('2026-11-29'), dayStart('2026-11-29') + DAY_SEC])
  })

  it('повторная вставка ничего не добавляет; строка без уровня или стороны пропускается', () => {
    const first = from(SAMPLE).entries
    const again = from(SAMPLE, first)
    expect([again.entries.length, again.dups]).toEqual([0, 27])
    const odd = from('29.11.2026 #SSVUSDT Short\n#TRXUSDT Long 0,3')
    expect(odd.entries.map((e) => [e.sym, e.day])).toEqual([['TRXUSDT', '2026-12-02']])
    expect(parseTestText('29.11.2026 #SSVUSDT Short\n#TRXUSDT Long 0,3').lines).toEqual(['29.11.2026 #SSVUSDT Short'])
    expect(parseTestText('привет, мир').list).toEqual([])
  })
})

describe('журнал тестов: исход сделки по свечам', () => {
  it('стоп и цель по правилу журнала: стоп 1% от входа, цель 3R', () => {
    const l = levelsOf(entry(-1, 100), book)
    expect([l.stop, l.target, l.rr]).toEqual([101, 97, 3])
    const own = levelsOf(entry(1, 100, { stop: 98, target: 110 }), book)
    expect([own.stop, own.target, own.rr]).toEqual([98, 110, 5])
    // стоп не с той стороны от входа — берётся правило
    expect(levelsOf(entry(1, 100, { stop: 105 }), book).stop).toBe(99)
  })

  it('цена не дошла до уровня за день — запись «не дошла»', () => {
    const e = entry(-1, 100, { until: T0 + 180 })
    const r = run(e, [bar(0, 95, 96, 94, 95), bar(1, 95, 97, 95, 96), bar(2, 96, 98, 96, 97), bar(3, 97, 100, 97, 99)])
    expect([r.st, r.done, r.fill]).toEqual(['missed', true, undefined])
  })

  it('тейк взят, а цена идёт дальше: ход считается, пока не выбит стоп', () => {
    const e = entry(-1, 100)
    const r = run(e, [
      bar(0, 99.5, 100.2, 99.4, 99.6), // вход: открылась со стороны цели — ход на этой свече не засчитан
      bar(1, 99.6, 99.7, 96.5, 97), // тейк 3R
      bar(2, 97, 97.2, 90, 91), // ход 10R
      bar(3, 91, 101.5, 91, 101), // стоп выбит — наблюдение окончено
      bar(4, 101, 101, 80, 80), // уже не считается
    ])
    expect([r.st, r.r, r.fill, r.exit]).toEqual(['tp', 3, T0, T0 + 60])
    expect(r.peak).toBeCloseTo(10)
    expect([r.tail, r.done]).toEqual([-1, true])
  })

  it('стоп и цель в одной свече — засчитывается стоп; свечи можно подавать частями', () => {
    const e = entry(1, 100)
    const both = run(e, [bar(0, 100, 100.5, 99.9, 100.2), bar(1, 100.2, 104, 98.9, 103)])
    expect([both.st, both.r, both.dd]).toEqual(['sl', -1, 1])
    const a = run(e, [bar(0, 100, 100.5, 99.9, 100.2)])
    expect([a.st, a.done]).toEqual(['open', false])
    const b = walk(a, [bar(0, 100, 100.5, 99.9, 100.2), bar(1, 100.2, 104, 99.5, 103.5)], e, levelsOf(e, book), 60, book.horizon)
    expect([b.st, b.r]).toEqual(['tp', 3])
    expect(b.peak).toBeCloseTo(4)
    expect(b.tail).toBeUndefined()
  })

  it('срок наблюдения вышел — сделка закрывается по цене', () => {
    const e = entry(1, 100)
    const short: TestBook = { ...book, horizon: 1 }
    const r = run(e, [bar(0, 100, 100.4, 99.8, 100.2), bar(1, 100.2, 101.5, 100, 101), { ...bar(0, 101, 102, 100.5, 101), time: T0 + DAY_SEC }], short)
    expect([r.st, r.done]).toEqual(['closed', true])
    expect(r.r).toBeCloseTo(1)
    expect(r.peak).toBeCloseTo(1.5)
  })

  it('«что, если бы цель была другой» находит лучшую цель по ходу сделок', () => {
    const mk = (peak: number, tail: number | undefined, st: 'tp' | 'sl' | 'open'): TestEntry => ({ ...entry(1, 100), id: 'x' + peak, res: { st, r: st === 'tp' ? 3 : st === 'sl' ? -1 : 0.5, fill: T0, peak, dd: 0, tail, done: tail !== undefined, upto: T0, k: '', at: 0 } })
    const list = [mk(10, -1, 'tp'), mk(4, -1, 'tp'), mk(0.5, -1, 'sl'), mk(1.2, undefined, 'open')]
    const rows = whatIf(list, [1, 3, 10])
    expect(rows.map((r) => [r.wins, r.losses, r.undecided, r.sumR])).toEqual([[3, 1, 0, 2], [2, 1, 1, 5], [1, 2, 1, 8]])
    expect(bestTarget(rows)!.k).toBe(10)
    const s = statsOf(list)
    expect([s.n, s.filled, s.wins, s.losses, s.open]).toEqual([4, 4, 2, 1, 1])
    // сделка, которая ещё идёт, в итог не входит
    expect(s.sumR).toBeCloseTo(5)
    expect([fmtR(3), fmtR(-1), fmtR(0), fmtR(12.4)]).toEqual(['+3R', '−1R', '0R', '+12R'])
  })
})

describe('симулятор: свечи на момент времени', () => {
  const up = bar(0, 100, 104, 99, 103)
  it('минутная свеча дорисовывается по ходу минуты: у растущей сначала лоу', () => {
    expect(partialBar(up, 0)).toMatchObject({ open: 100, high: 100, low: 100, close: 100 })
    expect(partialBar(up, 1 / 3)).toMatchObject({ high: 100, low: 99, close: 99 })
    expect(partialBar(up, 2 / 3)).toMatchObject({ high: 104, low: 99, close: 104 })
    expect(partialBar(up, 1)).toBe(up)
  })

  it('свечи интервала собираются из минуток до текущего момента, без взгляда вперёд', () => {
    const m1 = [bar(0, 100, 101, 99, 100.5), bar(1, 100.5, 102, 100, 101), bar(2, 101, 103, 100.5, 102), bar(3, 102, 110, 101, 109), bar(4, 109, 120, 108, 119), bar(5, 119, 130, 118, 129)]
    const bucket = (t: number) => bucketStart(t, '5m', 300)
    const now = T0 + 3 * 60 + 20 // 20 секунд четвёртой минуты
    const out = aggregate(m1, 60, now, bucket)
    expect(out.length).toBe(1)
    expect(out[0].time).toBe(T0)
    expect(out[0].high).toBe(103) // хай 110 четвёртой минуты ещё не случился
    expect(out[0].low).toBe(99)
    expect(priceAt(m1, now)).toBe(out[0].close)
    expect(aggregate(m1, 60, T0 + 6 * 60, bucket).map((b) => [b.time - T0, b.high])).toEqual([[0, 120], [300, 130]])
    expect(aggregate(m1, 60, T0, bucket)).toEqual([])
  })

  it('оповещение симуляции: момент, когда цена дошла до уровня', () => {
    const m1 = [bar(0, 100, 101, 99, 100.5), bar(1, 100.5, 102, 100, 101), bar(2, 101, 106, 100.5, 105)]
    expect(crossTime(m1, T0, T0 + 120, 105, 'up')).toBeNull()
    expect(crossTime(m1, T0 + 120, T0 + 180, 105, 'up')).toEqual({ t: T0 + 180, price: 105 })
    expect(crossTime(m1, T0, T0 + 60, 99.5, 'down')).toEqual({ t: T0 + 60, price: 99.5 })
    expect(crossTime(m1, T0 + 60, T0 + 180, 98, 'down')).toBeNull()
  })

  it('день считается в часовом поясе графика', () => {
    expect(dayStartSec('2026-11-29', 'UTC')).toBe(Date.UTC(2026, 10, 29) / 1000)
    expect(dayStartSec('2026-11-29', 'Europe/Moscow')).toBe(Date.UTC(2026, 10, 28, 21) / 1000)
    expect(dayInTz(Date.UTC(2026, 10, 28, 22) / 1000, 'Europe/Moscow')).toBe('2026-11-29')
  })
})
