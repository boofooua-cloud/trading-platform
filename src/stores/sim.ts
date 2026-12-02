import { reactive, ref, shallowReactive } from 'vue'
import { klinesRange } from '../lib/klines'
import { crossTime, priceAt } from '../lib/replay'
import { getTf } from '../lib/timeframes'
import { fmtPrice, precisionOf } from '../lib/format'
import { t } from '../lib/i18n'
import { symbolKey, type Bar, type SymbolRef } from '../types'
import { activePane, toast } from './app'
import type { PriceAlert } from './alerts'

/**
 * Симулятор дня. Часы симуляции одни на всё приложение: все окна графиков и список дня показывают
 * рынок на один и тот же момент. Свечи любого интервала собираются из минутных (lib/replay.ts),
 * минутки каждой монеты загружаются один раз на день.
 *
 * Скорость задаётся от дня: «день за 60 минут» — сутки рынка проходят за час. Второй режим —
 * по свечам интервала активного окна: шаг — одна свеча.
 */
export const DAY_SPEEDS = [15, 30, 45, 60, 90, 120, 240]
export const BAR_SPEEDS = [1, 2, 4, 8]

export const sim = reactive({
  on: false,
  playing: false,
  /** день симуляции, «2026-11-29», и его границы, сек UTC */
  day: '',
  start: 0,
  end: 0,
  /** с какого момента загружены минутки: начало суток UTC, в которые попадает начало дня */
  from: 0,
  /** day — скорость от дня; bars — по свечам интервала активного окна */
  mode: 'day' as 'day' | 'bars',
  /** за сколько минут проходит день */
  dayMin: 60,
  /** свечей в секунду в режиме bars */
  bps: 2,
  /** оповещение, остановившее симуляцию, — подсвечивается в списке дня, пока его не закроют */
  fired: null as PriceAlert | null,
})

/** Момент симуляции, сек UTC. Обновляется несколько раз в секунду — чаще графикам незачем */
export const simNow = ref(0)
/** Минутные свечи монет за день симуляции: ключ инструмента → свечи */
export const m1 = shallowReactive<Record<string, Bar[]>>({})
/** сколько монет сейчас загружается и сколько не удалось загрузить */
export const simLoad = reactive({ busy: 0, failed: [] as string[] })

/** Оповещения симуляции: живут только в ней, на сервер уведомлений и другие устройства не уходят */
export const simAlerts = reactive<PriceAlert[]>([])

const pending = new Map<string, Promise<void>>()
let session = 0

/** Загружает минутки монеты на день симуляции (один раз) */
export function ensureM1(ref: SymbolRef): Promise<void> {
  const key = symbolKey(ref)
  if (!sim.on || m1[key]) return Promise.resolve()
  let p = pending.get(key)
  if (p) return p
  const mine = session
  simLoad.busy++
  p = klinesRange(ref.exchange, ref.market, ref.symbol, '1m', sim.from, sim.end)
    .then((bars) => {
      if (mine === session) m1[key] = bars
    })
    .catch(() => {
      if (mine === session && !simLoad.failed.includes(ref.symbol)) simLoad.failed.push(ref.symbol)
    })
    .finally(() => {
      simLoad.busy = Math.max(0, simLoad.busy - 1)
      if (pending.get(key) === p) pending.delete(key)
    })
  pending.set(key, p)
  return p
}

/** Цена монеты в момент симуляции; null — минутки ещё не загружены */
export const simPrice = (ref: SymbolRef): number | null => {
  const bars = m1[symbolKey(ref)]
  return bars ? priceAt(bars, simNow.value) : null
}

/** Включает симуляцию дня: часы встают на его начало */
export function startSim(day: string, start: number, end: number) {
  stopLoop()
  session++
  for (const k of Object.keys(m1)) delete m1[k]
  pending.clear()
  simLoad.busy = 0
  simLoad.failed = []
  simAlerts.splice(0, simAlerts.length)
  // день, который ещё идёт, проигрывается до текущего момента
  const now = Math.floor(Date.now() / 1000 / 60) * 60
  Object.assign(sim, { on: true, playing: false, day, start, end: Math.min(end, now), from: Math.floor(start / 86_400) * 86_400, fired: null })
  simNow.value = start
}

export function stopSim() {
  stopLoop()
  session++
  sim.on = false
  sim.playing = false
  sim.fired = null
  simAlerts.splice(0, simAlerts.length)
  for (const k of Object.keys(m1)) delete m1[k]
}

// ---------- ход времени ----------

