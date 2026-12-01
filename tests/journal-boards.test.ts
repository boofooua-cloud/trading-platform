import { describe, expect, it } from 'vitest'
import { METRICS, isOrdered } from '../journal/src/core/metrics'
import { CATEGORIES, DIM_LABELS, METRIC_LABELS, PRESETS, TEMPLATES, fmtValue, fromPreset, rowLabel, viewsFor, widgetTitle } from '../journal/src/lib/catalog'
import { i18n } from '../journal/src/lib/i18n'
import { cleanBoard, cleanPeriod, cleanTradeFilter, cleanWidget } from '../journal/src/store/boards'

i18n.lang = 'ru'

describe('каталог виджетов', () => {
  it('у каждого готового виджета свой идентификатор, известные метрика и разрез, подходящий вид', () => {
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length)
    const metrics = new Set(METRICS.map((m) => m.id))
    const cats = new Set(CATEGORIES.map((c) => c.id))
    for (const p of PRESETS) {
      expect(metrics.has(p.def.metric), p.id).toBe(true)
      expect(cats.has(p.cat), p.id).toBe(true)
      expect(p.title().length, p.id).toBeGreaterThan(2)
      if (!p.def.special) expect(viewsFor(p.def.dim), p.id).toContain(p.def.view)
      if (p.def.cumulative) expect(isOrdered(p.def.dim!), p.id).toBe(true)
      expect(p.def.w).toBeGreaterThanOrEqual(2)
      expect(p.def.w).toBeLessThanOrEqual(12)
    }
    expect(PRESETS.length).toBeGreaterThanOrEqual(90)
  })

  it('в каждом разделе есть виджеты, у каждой метрики и разреза — название', () => {
    for (const c of CATEGORIES) expect(PRESETS.some((p) => p.cat === c.id), c.id).toBe(true)
    for (const m of METRICS) expect(METRIC_LABELS[m.id]?.().length, m.id).toBeGreaterThan(2)
    expect(Object.keys(DIM_LABELS)).toHaveLength(14)
  })

  it('шаблоны досок собираются из существующих виджетов', () => {
    for (const tpl of TEMPLATES) {
      const widgets = tpl.widgets()
      expect(new Set(widgets.map((w) => w.id)).size).toBe(widgets.length)
      for (const w of widgets) expect(PRESETS.some((p) => p.id === w.preset), `${tpl.id}: ${w.preset}`).toBe(true)
    }
    expect(TEMPLATES.find((x) => x.id === 'overview')!.widgets().length).toBeGreaterThan(6)
    expect(TEMPLATES.find((x) => x.id === 'empty')!.widgets()).toEqual([])
  })

  it('название виджета: своё, из каталога или собранное из частей', () => {
    const w = fromPreset('net-symbol')
    expect(widgetTitle(w)).toBe('Прибыль по монетам ($)')
    expect(widgetTitle({ ...w, title: 'Мои монеты' })).toBe('Мои монеты')
    // состав поменяли — название каталога больше не подходит
    expect(widgetTitle({ ...w, metric: 'winRate' })).toBe('Доля прибыльных по монетам')
    expect(widgetTitle({ ...fromPreset('net-time'), cumulative: true })).toBe('Чистая прибыль по времени · нарастающим итогом')
    expect(widgetTitle({ id: 'x', metric: 'count', view: 'number', w: 3, h: 2 })).toBe('Число сделок')
  })

  it('значения пишутся в своих единицах, строки разрезов подписаны', () => {
    expect(fmtValue('pct', 12.345)).toBe('12.3%')
    expect(fmtValue('pct', -3, true)).toBe('−3.0%')
    expect(fmtValue('ratio', Infinity)).toBe('∞')
    expect(fmtValue('usd', NaN)).toBe('—')
    expect(fmtValue('num', 3)).toBe('3')
    const c = { weekStart: 0, tzMin: 0, accountName: (id: string) => 'Счёт ' + id }
    expect(rowLabel('weekday', '0', c).full).toBe('Понедельник')
    expect(rowLabel('weekday', '0', { ...c, weekStart: 6 }).full).toBe('Воскресенье')
    expect(rowLabel('account', 'a1', c).short).toBe('Счёт a1')
    expect(rowLabel('side', 'short', c).full).toBe('Шорт')
    expect(rowLabel('hour', '9', c).full).toBe('9:00–10:00')
    expect(rowLabel('result', '0', c).short).toMatch(/^< /)
    expect(rowLabel('size', '6', c).short).toMatch(/^≥ /)
  })
})

describe('доски: проверка присланного и вставленного', () => {
  it('виджет приводится к допустимому виду, лишнее отбрасывается', () => {
    const w = cleanWidget({ id: 'w1', metric: 'нет такой', dim: 'symbol', view: 'pie', w: 99, h: -5, title: '  Моё  ', cumulative: true, limit: 500, hack: '<script>', filter: { syms: ['BTCUSDT', 5], side: 3, pnlMin: 'x', weekdays: [0, 9] }, period: { id: 'custom', from: 5, to: 'x' } })!
    expect(w).toMatchObject({ id: 'w1', metric: 'net', dim: 'symbol', view: 'bars', w: 12, h: 1, title: 'Моё', cumulative: true, limit: 50 })
    expect(w.filter).toEqual({ syms: ['BTCUSDT'], weekdays: [0] })
    expect(w.period).toEqual({ id: 'custom', from: 5 })
    expect('hack' in w).toBe(false)
    expect(cleanWidget({})).toMatchObject({ metric: 'net', view: 'number', w: 4, h: 3 })
  })

  it('доска без списка виджетов не принимается; отбор и период чистятся', () => {
    expect(cleanBoard({ name: 'x' })).toBeNull()
    expect(cleanBoard(null)).toBeNull()
    const b = cleanBoard({ id: 'b', name: '  Риск  ', period: { id: 'нет' }, accounts: ['a', 7], filter: { accounts: ['z'], result: 'win' }, widgets: [{ metric: 'winRate' }, 'мусор'] })!
    expect(b).toMatchObject({ id: 'b', name: 'Риск', period: { id: '30d' }, accounts: ['a'], filter: { result: 'win' } })
    expect(b.widgets).toHaveLength(2)
    expect(b.widgets[0].metric).toBe('winRate')
    expect(cleanPeriod({ id: '7d', from: 1 })).toEqual({ id: '7d' })
    expect(cleanTradeFilter({ hourFrom: 22, hourTo: 2, tags: [], exits: ['стоп'] })).toEqual({ hourFrom: 22, hourTo: 2, exits: ['стоп'] })
  })
})
