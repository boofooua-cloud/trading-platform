import { computed, reactive, watch } from 'vue'
import { symbolKey, type SymbolRef, type Ticker } from '../types'
import { load, persist } from '../lib/storage'
import { fmtPrice, precisionOf } from '../lib/format'
import { onTicker, watchTicker } from './tickers'
import { toast } from './app'
import { t } from '../lib/i18n'
import { learn } from './tips'
import { addSimAlert, removeSimAlert, setSimFire, sim, simAlerts, simPrice } from './sim'
import { embedded } from '../lib/embed'
import { armState, stepAlert, type AlertCond } from '../lib/alertRules'

export interface PriceAlert {
  id: string
  ref: SymbolRef
  price: number
  /** up — сработает, когда цена поднимется до уровня; down — когда опустится */
  dir: 'up' | 'down'
  active: boolean
  createdAt: number
  triggeredAt?: number
  /** цена в момент срабатывания */
  triggeredPrice?: number
  /** когда оповещение включили снова; нет — с момента создания. Для сервера уведомлений это «версия» */
  armedAt?: number
  /** сработавшее оповещение уже просмотрено */
  read?: boolean
  /** условие, как в TradingView: пересечение (по умолчанию), только вверх, только вниз, больше, меньше */
  cond?: AlertCond
  /** срабатывать каждый раз (не чаще раза в минуту): оповещение остаётся после срабатывания */
  repeat?: boolean
  /** цена ещё не побывала по ту сторону уровня (для пересечения в одну сторону) */
  wait?: boolean
  /** срок действия, мс */
  expiresAt?: number
  /** срок вышел, оповещение выключено */
  expired?: boolean
  /** название и сообщение — показываются при срабатывании и уходят в Telegram */
  name?: string
  message?: string
  /** false — без звука */
  sound?: boolean
  /** сколько раз сработало (у повторяющегося) */
  count?: number
}

/** Настройки оповещения, которые задаёт пользователь */
export interface AlertSettings {
  price: number
  cond: AlertCond
  repeat: boolean
  expiresAt?: number
  name?: string
  message?: string
  sound: boolean
}

/** С чем создаются оповещения «в один щелчок» (панель, меню графика): запоминается последний выбор */
export const alertDefaults = reactive<{ repeat: boolean }>({ repeat: load<{ repeat?: boolean }>('alertDefaults', {}).repeat === true })
persist('alertDefaults', alertDefaults, () => alertDefaults)

const cut = (s: string | undefined, n: number) => (s ?? '').trim().slice(0, n) || undefined

function applySettings(a: PriceAlert, s: AlertSettings, lastPrice: number) {
  a.price = s.price
  a.cond = s.cond === 'cross' ? undefined : s.cond
  a.repeat = s.repeat || undefined
  a.expiresAt = s.expiresAt && s.expiresAt > Date.now() ? s.expiresAt : undefined
  a.name = cut(s.name, 60)
  a.message = cut(s.message, 300)
  a.sound = s.sound ? undefined : false
  const st = armState(s.cond, s.price, lastPrice)
  a.dir = st.dir
  a.wait = st.wait
}

export const settingsOf = (a: PriceAlert): AlertSettings => ({
  price: a.price,
  cond: a.cond ?? 'cross',
  repeat: !!a.repeat,
  expiresAt: a.expiresAt,
  name: a.name,
  message: a.message,
  sound: a.sound !== false,
})

const clean = (list: unknown): PriceAlert[] => (Array.isArray(list) ? list.filter((a) => a && a.ref && a.ref.symbol && a.price > 0) : [])

export const alerts = reactive<PriceAlert[]>(clean(load<PriceAlert[]>('alerts', [])))
persist('alerts', alerts, () => alerts)

/**
 * Оповещения, с которыми сейчас работают: в симуляторе — её собственные (останавливают симуляцию
 * и никуда не отправляются), иначе обычные.
 */
export const shownAlerts = computed(() => (sim.on ? simAlerts : alerts))

