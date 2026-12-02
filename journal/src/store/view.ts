import { computed, reactive } from 'vue'
import { formatSetup } from '../../../src/lib/setup'
import { matchTrades, periodRange, previousRange, type Period, type PeriodId, type Range, type TradeFilter } from '../core/filters'
import type { Ctx } from '../core/metrics'
import { balanceBack } from '../core/risk'
import type { Trade } from '../core/types'
import type { LabelCtx, WidgetDef } from '../lib/catalog'
import { t } from '../lib/i18n'
import type { Board } from './boards'
import { settings } from './extras'
import { tests } from '../../../src/stores/tests'
import { marks, prefs, snapshots, state, trades, tzMin } from './journal'
import { entryIdOf, isTest } from './testbooks'

/** Что сейчас на экране: раздел, отбор сделок, открытая сделка */
export type Tab = 'board' | 'trades' | 'journal' | 'risk' | 'tests' | 'notes' | 'accounts'

export const ui = reactive({
  tab: 'board' as Tab,
  /** отбор в списке сделок (помимо периода и счетов) */
  filter: {} as TradeFilter,
  /** идентификатор сделки, открытой в боковой панели */
  open: '',
  syncOpen: false,
  syncCode: '',
  /** «сейчас» для границ периода; обновляется при возврате на вкладку */
  now: Date.now(),
})

export const PERIODS: { id: PeriodId; label: () => string }[] = [
  { id: 'today', label: () => t('Сегодня') },
  { id: 'yesterday', label: () => t('Вчера') },
  { id: 'week', label: () => t('Эта неделя') },
  { id: '7d', label: () => t('7 дней') },
  { id: 'month', label: () => t('Этот месяц') },
  { id: '30d', label: () => t('30 дней') },
  { id: '90d', label: () => t('90 дней') },
  { id: 'ytd', label: () => t('С начала года') },
  { id: '365d', label: () => t('Год') },
  { id: 'all', label: () => t('Всё время') },
]

export const periodLabel = (p: Period): string => {
  if (p.id !== 'custom') return PERIODS.find((x) => x.id === p.id)?.label() ?? ''
  const d = (ms?: number) => (ms != null ? new Date(ms).toLocaleDateString() : '…')
  return `${d(p.from)} – ${d(p.to)}`
}

export const rangeOf = (p: Period): Range => periodRange(p, ui.now, tzMin, settings.weekStart)

/**
 * С чем работаем, когда ничего не выбрано: все настоящие счета. Журналы тестов в общий итог сами
 * не подмешиваются — их выбирают явно; если настоящих счетов нет, показываются тесты.
 */
export function defaultAccounts(): string[] {
  const real = state.accounts.filter((a) => !a.test)
  return (real.length ? real : state.accounts).map((a) => a.id)
}

/** Счета и журналы тестов, которые показываются: выбранные (из тех, что есть) или набор по умолчанию */
export function pickAccounts(selected: string[]): string[] {
  const have = selected.filter((id) => state.accounts.some((a) => a.id === id))
  return have.length ? have : defaultAccounts()
}

/** Отмечает или снимает источник; набор, совпавший с набором по умолчанию, хранится пустым */
export function toggleAccount(selected: string[], id: string): string[] {
  const set = new Set(pickAccounts(selected))
  if (set.has(id)) set.delete(id)
  else set.add(id)
  const def = defaultAccounts()
  return !set.size || (set.size === def.length && def.every((x) => set.has(x))) ? [] : state.accounts.map((a) => a.id).filter((x) => set.has(x))
}

export const tradesOf = (accounts: string[]): Trade[] => accounts.flatMap((id) => trades[id] ?? [])

export const accountOf = (id: string) => state.accounts.find((a) => a.id === id)
export const accountName = (id: string) => accountOf(id)?.label ?? id

/** Средства на счетах сейчас (по последним снимкам) */
export const equityOf = (accounts: string[]) => accounts.reduce((sum, id) => sum + (snapshots[id]?.equity ?? 0), 0)

export const labelCtx = (bucket?: LabelCtx['bucket']): LabelCtx => ({ weekStart: settings.weekStart, tzMin, bucket, accountName })

// ---------- список сделок и журнал: общий период и счета ----------

