import { reactive, watch } from 'vue'
import { cleanFilter, type Period, type PeriodId, type TradeFilter } from '../core/filters'
import { METRICS, type Bucket, type DimId } from '../core/metrics'
import { TEMPLATES, newId, presetOf, type SpecialId, type ViewId, type WidgetDef } from '../lib/catalog'
import { kvGet, kvSet } from './db'
import { state } from './journal'
import { registerUserDoc } from './userdocs'

/**
 * Доски: у каждой свой набор виджетов, свой период, счета и условия отбора. Досок может быть
 * сколько угодно; они хранятся на устройстве и синхронизируются между устройствами.
 */
export interface Board {
  id: string
  name: string
  period: Period
  /** период этой доски в журнале тестов; нет — всё время */
  testPeriod?: Period
  /** пусто — все счета */
  accounts: string[]
  filter: TradeFilter
  widgets: WidgetDef[]
}

export const boards = reactive({
  list: [] as Board[],
  active: '',
  /** режим настройки: виджеты можно двигать, менять размер и удалять */
  editing: false,
  loaded: false,
})

export const activeBoard = (): Board | undefined => boards.list.find((b) => b.id === boards.active) ?? boards.list[0]

// ---------- проверка присланного и импортированного ----------

const PERIODS: PeriodId[] = ['today', 'yesterday', 'week', '7d', 'month', '30d', '90d', 'ytd', '365d', 'all', 'custom']
const VIEWS: ViewId[] = ['number', 'bars', 'line', 'area', 'rows', 'table']
const SPECIALS: SpecialId[] = ['calendar', 'heatmap', 'trades', 'positions', 'balance', 'risk', 'text']
const DIMS: DimId[] = ['time', 'weekday', 'hour', 'session', 'symbol', 'side', 'account', 'tag', 'exit', 'category', 'combo', 'hold', 'size', 'result']
const BUCKETS: Bucket[] = ['auto', 'hour', 'day', 'week', 'month']

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const numIn = (v: unknown, lo: number, hi: number, def: number) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : def)
const strs = (v: unknown, max = 50) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, max) : undefined)
const finite = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : undefined)

export function cleanPeriod(raw: unknown): Period {
  const p = (raw ?? {}) as Partial<Period>
  const id = PERIODS.includes(p.id as PeriodId) ? (p.id as PeriodId) : '30d'
  const out: Period = { id }
  if (id === 'custom') {
    const from = finite(p.from)
    const to = finite(p.to)
    if (from != null) out.from = from
    if (to != null) out.to = to
  }
  return out
}

export function cleanTradeFilter(raw: unknown): TradeFilter {
  const f = (raw ?? {}) as Record<string, unknown>
  const out: TradeFilter = {}
  for (const k of ['accounts', 'syms', 'tags', 'exits', 'cats'] as const) {
    const v = strs(f[k])
    if (v?.length) out[k] = v
  }
  if (f.side === 1 || f.side === -1) out.side = f.side
  if (f.result === 'win' || f.result === 'loss') out.result = f.result
  for (const k of ['pnlMin', 'pnlMax', 'holdMin', 'holdMax', 'hourFrom', 'hourTo', 'sizeMin', 'sizeMax'] as const) {
    const v = finite(f[k])
    if (v != null) out[k] = v
  }
  if (Array.isArray(f.weekdays)) {
    const days = f.weekdays.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6)
    if (days.length) out.weekdays = [...new Set(days)]
  }
  return cleanFilter(out)
}

export function cleanWidget(raw: unknown): WidgetDef | null {
  const w = (raw ?? {}) as Record<string, unknown>
  const special = SPECIALS.includes(w.special as SpecialId) ? (w.special as SpecialId) : undefined
  const metric = METRICS.some((m) => m.id === w.metric) ? (w.metric as string) : 'net'
  const dim = DIMS.includes(w.dim as DimId) ? (w.dim as DimId) : undefined
  const view = VIEWS.includes(w.view as ViewId) ? (w.view as ViewId) : dim ? 'bars' : 'number'
  const out: WidgetDef = { id: str(w.id, 40) || newId(), metric, view, w: numIn(w.w, 2, 12, 4), h: numIn(w.h, 1, 12, 3) }
  if (special) out.special = special
  if (dim) out.dim = dim
  const title = str(w.title, 80).trim()
  if (title) out.title = title
  if (presetOf(str(w.preset, 40))) out.preset = str(w.preset, 40)
  if (w.cumulative === true) out.cumulative = true
  if (w.bothEnds === true) out.bothEnds = true
  if (BUCKETS.includes(w.bucket as Bucket) && w.bucket !== 'auto') out.bucket = w.bucket as Bucket
  if (typeof w.limit === 'number') out.limit = numIn(w.limit, 1, 50, 8)
  if (w.list === 'recent' || w.list === 'best' || w.list === 'worst') out.list = w.list
  const text = str(w.text, 4000)
  if (text) out.text = text
  const filter = cleanTradeFilter(w.filter)
  if (Object.keys(filter).length) out.filter = filter
  if (w.period && typeof w.period === 'object') out.period = cleanPeriod(w.period)
  return out
}

