import { describe, expect, it, vi } from 'vitest'

// хранилище журналов тестов рассчитано на браузер: здесь ему хватает пустых событий окна
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>
  g.window ??= Object.assign(g, { addEventListener() {}, removeEventListener() {} })
})
import { armState, REPEAT_GAP_MS, stepAlert, type AlertRule } from '../src/lib/alertRules'
import { firedToMark, outgoing } from '../src/lib/notify'
import type { PriceAlert } from '../src/stores/alerts'
import { decodeTrade, drawingVisible, encodeTrade, planOk, rrOf, type TestPos, type TradeView } from '../src/lib/scene'
import type { Drawing } from '../src/stores/drawings'
import { tradeOfEntry } from '../journal/src/store/testbooks'
import { syncSceneEntries, tests } from '../src/stores/tests'
import { netOf } from '../journal/src/core/types'

const NOW = 1_800_000_000_000
const rule = (over: Partial<AlertRule> = {}): AlertRule => ({ price: 100, dir: 'up', ...over })

describe('условия оповещений', () => {
  it('пересечение: сторона — по текущей цене; одноразовое состояние не меняет', () => {
    expect(armState('cross', 100, 90)).toEqual({ dir: 'up' })
    expect(armState('cross', 100, 110)).toEqual({ dir: 'down' })
    const a = rule()
    expect(stepAlert(a, 99, NOW)).toBe(null)
    expect(stepAlert(a, 100, NOW)).toBe('fire')
    expect(a.dir).toBe('up')
  })

  it('«каждый раз»: срабатывает при каждом пересечении, но не чаще раза в минуту', () => {
    const a = rule({ repeat: true })
    expect(stepAlert(a, 101, NOW)).toBe('fire')
    a.triggeredAt = NOW
    expect(a.dir).toBe('down')
    // обратное пересечение в ту же минуту — молча, но состояние меняется
    expect(stepAlert(a, 99, NOW + 1000)).toBe(null)
    expect(a.dir).toBe('up')
    expect(stepAlert(a, 101, NOW + REPEAT_GAP_MS)).toBe('fire')
    a.triggeredAt = NOW + REPEAT_GAP_MS
    expect(stepAlert(a, 102, NOW + 3 * REPEAT_GAP_MS)).toBe(null)
    expect(stepAlert(a, 98, NOW + 3 * REPEAT_GAP_MS)).toBe('fire')
  })

  it('цена ровно на уровне не считается обратным пересечением', () => {
    const a = rule({ repeat: true })
    expect(stepAlert(a, 100, NOW)).toBe('fire')
    a.triggeredAt = NOW
    expect(a).toMatchObject({ dir: 'down', wait: true })
    expect(stepAlert(a, 100, NOW + 2 * REPEAT_GAP_MS)).toBe(null)
    expect(stepAlert(a, 100.5, NOW + 2 * REPEAT_GAP_MS)).toBe(null)
    expect(a.wait).toBeUndefined()
    expect(stepAlert(a, 100, NOW + 2 * REPEAT_GAP_MS)).toBe('fire')
  })

  it('пересечение вверх: цена, которая уже выше, должна сначала вернуться под уровень', () => {
    expect(armState('up', 100, 90)).toEqual({ dir: 'up' })
    const a = rule({ cond: 'up', repeat: true, ...armState('up', 100, 110) })
    expect(a.wait).toBe(true)
    expect(stepAlert(a, 105, NOW)).toBe(null)
    expect(stepAlert(a, 99, NOW)).toBe(null)
    expect(stepAlert(a, 100, NOW)).toBe('fire')
    a.triggeredAt = NOW
    // вниз не срабатывает; после возврата — снова вверх
    expect(stepAlert(a, 95, NOW + 2 * REPEAT_GAP_MS)).toBe(null)
    expect(stepAlert(a, 101, NOW + 2 * REPEAT_GAP_MS)).toBe('fire')
  })

  it('больше и меньше: срабатывают сразу, если цена уже за уровнем', () => {
    expect(stepAlert(rule({ cond: 'above', ...armState('above', 100, 110) }), 110, NOW)).toBe('fire')
    expect(stepAlert(rule({ cond: 'above' }), 100, NOW)).toBe(null)
    expect(stepAlert(rule({ cond: 'below', dir: 'down' }), 99, NOW)).toBe('fire')
    const a = rule({ cond: 'above', repeat: true, triggeredAt: NOW })
    expect(stepAlert(a, 110, NOW + 1000)).toBe(null)
    expect(stepAlert(a, 110, NOW + REPEAT_GAP_MS)).toBe('fire')
  })

  it('срок действия', () => {
    expect(stepAlert(rule({ expiresAt: NOW }), 200, NOW)).toBe('expire')
    expect(stepAlert(rule({ expiresAt: NOW + 1 }), 200, NOW)).toBe('fire')
  })
})

