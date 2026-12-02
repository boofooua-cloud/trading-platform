import { symbolKey, type SymbolRef } from '../types'
import { app, activeIndex, paneCount, sanitizeLayout, sanitizePane, toast } from '../stores/app'
import { checkpoint, drawings, selection, type Drawing, type Pt } from '../stores/drawings'
import { forceView, type ChartView } from '../stores/views'
import { getTf } from '../lib/timeframes'
import { embedded } from '../lib/embed'
import { fmtPrice } from '../lib/format'
import { drawingVisible, planOk, type Scene, type ScenePane, type TestPos, type TradeView, type ViewBox } from '../lib/scene'
import { t } from '../lib/i18n'
import { chartAt } from './registry'
import { isPosition } from './drawings'
import { evaluatePosition } from './position'
import { composeAll } from './snapshot'

/** Сцены: снять то, что сейчас на экране, и открыть сохранённое так же (см. lib/scene.ts) */

const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v))

/** Окна раскладки с тем, что в них видно; у окна, где свечи ещё не загружены, box — null */
function panes() {
  const out: { key: string; ref: SymbolRef; box: ViewBox | null; chart: ReturnType<typeof chartAt> }[] = []
  for (let i = 0; i < paneCount.value; i++) {
    const chart = chartAt(i)
    out.push({ key: symbolKey(app.panes[i].symbol), ref: app.panes[i].symbol, box: chart?.visibleBox() ?? null, chart })
  }
  return out
}

/** Рисунки монеты, которые видны хотя бы в одном её окне */
function visibleDrawings(key: string, list: Drawing[], all: ReturnType<typeof panes>): Drawing[] {
  const boxes = all.filter((p) => p.key === key && p.box).map((p) => p.box!)
  // окно ещё грузится — судить не по чему, берём всё
  if (!boxes.length) return list
  return list.filter((d) => boxes.some((b) => drawingVisible(d, b)))
}

/** Снимает сцену: раскладка, окна с их местом и масштабом и рисунки, которые видны на экране */
export function captureScene(): Scene {
  const all = panes()
  const scenePanes: ScenePane[] = []
  const draw: Record<string, Drawing[]> = {}
  all.forEach((p, i) => {
    scenePanes.push({ ...plain(app.panes[i]), view: p.chart?.currentView() ?? null })
    if (draw[p.key] || !drawings[p.key]?.length) return
    const seen = visibleDrawings(p.key, drawings[p.key], all)
    if (seen.length) draw[p.key] = plain(seen)
  })
  return { v: 1, layout: plain(app.layout), panes: scenePanes, active: activeIndex.value, sync: { ...app.sync }, drawings: draw }
}

/**
 * Позиции для записи: все, что видны на экране хотя бы частью, — от ранней к поздней. Итог каждой
 * считается по свечам окна с самым мелким интервалом, где её монета загружена от входа.
 */
export function scenePositions(): TestPos[] {
  const all = panes()
  const out: TestPos[] = []
  const done = new Set<string>()
  for (const p of all) {
    if (done.has(p.key)) continue
    done.add(p.key)
    for (const d of visibleDrawings(p.key, drawings[p.key] ?? [], all)) {
      if (!isPosition(d.type) || d.pts.length < 3) continue
      const pos: TestPos = { id: d.id, ref: { ...p.ref }, side: d.type as 'long' | 'short', entry: d.pts[0].p, target: d.pts[1].p, stop: d.pts[2].p, t: d.pts[0].t, t2: d.pts[1].t }
      let chart: ReturnType<typeof chartAt>
      for (const x of all) if (x.key === p.key && x.chart?.bars.length && x.chart.bars[0].time <= pos.t && (!chart || x.chart.tf.sec < chart.tf.sec)) chart = x.chart
      if (chart) {
        const st = evaluatePosition(d, chart.bars)
        pos.status = st.status
        pos.r = +st.r.toFixed(2)
        pos.ft = st.fillTime
        pos.xt = st.exitTime
        pos.xp = st.exitPrice
      }
      out.push(pos)
    }
  }
  return out.sort((a, b) => a.t - b.t)
}

/** Миниатюра для списка журнала: снимок всех окон, уменьшенный до ширины w */
export function sceneShot(w = 640): string | null {
  try {
    const full = composeAll()
    if (!full || !full.width) return null
    const k = Math.min(1, w / full.width)
    const out = document.createElement('canvas')
    out.width = Math.round(full.width * k)
    out.height = Math.round(full.height * k)
    const ctx = out.getContext('2d')
    if (!ctx) return null
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(full, 0, 0, out.width, out.height)
    return out.toDataURL('image/jpeg', 0.8)
  } catch {
    return null
  }
}

const okPt = (p: Pt) => p && isFinite(p.t) && isFinite(p.p)
const okDrawing = (d: Drawing) => d && typeof d.id === 'string' && typeof d.type === 'string' && Array.isArray(d.pts) && d.pts.every(okPt)

function cleanView(v: ChartView | null | undefined): ChartView | null {
  if (!v || !(v.spacing > 0) || !isFinite(v.center)) return null
  const price = v.price && isFinite(v.price.from) && v.price.to > v.price.from ? { from: v.price.from, to: v.price.to } : null
  return { spacing: Math.min(60, Math.max(0.5, v.spacing)), realtime: false, offset: 0, center: v.center, price, at: Date.now() }
}

/** Ставит окно i в заданный вид: сразу, если свечи этой монеты уже на месте, иначе — после загрузки */
function placeView(i: number, view: ChartView | null) {
  if (!view) return
  forceView(i, view)
  // монета или интервал только что сменились — график перезагрузится и возьмёт вид сам
  queueMicrotask(() => chartAt(i)?.showView())
}