export function addAlert(ref: SymbolRef, price: number, lastPrice: number, settings?: Partial<AlertSettings>): PriceAlert {
  if (sim.on) {
    learn('sim-alert')
    return addSimAlert(ref, price, lastPrice)
  }
  const a: PriceAlert = {
    id: Math.random().toString(36).slice(2, 10),
    ref: { exchange: ref.exchange, market: ref.market, symbol: ref.symbol },
    price,
    dir: 'up',
    active: true,
    createdAt: Date.now(),
  }
  applySettings(a, { cond: 'cross', repeat: alertDefaults.repeat, sound: true, ...settings, price }, lastPrice)
  alerts.unshift(a)
  requestNotifications()
  return alerts[0]
}

/** Меняет настройки оповещения; оно включается заново (для сервера уведомлений это новая версия) */
export function updateAlert(a: PriceAlert, s: AlertSettings, lastPrice: number) {
  applySettings(a, s, lastPrice)
  a.active = true
  a.expired = undefined
  a.triggeredAt = undefined
  a.triggeredPrice = undefined
  a.count = undefined
  a.armedAt = Date.now()
  a.read = undefined
}

export function removeAlert(id: string) {
  if (removeSimAlert(id)) return
  const i = alerts.findIndex((a) => a.id === id)
  if (i >= 0) alerts.splice(i, 1)
}

export function rearmAlert(a: PriceAlert, lastPrice: number) {
  const st = armState(a.cond ?? 'cross', a.price, lastPrice)
  a.dir = st.dir
  a.wait = st.wait
  a.active = true
  a.expired = undefined
  a.count = undefined
  // срок, который уже вышел, снимается: иначе оповещение тут же выключится снова
  if (a.expiresAt && a.expiresAt <= Date.now()) a.expiresAt = undefined
  a.triggeredAt = undefined
  a.triggeredPrice = undefined
  a.armedAt = Date.now()
  a.read = undefined
}

/** Оповещение сработало на сервере уведомлений, пока терминал был закрыт или не успел заметить */
export function markFired(a: PriceAlert, at: number, last: number, state?: { dir: 'up' | 'down'; wait?: boolean }) {
  // повторяющееся остаётся ждать дальше — с тем состоянием, в котором его оставил сервер
  if (a.repeat && state) {
    a.dir = state.dir
    a.wait = state.wait || undefined
    a.count = (a.count ?? 0) + 1
  } else a.active = false
  a.triggeredAt = at
  a.triggeredPrice = last
  a.read = false
}

/** Переносит оповещение на другую цену (линию тянут мышью по графику) */
export function moveAlert(a: PriceAlert, price: number, lastPrice: number) {
  if (!(price > 0)) return
  if (simAlerts.includes(a)) lastPrice = simPrice(a.ref) ?? lastPrice
  a.price = price
  // сторона пересчитывается сразу: иначе, протащив линию через цену, получили бы мгновенное срабатывание
  const st = armState(a.cond ?? 'cross', price, lastPrice)
  a.dir = st.dir
  a.wait = st.wait
}

// ---------- непрочитанные и действия со всеми сразу ----------

const isDone = (a: PriceAlert) => !a.active
/** Сработало и ещё не просмотрено (повторяющееся при этом продолжает ждать) */
export const isUnread = (a: PriceAlert) => !!a.triggeredAt && !a.read
export const unreadAlerts = computed(() => alerts.filter(isUnread).length)
export const waitingAlerts = computed(() => alerts.filter((a) => a.active).length)
export const doneAlerts = computed(() => alerts.filter(isDone).length)

export function markAllRead() {
  for (const a of alerts) if (isUnread(a)) a.read = true
}
/** Удаляет сработавшие оповещения */
export function clearDone() {
  for (let i = alerts.length - 1; i >= 0; i--) if (isDone(alerts[i])) alerts.splice(i, 1)
}
export function clearAllAlerts() {
  alerts.splice(0, alerts.length)
}
/** Включает снова все сработавшие; lastOf — текущая цена инструмента */
export function rearmDone(lastOf: (a: PriceAlert) => number) {
  for (const a of alerts) if (isDone(a)) rearmAlert(a, lastOf(a))
}

export const notifySupported = typeof Notification !== 'undefined'

export function requestNotifications() {
  if (notifySupported && Notification.permission === 'default') Notification.requestPermission().catch(() => {})
}

// ---------- проверка ----------