describe('повторяющиеся оповещения и сервер уведомлений', () => {
  const alert = (over: Partial<PriceAlert> = {}): PriceAlert => ({ id: 'a1', ref: { exchange: 'bybit', market: 'futures', symbol: 'BTCUSDT' }, price: 100, dir: 'up', active: true, createdAt: NOW - 60_000, ...over })

  it('настройки уходят на сервер; сработавшее повторяющееся остаётся в наборе', () => {
    const a = alert({ cond: 'up', repeat: true, wait: true, expiresAt: NOW + 5, name: 'пробой', message: 'смотреть объём', triggeredAt: NOW - 1000, triggeredPrice: 101 })
    expect(outgoing([a], NOW)).toEqual([
      { id: 'a1', exchange: 'bybit', market: 'futures', symbol: 'BTCUSDT', price: 100, dir: 'up', armed: NOW - 60_000, cond: 'up', repeat: true, wait: true, expires: NOW + 5, name: 'пробой', msg: 'смотреть объём', triggered: NOW - 1000, last: 101 },
    ])
  })

  it('срабатывание на сервере отмечается у повторяющегося, если оно новее известного', () => {
    const a = alert({ repeat: true, triggeredAt: NOW - 5000 })
    const sent = outgoing([a], NOW)
    // терминал тем временем сам поменял сторону — версия та же
    a.dir = 'down'
    expect(firedToMark([a], sent, [{ id: 'a1', at: NOW - 6000, last: 101, repeat: true, dir: 'down' }])).toEqual([])
    expect(firedToMark([a], sent, [{ id: 'a1', at: NOW - 100, last: 99, repeat: true, dir: 'up', wait: true }])).toEqual([{ alert: a, at: NOW - 100, last: 99, state: { dir: 'up', wait: true } }])
  })
})

describe('сделка из журнала на графике', () => {
  const tr: TradeView = { symbol: 'BTCUSDT', exchange: 'bybit', side: 'short', entry: 100000.5, open: NOW, exit: 99000, close: NOW + 3_600_000, stop: 101000, take: 97000, pnl: -12.34 }

  it('кодируется в адрес и читается обратно', () => {
    expect(decodeTrade(encodeTrade(tr))).toEqual(tr)
    const open: TradeView = { symbol: 'ETHUSDT', exchange: 'binance', side: 'long', entry: 3000, open: NOW }
    expect(decodeTrade(encodeTrade(open))).toEqual(open)
    expect(decodeTrade('мусор')).toBe(null)
    expect(decodeTrade(btoa('["x",0,1,1,1]'))).toBe(null)
  })

  it('план годится для позиции, только если стоп и тейк по разные стороны от входа', () => {
    expect(planOk(tr)).toBe(true)
    expect(planOk({ ...tr, side: 'long' })).toBe(false)
    expect(planOk({ ...tr, take: undefined })).toBe(false)
    expect(rrOf({ entry: 100, stop: 110, target: 70 })).toBe(3)
  })
})

