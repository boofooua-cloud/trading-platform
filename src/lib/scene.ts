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

/** Позиция записи журнала тестов: то, что нарисовано инструментом «Лонг» или «Шорт» и видно на экране */
export interface TestPos {
  /** идентификатор рисунка: по нему позиция записи остаётся той же при обновлении */
  id: string
  ref: SymbolRef
  side: 'long' | 'short'
  entry: number
  stop: number
  target: number
  /** время входа и правый край позиции, с */
  t: number
  t2: number
  /** чем закончилась по свечам на момент сохранения */
  status?: 'pending' | 'open' | 'tp' | 'sl' | 'closed' | 'missed'
  /** результат в R — в рисках: сколько расстояний «вход — стоп» прошла цена */
  r?: number
  /** свеча, на которой исполнился вход, и где сделка закрылась (или где она сейчас), с */
  ft?: number
  xt?: number
  /** цена закрытия */
  xp?: number
}

/** Запись журнала тестов: сохранённые графики и все позиции, которые были видны на экране */
export interface TestEntry {
  id: string
  /** когда сохранена, мс */
  at: number
  title: string
  text: string
  tags: string[]
  /** монета активного окна */
  ref: SymbolRef
  /** журнал тестов, в котором ведутся позиции записи (src/lib/tests.ts); нет — журнал по умолчанию */
  book?: string
  list: TestPos[]
  scene: Scene
}

/** Отношение прибыли к риску */
export const rrOf = (p: Pick<TestPos, 'entry' | 'stop' | 'target'>): number => {
  const risk = Math.abs(p.entry - p.stop)
  return risk ? Math.abs(p.target - p.entry) / risk : 0
}

/** У позиции есть итог: закрыта по тейку, стопу или по времени */
export const posDone = (p: TestPos) => p.status === 'tp' || p.status === 'sl' || p.status === 'closed'
/** Позиция была сделкой: вход исполнился */
export const posFilled = (p: TestPos) => posDone(p) || p.status === 'open'

/** Что видно в окне графика: границы по времени (с) и цене */
export interface ViewBox {
  t1: number
  t2: number
  p1: number
  p2: number
}

/**
 * Виден ли рисунок в окне хотя бы частью. В запись журнала тестов попадает только то, что на экране:
 * позиции и уровни, оставшиеся за его краем, в неё не идут.
 */
export function drawingVisible(d: Drawing, box: ViewBox): boolean {
  // закреплённый на экране текст и рисунки в панелях индикаторов видны всегда
  if (d.pin || d.ind) return true
  if (!d.pts.length) return false
  const inT = (t: number) => t >= box.t1 && t <= box.t2
  const inP = (p: number) => p >= box.p1 && p <= box.p2
  if (d.type === 'hline') return inP(d.pts[0].p)
  if (d.type === 'hray') return inP(d.pts[0].p) && d.pts[0].t <= box.t2
  if (d.type === 'vline') return inT(d.pts[0].t)
  if (d.type === 'cross') return inT(d.pts[0].t) || inP(d.pts[0].p)
  const ts = d.pts.map((p) => p.t)
  const ps = d.pts.map((p) => p.p)
  // луч уходит вправо за вторую точку
  const tMax = d.type === 'ray' ? Infinity : Math.max(...ts)
  return Math.min(...ts) <= box.t2 && tMax >= box.t1 && Math.min(...ps) <= box.p2 && Math.max(...ps) >= box.p1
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
