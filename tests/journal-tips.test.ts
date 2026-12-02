import { describe, expect, it } from 'vitest'
import { ICONS } from '../src/components/icons'
import { pickDaily } from '../src/lib/tips'
import { EN, i18n } from '../journal/src/lib/i18n'
import { TIPS, tipsFor } from '../journal/src/lib/tips'

describe('подсказки дня журнала', () => {
  it('у каждой подсказки свой id, значок, короткий текст и перевод', () => {
    expect(new Set(TIPS.map((x) => x.id)).size).toBe(TIPS.length)
    const tabs = ['board', 'trades', 'journal', 'tests', 'risk', 'notes', 'accounts']
    for (const x of TIPS) {
      expect(ICONS[x.icon], `значок ${x.icon} (${x.id})`).toBeTruthy()
      if (x.tab) expect(tabs, x.id).toContain(x.tab)
      i18n.lang = 'ru'
      const [title, text] = [x.title(), x.text()]
      expect(title.length, x.id).toBeLessThanOrEqual(40)
      expect(text.length, x.id).toBeLessThanOrEqual(190)
      expect(EN[title], x.id).toBeTruthy()
      expect(EN[text], x.id).toBeTruthy()
      i18n.lang = 'en'
      expect(/[А-Яа-яЁё]/.test(x.title() + x.text()), x.id).toBe(false)
    }
    i18n.lang = 'ru'
  })

  it('о каждом разделе журнала есть подсказки', () => {
    for (const tab of ['board', 'trades', 'journal', 'tests', 'risk', 'notes', 'accounts']) expect(TIPS.some((x) => x.tab === tab), tab).toBe(true)
  })

  it('подсказки для сенсорного экрана на компьютере не показываются; порядок — как в списке', () => {
    expect(tipsFor(false).some((x) => x.touch)).toBe(false)
    expect(tipsFor(true).length).toBe(TIPS.length)
    const list = tipsFor(false)
    expect(pickDaily(list, { seen: [list[0].id], learned: [list[1].id] })).toBe(list[2])
  })
})
