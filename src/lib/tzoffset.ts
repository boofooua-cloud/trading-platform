/**
 * Сдвиг часового пояса и границы суток в нём. Без зависимостей — модулем пользуются и терминал,
 * и журнал сделок (у журнала тестов «день» — сутки в поясе графиков).
 */
export const LOCAL_TZ = 'local'

const formatters = new Map<string, Intl.DateTimeFormat>()

/** Сдвиг пояса от UTC в секундах на момент atMs (с учётом летнего времени на этот момент) */
export function tzOffsetSec(id: string, atMs = Date.now()): number {
  if (id === LOCAL_TZ) return -new Date(atMs).getTimezoneOffset() * 60
  if (id === 'UTC') return 0
  let f = formatters.get(id)
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: id,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      })
    } catch {
      return -new Date(atMs).getTimezoneOffset() * 60
    }
    formatters.set(id, f)
  }
  const p: Record<string, number> = {}
  for (const part of f.formatToParts(new Date(atMs))) if (part.type !== 'literal') p[part.type] = +part.value
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return Math.round((asUtc - Math.floor(atMs / 1000) * 1000) / 60_000) * 60
}

/** Начало суток day («2026-11-29») в поясе tz, сек UTC */
export function dayStartSec(day: string, tz: string): number {
  const [y, m, d] = day.split('-').map(Number)
  const wall = Date.UTC(y, m - 1, d) / 1000
  let t = wall - tzOffsetSec(tz, wall * 1000)
  // сдвиг мог смениться между «полночь по UTC» и настоящей полуночью пояса (переход на летнее время)
  t = wall - tzOffsetSec(tz, t * 1000)
  return t
}

/** День («2026-11-29») в поясе tz, в который попадает момент sec */
export function dayInTz(sec: number, tz: string): string {
  const x = new Date((sec + tzOffsetSec(tz, sec * 1000)) * 1000)
  return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(x.getUTCDate()).padStart(2, '0')}`
}