export const shownAccounts = computed(() => pickAccounts(prefs.accounts))
export const allTrades = computed<Trade[]>(() => tradesOf(shownAccounts.value))
export const listRange = computed(() => rangeOf(prefs.range))

/** Сделки для списка: период, счета и условия отбора */
export const listTrades = computed(() => matchTrades(allTrades.value, { ...ui.filter, ...listRange.value }, marks, tzMin))

// ---------- доска ----------

export interface BoardData {
  accounts: string[]
  range: Range
  /** сделки доски: период, счета и её условия отбора */
  trades: Trade[]
  /** все сделки счетов доски — для виджетов со своим периодом */
  pool: Trade[]
  /** сделки предыдущего такого же периода — для сравнения */
  prev: Trade[] | null
  ctx: Ctx
  prevCtx: Ctx
  /** средства на момент времени, восстановленные от нынешних */
  balanceAt(ms: number): number
  equity: number
}

export function boardData(b: Board): BoardData {
  // у доски без своего выбора — общий выбор источников из шапки
  const accounts = b.accounts.length ? pickAccounts(b.accounts) : shownAccounts.value
  const pool = tradesOf(accounts)
  const range = rangeOf(b.period)
  const equity = equityOf(accounts)
  const balanceAt = balanceBack(pool, equity)
  const list = matchTrades(pool, { ...b.filter, ...range }, marks, tzMin)
  const prevRange = previousRange(range, ui.now)
  const prev = prevRange ? matchTrades(pool, { ...b.filter, ...prevRange }, marks, tzMin) : null
  const startOf = (r: Range, of: Trade[]) => r.from ?? of.reduce((m, x) => Math.min(m, x.close || Infinity), Infinity)
  const at = (r: Range, of: Trade[]) => {
    const s = startOf(r, of)
    return isFinite(s) ? balanceAt(s) : equity
  }
  return { accounts, range, trades: list, pool, prev, ctx: { balance: at(range, list) }, prevCtx: { balance: prevRange ? at(prevRange, prev ?? []) : 0 }, balanceAt, equity }
}

/** Сделки и границы для одного виджета: у него могут быть свой период и свои условия */
export function widgetData(d: BoardData, b: Board, w: WidgetDef): { trades: Trade[]; prev: Trade[] | null; range: Range; ctx: Ctx; prevCtx: Ctx } {
  if (!w.period && !w.filter) return { trades: d.trades, prev: d.prev, range: d.range, ctx: d.ctx, prevCtx: d.prevCtx }
  const range = w.period ? rangeOf(w.period) : d.range
  const f: TradeFilter = { ...b.filter, ...(w.filter ?? {}) }
  const list = matchTrades(d.pool, { ...f, ...range }, marks, tzMin)
  const prevRange = previousRange(range, ui.now)
  const prev = prevRange ? matchTrades(d.pool, { ...f, ...prevRange }, marks, tzMin) : null
  const bal = (r: Range | null) => (r?.from != null ? d.balanceAt(r.from) : d.equity)
  return { trades: list, prev, range, ctx: { balance: w.period ? bal(range) : d.ctx.balance }, prevCtx: { balance: bal(prevRange) } }
}

// ---------- связь с tvx ----------

/** Ссылка, открывающая сделку на графике tvx: монета, биржа, сторона и день входа */
export function tvxLink(tr: Trade): string {
  const d = new Date(tr.open)
  const entry = isTest(tr.acct) ? tests.entries.find((e) => e.id === entryIdOf(tr.id)) : undefined
  const setup = formatSetup({
    date: { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() },
    exchange: entry?.ex ?? accountOf(tr.acct)?.exchange,
    market: entry?.mk ?? 'futures',
    symbol: tr.sym,
    side: tr.side > 0 ? 'long' : 'short',
  })
  // j — сама сделка: терминал откроет её день в панели «Журнал» и покажет позицию на графике
  return new URL('../', new URL('./', location.href)).href + '?q=' + encodeURIComponent(setup) + '&j=' + encodeURIComponent(tr.id)
}

/** Адрес самого tvx — журнал лежит в его подпапке */
export const tvxHome = () => new URL('../', new URL('./', location.href)).href
