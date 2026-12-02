import { describe, expect, it } from 'vitest'
import { ICONS } from '../src/components/icons'
import { HOTKEY_GROUPS, parseKeys } from '../src/lib/hotkeys'
import { EN } from '../src/lib/i18n'
import { TIPS, comboOf, dayKey, neighbor, pickDaily, tipOfCombo, tipsFor } from '../src/lib/tips'

describe('подсказки дня', () => {
  it('у каждой подсказки свой id, значок и текст в одно-два предложения', () => {
    expect(new Set(TIPS.map((t) => t.id)).size).toBe(TIPS.length)
    for (const t of TIPS) {
      expect(ICONS[t.icon], `значок ${t.icon} (${t.id})`).toBeTruthy()
      expect(t.title.length, t.id).toBeLessThanOrEqual(40)
      expect(t.text.length, t.id).toBeLessThanOrEqual(190)
    }
  })

  it('заголовок, текст и слова сочетаний переведены на английский', () => {
    const lost: string[] = []
    for (const t of TIPS) {
      const words = t.keys ? parseKeys(t.keys).flat().filter((p) => !p.key).map((p) => p.text) : []
      for (const s of [t.title, t.text, ...words]) if (!(s in EN)) lost.push(`${t.id}: ${s}`)
    }
    expect(lost).toEqual([])
  })

  it('каждое сочетание из справки по клавишам упомянуто в какой-нибудь подсказке', () => {
    // слова в {скобках} — действия мышью: сверяем только настоящие клавиши
    const said = tipsFor(false).map((t) => `${t.keys ?? ''} ${t.text}`).join(' ').replace(/[{}]/g, '').replace(/＋/g, '+')
    const lost: string[] = []
    for (const g of HOTKEY_GROUPS)
      for (const [spec] of g.keys)
        for (const alt of spec.split(' / ')) {
          const keys = alt.replace(/\{[^}]*\}/g, '').replace(/＋/g, '+').replace(/^\+|\+$/g, '').trim()
          if (keys && !said.includes(keys)) lost.push(`${g.title}: ${alt}`)
        }
    expect(lost).toEqual([])
  })

  it('часть видео — одна из семнадцати, сочетания не пересекаются', () => {
    const combos = TIPS.flatMap((t) => t.combos ?? [])
    expect(new Set(combos).size).toBe(combos.length)
    for (const t of TIPS) if (t.chapter != null) expect(t.chapter >= 0 && t.chapter <= 16, t.id).toBe(true)
  })

  it('на сенсорном экране нет приёмов с клавиатурой, и наоборот', () => {
    const touch = tipsFor(true)
    const desk = tipsFor(false)
    expect(touch.some((t) => t.on === 'desk')).toBe(false)
    expect(desk.some((t) => t.on === 'touch')).toBe(false)
    expect(touch.every((t) => !t.keys)).toBe(true)
    expect(touch.length).toBeGreaterThan(30)
    expect(desk.length).toBeGreaterThan(80)
  })

  it('на день — первая не показанная и не освоенная; всё показано — ничего', () => {
    const list = tipsFor(false)
    expect(pickDaily(list, { seen: [], learned: [] })).toBe(list[0])
    expect(pickDaily(list, { seen: [list[0].id], learned: [list[1].id] })).toBe(list[2])
    expect(pickDaily(list, { seen: list.map((t) => t.id), learned: [] })).toBeUndefined()
  })

  it('листание идёт по кругу', () => {
    const list = tipsFor(false)
    expect(neighbor(list, list[0].id, 1)).toBe(list[1])
    expect(neighbor(list, list[0].id, -1)).toBe(list[list.length - 1])
    expect(neighbor(list, list[list.length - 1].id, 1)).toBe(list[0])
    expect(neighbor(list, 'нет такой', 1)).toBe(list[0])
    expect(neighbor([], null, 1)).toBeUndefined()
  })

  it('нажатие узнаётся как приём из подсказки', () => {
    const key = (code: string, m: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) =>
      comboOf({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, code, ...m })
    expect(tipOfCombo(key('KeyH', { altKey: true }))).toBe('hline')
    expect(tipOfCombo(key('KeyH', { altKey: true, metaKey: true }))).toBe('hide-drawings')
    expect(tipOfCombo(key('Space', { shiftKey: true }))).toBe('step')
    expect(tipOfCombo(key('KeyQ'))).toBeUndefined()
  })

  it('день считается по часам устройства', () => {
    expect(dayKey(new Date(2026, 11, 2, 23, 59))).toBe('2026-12-02')
    expect(dayKey(new Date(2027, 0, 3, 0, 1))).toBe('2027-01-03')
  })
})