// Активным оповещениям нужны живые цены, даже если инструмента нет в списке наблюдения
const offs = new Map<string, () => void>()
watch(
  () => alerts.filter((a) => a.active).map((a) => symbolKey(a.ref)),
  () => {
    const want = new Map<string, SymbolRef>()
    for (const a of alerts) if (a.active) want.set(symbolKey(a.ref), a.ref)
    for (const [key, off] of offs) {
      if (!want.has(key)) {
        off()
        offs.delete(key)
      }
    }
    for (const [key, ref] of want) if (!offs.has(key)) offs.set(key, watchTicker(ref))
  },
  { immediate: true },
)

// во встроенном окне (график внутри журнала) оповещения не проверяются: это делает сам терминал
if (!embedded)
  onTicker((key: string, tk: Ticker) => {
    const now = Date.now()
    for (const a of alerts) {
      if (!a.active || symbolKey(a.ref) !== key) continue
      const was = a.dir
      const res = stepAlert(a, tk.last, now)
      if (res === 'fire') fire(a, tk.last, was)
      else if (res === 'expire') expire(a)
    }
  })

function expire(a: PriceAlert) {
  a.active = false
  a.expired = true
}

// срок может выйти и без движения цены
if (!embedded)
  setInterval(() => {
    const now = Date.now()
    for (const a of alerts) if (a.active && a.expiresAt && now >= a.expiresAt) expire(a)
  }, 30_000)

/** Текст о срабатывании: was — сторона, с которой цена пришла к уровню */
export function alertText(a: PriceAlert, last: number, was: 'up' | 'down'): string {
  const p = precisionOf(symbolKey(a.ref), a.price)
  const vars = { symbol: a.ref.symbol, price: fmtPrice(a.price, p), last: fmtPrice(last, p) }
  const text =
    a.cond === 'above'
      ? t('{symbol}: цена выше {price} (сейчас {last})', vars)
      : a.cond === 'below'
        ? t('{symbol}: цена ниже {price} (сейчас {last})', vars)
        : was === 'up'
          ? t('{symbol}: цена поднялась до {price} (сейчас {last})', vars)
          : t('{symbol}: цена опустилась до {price} (сейчас {last})', vars)
  const extra = [a.name, a.message].filter(Boolean).join(' — ')
  return extra ? `${text} · ${extra}` : text
}

function fire(a: PriceAlert, last: number, was: 'up' | 'down') {
  if (a.repeat) a.count = (a.count ?? 0) + 1
  else a.active = false
  a.triggeredAt = Date.now()
  a.triggeredPrice = last
  a.read = false
  const text = alertText(a, last, was)
  const title = a.name || t('Оповещение о цене')
  toast(text, 'alert', 15000)
  if (a.sound !== false) beep()
  navigator.vibrate?.([200, 100, 200])
  if (notifySupported && Notification.permission === 'granted') {
    const opts = { body: text, tag: a.id, icon: './icon-192.png', renotify: true } as NotificationOptions
    // На телефонах уведомление можно показать только через service worker
    navigator.serviceWorker
      ?.getRegistration()
      .then((reg) => (reg ? reg.showNotification(title, opts) : void new Notification(title, opts)))
      .catch(() => {
        try {
          new Notification(title, opts)
        } catch {
          /* уведомления недоступны — остаётся сообщение в приложении */
        }
      })
  }
}

setSimFire(() => {
  beep()
  navigator.vibrate?.([200, 100, 200])
})

let audio: AudioContext | null = null
function beep() {
  try {
    audio ??= new AudioContext()
    const t0 = audio.currentTime
    for (let i = 0; i < 2; i++) {
      const osc = audio.createOscillator()
      const gain = audio.createGain()
      osc.frequency.value = i ? 1175 : 880
      gain.gain.setValueAtTime(0.0001, t0 + i * 0.18)
      gain.gain.exponentialRampToValueAtTime(0.25, t0 + i * 0.18 + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.18 + 0.16)
      osc.connect(gain).connect(audio.destination)
      osc.start(t0 + i * 0.18)
      osc.stop(t0 + i * 0.18 + 0.17)
    }
  } catch {
    /* звук недоступен */
  }
}

/** Принимает оповещения с другого устройства */
export function importAlerts(raw: unknown) {
  if (!Array.isArray(raw)) return
  alerts.splice(0, alerts.length, ...clean(raw))
}
