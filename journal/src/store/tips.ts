import { computed, reactive, watch } from 'vue'
import { load, persist, save } from '../../../src/lib/storage'
import { dayKey, neighbor, pickDaily } from '../../../src/lib/tips'
import { tipById, tipsFor, type JTip } from '../lib/tips'
import { prefs, state } from './journal'
import { ui } from './view'

/**
 * Подсказки дня журнала. Правила те же, что в терминале (src/stores/tips.ts): карточка сама появляется
 * не чаще раза в день, через несколько секунд после открытия и только когда на экране нет окон;
 * показанное не повторяется; без внимания карточка уходит; «Не показывать» выключает только автопоказ.
 * Пока в журнале нет ни одного счёта (и демо не включено), подсказок нет: рассказывать ещё не о чем.
 * Счёт подсказок у журнала свой — отдельно от терминала.
 */
interface Saved {
  enabled?: boolean
  seen?: string[]
  learned?: string[]
  day?: string
  last?: string
}

const saved = load<Saved>('j:tips', {})
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!tipById(x)) : [])

export const tips = reactive({
  enabled: saved.enabled !== false,
  seen: ids(saved.seen),
  /** то, чем человек уже пользуется сам: об этом карточка сама не рассказывает */
  learned: ids(saved.learned),
  /** день последнего автопоказа */
  day: typeof saved.day === 'string' ? saved.day : '',
  last: tipById(saved.last)?.id ?? null,

  // не сохраняется
  current: null as string | null,
  /** карточка появилась сама: тогда без внимания она сама и уйдёт */
  auto: false,
})

const snapshot = () => ({ enabled: tips.enabled, seen: tips.seen, learned: tips.learned, day: tips.day, last: tips.last })
persist('j:tips', tips, snapshot)

const coarse = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null
const narrow = typeof matchMedia === 'function' ? matchMedia('(max-width: 899px)') : null
export const tipList = computed(() => tipsFor(!!coarse?.matches || !!narrow?.matches))
export const currentTip = computed<JTip | undefined>(() => tipById(tips.current))
export const tipPlace = computed(() => ({ n: tipList.value.findIndex((x) => x.id === tips.current) + 1, of: tipList.value.length }))

function show(tip: JTip, auto: boolean) {
  tips.current = tip.id
  tips.auto = auto
  tips.last = tip.id
  if (!tips.seen.includes(tip.id)) tips.seen.push(tip.id)
}

/** Лампочка: открыть подсказку (сегодняшнюю или последнюю показанную), повторное нажатие — убрать */
export function toggleTips() {
  if (tips.current) return closeTip()
  const tip = pickDaily(tipList.value, tips) ?? tipList.value.find((x) => x.id === tips.last) ?? tipList.value[0]
  if (!tip) return
  tips.day = dayKey()
  show(tip, false)
}

export function closeTip() {
  tips.current = null
}

export function stepTip(step: number) {
  const next = neighbor(tipList.value, tips.current, step)
  if (next) show(next, false)
}

export function setTipsEnabled(on: boolean) {
  tips.enabled = on
}

/** Раздел из подсказки открыли — карточка остаётся, пока её не закроют: теперь её читают, глядя на раздел */
export function keepTip() {
  tips.auto = false
}

function learn(id: string) {
  if (tipById(id) && !tips.learned.includes(id)) tips.learned.push(id)
}

// ---------- расписание ----------

const START_DELAY = 8000
const LINGER = 45000

/** Есть что показывать и карточка не помешает: счета загружены, нет окон и открытой сделки, вкладка на виду */
const calm = () => state.ready && !ui.open && !ui.syncOpen && !document.querySelector('.modal-back') && document.visibilityState === 'visible'

function due(): JTip | undefined {
  if (!tips.enabled || tips.current || tips.day === dayKey()) return undefined
  return pickDaily(tipList.value, tips)
}

let timer = 0
function schedule(ms: number) {
  clearTimeout(timer)
  timer = window.setTimeout(() => {
    const tip = due()
    if (!tip) return
    if (!calm()) return schedule(15000)
    // счетов ещё нет — человек только подключается; первая подсказка придёт на следующий день
    if (!state.accounts.length) {
      tips.day = dayKey()
      save('j:tips', snapshot())
      return
    }
    tips.day = dayKey()
    show(tip, true)
  }, ms)
}

let lingerTimer = 0
/** Курсор на карточке — она не уходит; ушёл — отсчёт заново */
export function holdTip(on: boolean) {
  clearTimeout(lingerTimer)
  if (!on && tips.current && tips.auto) lingerTimer = window.setTimeout(closeTip, LINGER)
}

/** Запуск расписания (один раз, из App.vue) */
export function startTips() {
  schedule(START_DELAY)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && due()) schedule(START_DELAY)
  })
  watch(
    () => [tips.current, tips.auto],
    () => holdTip(false),
  )
  // открыли сделку или окно синхронизации — карточка, появившаяся сама, не лежит поверх; заодно видно, чем уже пользуются
  watch(
    () => ui.open,
    (id) => {
      if (!id) return
      learn('trade-card')
      if (tips.auto) closeTip()
    },
  )
  // сами поменяли глубину истории — общую или у счёта (новый счёт получает её без участия человека)
  watch(
    () => [prefs.depthDays, { ...prefs.depths }] as const,
    ([depth, depths], [was, before]) => {
      if (depth !== was || Object.keys(depths).some((id) => id in before && depths[id] !== before[id])) learn('history')
    },
  )
  watch(
    () => ui.syncOpen,
    (open) => {
      if (!open) return
      learn('sync')
      if (tips.auto) closeTip()
    },
  )
}
