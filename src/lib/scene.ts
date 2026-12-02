import type { SymbolRef } from '../types'
import type { ChartView } from '../stores/views'
import type { Drawing } from '../stores/drawings'
import type { LayoutState, PaneState, SyncState } from '../stores/app'

/**
 * «Сцена» — всё, что нужно, чтобы открыть графики так же, как они стояли: раскладка окон, монета,
 * интервал и индикаторы каждого окна, место и масштаб каждого графика, рисунки (уровни, позиции,
 * тексты) показанных монет. Из сцен состоит журнал тестов: запись создаётся в терминале, хранится
 * в журнале сделок и открывается оттуда на графике. Здесь только типы и разбор — без хранилищ,
 * чтобы журнал мог пользоваться ими, не загружая терминал.
 */
export interface ScenePane extends PaneState {
  /** место графика: момент в центре, ширина свечи и вертикальный диапазон; null — как откроется */
  view: ChartView | null
}

export interface Scene {
  v: 1
  layout: LayoutState
  panes: ScenePane[]
  active: number
  sync: SyncState
  /** рисунки по ключу инструмента — только тех монет, что открыты в окнах */
  drawings: Record<string, Drawing[]>
}

/** Позиция записи журнала тестов: то, что нарисовано инструментом «Лонг» или «Шорт» */
export interface TestPos {
  side: 'long' | 'short'
  entry: number
  stop: number
  target: number
  /** время входа и правый край позиции, с */
  t: number
  t2: number
  /** чем закончилась по свечам на момент сохранения */
  status?: 'pending' | 'open' | 'tp' | 'sl' | 'closed' | 'missed'
  /** результат в R */
  r?: number
}

/** Запись журнала тестов */
export interface TestEntry {
  id: string
  /** когда сохранена, мс */
  at: number
  title: string
  text: string
  tags: string[]
  ref: SymbolRef
  pos?: TestPos
  scene: Scene
}

/** Отношение прибыли к риску */
export const rrOf = (p: TestPos): number => {
  const risk = Math.abs(p.entry - p.stop)
  return risk ? Math.abs(p.target - p.entry) / risk : 0
}

// ---------- сделка из журнала на графике ----------

/** Сделка, которую журнал просит показать: вход и выход — с биржи, стоп и тейк — если записаны */
export interface TradeView {
  symbol: string
  exchange: 'binance' | 'bybit'
  side: 'long' | 'short'
  entry: number
  /** время входа, мс */
  open: number
  exit?: number
  /** время выхода, мс */
  close?: number
  stop?: number
  take?: number
  /** итог сделки в долларах — для подписи у выхода */
  pnl?: number
}

const b64 = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64 = (s: string) => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))))
const num = (v: unknown): v is number => typeof v === 'number' && isFinite(v)
const pos = (v: unknown): v is number => num(v) && v > 0

export function encodeTrade(t: TradeView): string {
  return b64(JSON.stringify([t.symbol, t.exchange === 'bybit' ? 1 : 0, t.side === 'long' ? 1 : -1, t.entry, t.open, t.exit ?? 0, t.close ?? 0, t.stop ?? 0, t.take ?? 0, t.pnl ?? null]))
}

export function decodeTrade(code: string): TradeView | null {
  try {
    const a = JSON.parse(unb64(code))
    if (!Array.isArray(a) || typeof a[0] !== 'string' || !/^[A-Z0-9]{2,24}$/.test(a[0])) return null
    if (!pos(a[3]) || !pos(a[4])) return null
    const out: TradeView = { symbol: a[0], exchange: a[1] === 1 ? 'bybit' : 'binance', side: a[2] === -1 ? 'short' : 'long', entry: a[3], open: a[4] }
    if (pos(a[5])) out.exit = a[5]
    if (pos(a[6]) && a[6] >= a[4]) out.close = a[6]
    if (pos(a[7])) out.stop = a[7]
    if (pos(a[8])) out.take = a[8]
    if (num(a[9])) out.pnl = a[9]
    return out
  } catch {
    return null
  }
}

/** Стоп и тейк стоят по разные стороны от входа так, как положено стороне сделки */
export function planOk(t: Pick<TradeView, 'side' | 'entry' | 'stop' | 'take'>): boolean {
  if (!t.stop || !t.take) return false
  return t.side === 'long' ? t.stop < t.entry && t.take > t.entry : t.stop > t.entry && t.take < t.entry
}