/**
 * Открывает сцену. Во встроенном окне рисунки монет заменяются рисунками сцены целиком (там ничего
 * не сохраняется); в обычном терминале рисунки сцены добавляются к имеющимся, а совпадающие
 * (те же, что были при сохранении) возвращаются в сохранённое состояние.
 */
export function applyScene(raw: Scene): boolean {
  if (!raw || !Array.isArray(raw.panes) || !raw.panes.length) return false
  const layout = sanitizeLayout(raw.layout)
  const n = layout.groups.reduce((a, b) => a + b, 0)
  if (!embedded) checkpoint()
  for (const [key, list] of Object.entries(raw.drawings ?? {})) {
    if (!Array.isArray(list)) continue
    const clean = plain(list.filter(okDrawing))
    if (embedded || !drawings[key]) drawings[key] = clean
    else {
      const cur = drawings[key]
      for (const d of clean) {
        const at = cur.findIndex((x) => x.id === d.id)
        if (at >= 0) cur.splice(at, 1, d)
        else cur.push(d)
      }
    }
  }
  app.maximized = false
  app.layout = layout
  if (raw.sync) app.sync = { symbol: raw.sync.symbol !== false, interval: raw.sync.interval === true, crosshair: raw.sync.crosshair !== false, time: raw.sync.time === true }
  for (let i = 0; i < n; i++) {
    const src = raw.panes[i] ?? raw.panes[raw.panes.length - 1]
    Object.assign(app.panes[i], sanitizePane(src, i))
    placeView(i, cleanView(src.view))
  }
  app.active = Math.min(n - 1, Math.max(0, raw.active | 0))
  app.templateId = null
  selection.value = null
  app.mobileTab = 'chart'
  return true
}

// ---------- сделка из журнала ----------

const UP = '#1fb28a'
const DOWN = '#f0566b'

/**
 * Показывает сделку из журнала: монета во всех окнах, графики — у времени сделки, на них вход и выход,
 * а если в журнале записаны стоп и тейк — позиция целиком. Рисунки сделки временные: работает только
 * во встроенном окне, где ничего не сохраняется.
 */
export function applyTradeView(tr: TradeView) {
  const ref: SymbolRef = { exchange: tr.exchange, market: 'futures', symbol: tr.symbol }
  const key = symbolKey(ref)
  const t0 = Math.floor(tr.open / 1000)
  const t1 = Math.max(t0 + 60, Math.floor((tr.close ?? Date.now()) / 1000))
  const long = tr.side === 'long'
  const price = (v: number) => fmtPrice(v, Math.max(2, Math.min(8, (String(tr.entry).split('.')[1] ?? '').length)))
  const mine: Drawing[] = []
  const add = (d: Omit<Drawing, 'id'>) => mine.push({ id: 'jt-' + mine.length, ...d })
  const label = (at: Pt, text: string, color: string) => add({ type: 'text', pts: [at], color, text, size: 12, bg: true })

  if (planOk(tr)) {
    add({ type: tr.side, color: '#4c8dff', pts: [{ t: t0, p: tr.entry }, { t: t1, p: tr.take! }, { t: t0, p: tr.stop! }] })
  } else {
    if (tr.stop) {
      add({ type: 'trend', color: DOWN, width: 1, dash: 'dashed', pts: [{ t: t0, p: tr.stop }, { t: t1, p: tr.stop }] })
      label({ t: t1, p: tr.stop }, t('Стоп {price}', { price: price(tr.stop) }), DOWN)
    }
    if (tr.take) {
      add({ type: 'trend', color: UP, width: 1, dash: 'dashed', pts: [{ t: t0, p: tr.take }, { t: t1, p: tr.take }] })
      label({ t: t1, p: tr.take }, t('Тейк {price}', { price: price(tr.take) }), UP)
    }
  }
  const won = tr.pnl !== undefined ? tr.pnl >= 0 : tr.exit ? (long ? tr.exit >= tr.entry : tr.exit <= tr.entry) : true
  const color = won ? UP : DOWN
  if (tr.exit && tr.close) add({ type: 'trend', color, width: 2, pts: [{ t: t0, p: tr.entry }, { t: t1, p: tr.exit }] })
  else add({ type: 'trend', color: '#4c8dff', width: 1, dash: 'dashed', pts: [{ t: t0, p: tr.entry }, { t: t1, p: tr.entry }] })
  label({ t: t0, p: tr.entry }, (long ? t('Вход в лонг {price}', { price: price(tr.entry) }) : t('Вход в шорт {price}', { price: price(tr.entry) })), '#4c8dff')
  if (tr.exit && tr.close) {
    const money = tr.pnl !== undefined ? ` · ${tr.pnl >= 0 ? '+' : '−'}${Math.abs(tr.pnl).toFixed(2)} USD` : ''
    label({ t: t1, p: tr.exit }, t('Выход {price}', { price: price(tr.exit) }) + money, color)
  }

  const own = (drawings[key] ?? []).filter((d) => !d.id.startsWith('jt-'))
  drawings[key] = [...own, ...mine]
  const include = [tr.entry, tr.exit, tr.stop, tr.take].filter((v): v is number => !!v)
  const n = paneCount.value
  for (let i = 0; i < n; i++) {
    app.panes[i].symbol = { ...ref }
    // сделка занимает около трети ширины окна: видно, что было до входа и после выхода
    const bars = Math.max(1, (t1 - t0) / getTf(app.panes[i].tf).sec)
    placeView(i, { spacing: Math.min(9, Math.max(2.5, 420 / bars)), realtime: false, offset: 0, center: (t0 + t1) / 2, price: null, at: Date.now(), include })
  }
  selection.value = null
  app.mobileTab = 'chart'
  if (!embedded) toast(t('Сделка {symbol} показана на графике', { symbol: tr.symbol }))
}