export function cleanBoard(raw: unknown): Board | null {
  const b = (raw ?? {}) as Record<string, unknown>
  if (!b || typeof b !== 'object' || !Array.isArray(b.widgets)) return null
  const filter = cleanTradeFilter(b.filter)
  delete filter.accounts
  return {
    id: str(b.id, 40) || newId(),
    name: str(b.name, 60).trim() || 'Board',
    period: cleanPeriod(b.period),
    ...(b.testPeriod ? { testPeriod: cleanPeriod(b.testPeriod) } : {}),
    accounts: strs(b.accounts) ?? [],
    filter,
    widgets: b.widgets.slice(0, 60).map(cleanWidget).filter((w): w is WidgetDef => !!w),
  }
}

// ---------- хранение ----------

const plain = () => JSON.parse(JSON.stringify({ list: boards.list, active: boards.active })) as { list: Board[]; active: string }

let saveTimer = 0
function changed() {
  clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    kvSet('boards', plain())
    state.rev++
  }, 300)
}

export async function initBoards() {
  const saved = await kvGet<{ list?: unknown[]; active?: string }>('boards')
  const list = (saved?.list ?? []).map(cleanBoard).filter((b): b is Board => !!b)
  boards.list = list.length ? list : [fromTemplate('overview')]
  boards.active = boards.list.some((b) => b.id === saved?.active) ? saved!.active! : boards.list[0].id
  boards.loaded = true
  watch(() => [boards.list, boards.active], changed, { deep: true })
  registerUserDoc('boards', {
    get: () => (boards.loaded ? plain().list : undefined),
    set(v) {
      if (!Array.isArray(v)) return
      const next = v.map(cleanBoard).filter((b): b is Board => !!b)
      if (!next.length) return
      boards.list = next
      if (!next.some((b) => b.id === boards.active)) boards.active = next[0].id
    },
  })
}

// ---------- действия ----------

export function fromTemplate(id: string, name?: string): Board {
  const tpl = TEMPLATES.find((x) => x.id === id) ?? TEMPLATES[0]
  return { id: newId(), name: name?.trim() || tpl.name(), period: { id: '30d' }, accounts: [], filter: {}, widgets: tpl.widgets() }
}

export function addBoard(templateId: string, name?: string): Board {
  const b = fromTemplate(templateId, name)
  boards.list.push(b)
  boards.active = b.id
  return b
}

export function duplicateBoard(id: string, name: string) {
  const src = boards.list.find((b) => b.id === id)
  if (!src) return
  const copy = cleanBoard(JSON.parse(JSON.stringify(src)))!
  copy.id = newId()
  copy.name = name
  copy.widgets.forEach((w) => (w.id = newId()))
  boards.list.splice(boards.list.indexOf(src) + 1, 0, copy)
  boards.active = copy.id
}

export function removeBoard(id: string) {
  if (boards.list.length <= 1) return
  boards.list = boards.list.filter((b) => b.id !== id)
  if (boards.active === id) boards.active = boards.list[0].id
}

export function addWidget(def: WidgetDef) {
  activeBoard()?.widgets.push(def)
}

export function removeWidget(id: string) {
  const b = activeBoard()
  if (b) b.widgets = b.widgets.filter((w) => w.id !== id)
}

/** Переставляет виджет на место другого */
export function moveWidget(id: string, beforeId: string | null) {
  const b = activeBoard()
  if (!b || id === beforeId) return
  const from = b.widgets.findIndex((w) => w.id === id)
  if (from < 0) return
  const [w] = b.widgets.splice(from, 1)
  const to = beforeId ? b.widgets.findIndex((x) => x.id === beforeId) : -1
  b.widgets.splice(to < 0 ? b.widgets.length : to, 0, w)
}

/** Доска текстом — чтобы поделиться ею или перенести */
export function exportBoard(id: string): string {
  const b = boards.list.find((x) => x.id === id)
  if (!b) return ''
  const { accounts: _a, ...rest } = JSON.parse(JSON.stringify(b)) as Board
  return JSON.stringify({ tvxJournalBoard: 1, ...rest })
}

export function importBoard(text: string): Board | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || (raw as { tvxJournalBoard?: number }).tvxJournalBoard !== 1) return null
  const b = cleanBoard(raw)
  if (!b) return null
  b.id = newId()
  b.accounts = []
  b.widgets.forEach((w) => (w.id = newId()))
  boards.list.push(b)
  boards.active = b.id
  return b
}