describe('журнал тестов', () => {
  const box = { t1: 1000, t2: 2000, p1: 100, p2: 200 }
  const d = (type: Drawing['type'], pts: [number, number][], extra: Partial<Drawing> = {}): Drawing => ({ id: 'x', type, color: '#fff', pts: pts.map(([t, p]) => ({ t, p })), ...extra })

  it('в запись идёт только то, что видно на экране хотя бы частью', () => {
    // позиция: [вход, {правый край, цель}, {время входа, стоп}]
    expect(drawingVisible(d('long', [[1500, 150], [1800, 170], [1500, 140]]), box)).toBe(true)
    expect(drawingVisible(d('long', [[900, 190], [1100, 260], [900, 180]]), box)).toBe(true) // краем
    expect(drawingVisible(d('long', [[100, 150], [900, 170], [100, 140]]), box)).toBe(false) // левее экрана
    expect(drawingVisible(d('short', [[1500, 300], [1800, 250], [1500, 320]]), box)).toBe(false) // выше экрана
    expect(drawingVisible(d('hline', [[5, 150]]), box)).toBe(true)
    expect(drawingVisible(d('hline', [[1500, 250]]), box)).toBe(false)
    expect(drawingVisible(d('hray', [[2500, 150]]), box)).toBe(false)
    expect(drawingVisible(d('ray', [[500, 150], [700, 150]]), box)).toBe(true)
    expect(drawingVisible(d('trend', [[500, 150], [700, 150]]), box)).toBe(false)
    expect(drawingVisible(d('text', [[5, 5]], { pin: { x: 0.1, y: 0.1 } }), box)).toBe(true)
  })

  it('позиции сохранённых графиков — записи журнала тестов, а те — сделки журнала с результатом в R', () => {
    const pos: TestPos = { id: 'p1', ref: { exchange: 'bybit', market: 'futures', symbol: 'ETHUSDT' }, side: 'short', entry: 3000, stop: 3100, target: 2700, t: 1000, t2: 9000 }
    const scene = { id: 'e1', at: 5, title: '', text: '', tags: [], ref: pos.ref, list: [pos], scene: {} as never }
    const dayOf = () => '2026-11-29'
    expect(syncSceneEntries(scene, dayOf, 'Тесты')).toBe(true)
    // повторная сверка ничего не меняет; запись лежит в журнале по умолчанию и помнит свою сцену
    expect(syncSceneEntries(scene, dayOf, 'Тесты')).toBe(false)
    const book = tests.books[0]
    const e = tests.entries.find((x) => x.sc === 'e1')!
    expect(e).toMatchObject({ id: 'e1-p1', book: book.id, ex: 'bybit', sym: 'ETHUSDT', side: -1, entry: 3000, stop: 3100, target: 2700, t: 1000, until: 9000, dr: 'p1' })

    const res = (st: 'tp' | 'sl' | 'open' | 'missed', r: number) => ({ st, r, fill: st === 'missed' ? undefined : 1200, exit: 5000, px: st === 'sl' ? 3100 : 2700, peak: 3, dd: 0, done: true, upto: 0, k: '', at: 1 })
    const tr = tradeOfEntry({ ...e, res: res('tp', 3) }, book)!
    expect(tr).toMatchObject({ acct: 'tj_' + book.id, sym: 'ETHUSDT', side: -1, open: 1_200_000, close: 5_000_000, entry: 3000, exit: 2700 })
    expect(tr.id.endsWith(':e1-p1')).toBe(true)
    expect(netOf(tr)).toBe(3)
    // по ценам выходит то же: объём — единица на риск
    expect((tr.exit - tr.entry) * tr.side * tr.qty).toBeCloseTo(3)
    expect(netOf(tradeOfEntry({ ...e, res: res('sl', -1) }, book)!)).toBe(-1)
    expect(tradeOfEntry({ ...e, res: res('open', 0.4) }, book)).toMatchObject({ close: 0, gross: 0 })
    expect(tradeOfEntry({ ...e, res: res('missed', 0) }, book)).toBe(null)
    expect(tradeOfEntry(e, book)).toBe(null)

    // позицию подвинули и сохранили заново — запись обновилась; убрали из сцены — запись ушла
    expect(syncSceneEntries({ ...scene, list: [{ ...pos, stop: 3050 }] }, dayOf, 'Тесты')).toBe(true)
    expect(tests.entries.find((x) => x.sc === 'e1')!.stop).toBe(3050)
    expect(syncSceneEntries({ ...scene, list: [] }, dayOf, 'Тесты')).toBe(true)
    expect(tests.entries.some((x) => x.sc === 'e1')).toBe(false)
  })
})