let raf = 0
let lastFrame = 0
let lastShown = 0
/** точные часы; simNow догоняет их несколько раз в секунду */
let clock = 0
let barAcc = 0

/** сколько секунд рынка проходит за секунду настоящего времени */
export const speedOf = () => 86_400 / (sim.dayMin * 60)
/** длина свечи активного окна, сек — шаг режима «по свечам» (не длиннее дня) */
const stepSec = () => Math.min(86_400, Math.max(60, getTf(activePane.value.tf).sec))

function frame(ts: number) {
  raf = 0
  if (!sim.playing) return
  const dt = Math.min(0.5, (ts - lastFrame) / 1000)
  lastFrame = ts
  let next = clock
  if (sim.mode === 'day') next += dt * speedOf()
  else {
    barAcc += dt * sim.bps
    const n = Math.floor(barAcc)
    if (n > 0) {
      barAcc -= n
      const s = stepSec()
      next = (Math.floor(clock / s) + n) * s
    }
  }
  // в режиме «от дня» графики обновляются не чаще ~8 раз в секунду
  if (next !== clock && (sim.mode === 'bars' || ts - lastShown >= 120 || next >= sim.end)) {
    lastShown = ts
    advance(next)
  } else if (sim.mode === 'day') clock = next
  if (sim.playing) raf = requestAnimationFrame(frame)
}

function stopLoop() {
  cancelAnimationFrame(raf)
  raf = 0
}

/** Двигает часы вперёд до момента to, по пути проверяя оповещения */
function advance(to: number) {
  const from = simNow.value
  let now = Math.min(to, sim.end)
  for (const a of simAlerts) {
    if (!a.active) continue
    const bars = m1[symbolKey(a.ref)]
    const hit = bars && crossTime(bars, from, now, a.price, a.dir)
    if (!hit) continue
    now = Math.min(now, Math.max(from, hit.t))
    fire(a, hit.price, now)
    break
  }
  clock = now
  simNow.value = now
  if (now >= sim.end && sim.playing) {
    sim.playing = false
    toast(t('Симуляция: день закончился'))
  }
}

function fire(a: PriceAlert, price: number, at: number) {
  a.active = false
  a.triggeredAt = at * 1000
  a.triggeredPrice = price
  sim.playing = false
  sim.fired = a
  const p = precisionOf(symbolKey(a.ref), a.price)
  toast(t('Симуляция остановлена: {symbol} дошёл до {price}', { symbol: a.ref.symbol, price: fmtPrice(a.price, p) }), 'alert', 8000)
  onFire?.(a)
}
/** звук срабатывания задаёт хранилище оповещений (чтобы не зависеть от него здесь) */
let onFire: ((a: PriceAlert) => void) | null = null
export const setSimFire = (fn: (a: PriceAlert) => void) => (onFire = fn)

export function play() {
  if (!sim.on || sim.playing) return
  if (simNow.value >= sim.end) seek(sim.start)
  sim.fired = null
  sim.playing = true
  clock = simNow.value
  barAcc = 0
  lastFrame = performance.now()
  lastShown = 0
  raf = requestAnimationFrame(frame)
}
export function pause() {
  sim.playing = false
  stopLoop()
}
export const togglePlay = () => (sim.playing ? pause() : play())

/** Шаг на n свечей интервала активного окна (вперёд) */
export function stepBars(n = 1) {
  if (!sim.on) return
  pause()
  sim.fired = null
  const s = stepSec()
  advance((Math.floor(simNow.value / s) + n) * s)
}

/** Переводит часы на момент t: назад — без проверки оповещений */
export function seek(t: number) {
  if (!sim.on) return
  const to = Math.min(sim.end, Math.max(sim.start, t))
  sim.fired = null
  if (to > simNow.value) advance(to)
  else {
    clock = to
    simNow.value = to
  }
}

// ---------- оповещения симуляции ----------

export function addSimAlert(ref: SymbolRef, price: number, lastPrice: number): PriceAlert {
  const last = simPrice(ref) ?? lastPrice
  simAlerts.unshift({
    id: Math.random().toString(36).slice(2, 10),
    ref: { exchange: ref.exchange, market: ref.market, symbol: ref.symbol },
    price,
    dir: price >= last ? 'up' : 'down',
    active: true,
    createdAt: Date.now(),
  })
  void ensureM1(ref)
  return simAlerts[0]
}

export function removeSimAlert(id: string): boolean {
  const i = simAlerts.findIndex((a) => a.id === id)
  if (i < 0) return false
  if (sim.fired?.id === id) sim.fired = null
  simAlerts.splice(i, 1)
  return true
}
