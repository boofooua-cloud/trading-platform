import { computed, reactive } from 'vue'
import { formatSetup } from '../../../src/lib/setup'
import { encodeTrade, type TradeView } from '../../../src/lib/scene'
import { netOf, TESTS, type Account } from '../core/types'
import { matchTrades, periodRange, previousRange, type Period, type PeriodId, type Range, type TradeFilter } from '../core/filters'
import type { Ctx } from '../core/metrics'
import { balanceBack } from '../core/risk'
import type { Trade } from '../core/types'
import type { LabelCtx, WidgetDef } from '../lib/catalog'
import { t } from '../lib/i18n'
import type { Board } from './boards'
import { settings } from './extras'
import { marks, notes, prefs, snapshots, state, trades, tzMin } from './journal'

/** Что сейчас на экране: раздел, отбор сделок, открытая сделка */
export type Tab = 'board' | 'trades' | 'journal' | 'risk' | 'notes' | 'tests' | 'accounts'

export const ui = reactive({
  tab: 'board' as Tab,
  /** отбор в списке сделок (помимо периода и счетов) */
  filter: {} as TradeFilter,
  /** идентификатор сделки, открытой в боковой панели */
  open: '',
  syncOpen: false,
  syncCode: '',
  /** график tvx, открытый в окне поверх журнала: сделка или запись журнала тестов */
  chart: null as null | { title: string; hash: string; link: string },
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

/** Открыт журнал тестов: все разделы считают позиции с сохранённых графиков, результат — в R */
export const testMode = computed(() => prefs.tests)
/** В чём результат: доллары у сделок с биржи, риски у тестов */
export const unit = () => (prefs.tests ? 'R' : 'USD')

/** Период списка сделок, журнала и риска — свой у сделок с биржи и у тестов */
export const listPeriod = computed<Period>({
  get: () => (prefs.tests ? prefs.testRange : prefs.range),
  set: (p) => {
    if (prefs.tests) prefs.testRange = p
    else prefs.range = p
  },
})
/** Период доски — тоже свой для тестов (по умолчанию всё время: тесты делают на давней истории) */
export const boardPeriod = (b: Board): Period => (prefs.tests ? (b.testPeriod ?? { id: 'all' }) : b.period)
export function setBoardPeriod(b: Board, p: Period) {
  if (prefs.tests) b.testPeriod = p
  else b.period = p
}

export const rangeOf = (p: Period): Range => periodRange(p, ui.now, tzMin, settings.weekStart)

/** Счета, которые показываются: выбранные (из тех, что есть) или все */
export function pickAccounts(selected: string[]): string[] {
  if (prefs.tests) return [TESTS]
  const have = selected.filter((id) => state.accounts.some((a) => a.id === id))
  return have.length ? have : state.accounts.map((a) => a.id)
}

export const tradesOf = (accounts: string[]): Trade[] => accounts.flatMap((id) => trades[id] ?? [])

const TEST_ACCOUNT = (): Account => ({ id: TESTS, exchange: 'binance', label: t('Тесты'), hint: '', addedAt: 0 })
export const accountOf = (id: string) => (id === TESTS ? TEST_ACCOUNT() : state.accounts.find((a) => a.id === id))
export const accountName = (id: string) => accountOf(id)?.label ?? id

/** Средства на счетах сейчас (по последним снимкам) */
export const equityOf = (accounts: string[]) => accounts.reduce((sum, id) => sum + (snapshots[id]?.equity ?? 0), 0)

export const labelCtx = (bucket?: LabelCtx['bucket']): LabelCtx => ({ weekStart: settings.weekStart, tzMin, bucket, accountName })

// ---------- список сделок и журнал: общий период и счета ----------

export const shownAccounts = computed(() => pickAccounts(prefs.accounts))
export const allTrades = computed<Trade[]>(() => tradesOf(shownAccounts.value))
export const listRange = computed(() => rangeOf(listPeriod.value))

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
  const accounts = pickAccounts(b.accounts)
  const pool = tradesOf(accounts)
  const range = rangeOf(boardPeriod(b))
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
  const setup = formatSetup({
    date: { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() },
    exchange: accountOf(tr.acct)?.exchange,
    market: 'futures',
    symbol: tr.sym,
    side: tr.side > 0 ? 'long' : 'short',
  })
  return new URL('../', new URL('./', location.href)).href + '?q=' + encodeURIComponent(setup)
}

/** Адрес самого tvx — журнал лежит в его подпапке */
export const tvxHome = () => new URL('../', new URL('./', location.href)).href

/** Сделка для графика: вход и выход — с биржи, стоп и тейк — из плана, записанного в карточке сделки */
export function tradeView(tr: Trade): TradeView {
  const n = notes[tr.id]
  const v: TradeView = { symbol: tr.sym, exchange: accountOf(tr.acct)?.exchange ?? 'binance', side: tr.side > 0 ? 'long' : 'short', entry: tr.entry, open: tr.open }
  if (tr.exit) v.exit = tr.exit
  if (tr.close) {
    v.close = tr.close
    v.pnl = +netOf(tr).toFixed(2)
  }
  if (n?.sl) v.stop = n.sl
  if (n?.tp) v.take = n.tp
  return v
}

/** Открывает сделку на графике tvx в окне поверх журнала: вход, выход, стоп и тейк */
export function openTradeChart(tr: Trade) {
  // сделка журнала тестов — позиция с сохранённого графика: открываем сам график
  if (tr.acct === TESTS) return openTestChart(testEntryOf(tr.id), `${tr.sym} · ${tr.side > 0 ? 'Long' : 'Short'}`)
  ui.chart = { title: `${tr.sym} · ${tr.side > 0 ? 'Long' : 'Short'}`, hash: '#trade=' + encodeTrade(tradeView(tr)), link: tvxLink(tr) }
}

/** Запись журнала тестов, из которой взята сделка: «tests:<запись>-<позиция>» */
export const testEntryOf = (tradeId: string) => tradeId.slice(TESTS.length + 1).split('-')[0]

/** Открывает запись журнала тестов: графики встают так же, как при сохранении */
export function openTestChart(id: string, title: string) {
  ui.chart = { title, hash: '#test=' + id, link: tvxHome() + '#test=' + id }
}
