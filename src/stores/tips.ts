import { computed, reactive, watch } from 'vue'
import { app, isPhone, modalOpen } from './app'
import { load, persist, save } from '../lib/storage'
import { dayKey, neighbor, pickDaily, tipById, tipOfCombo, tipsFor, type Tip } from '../lib/tips'

/**
 * Подсказки дня. Правила — чтобы помогало и не мешало:
 *  - сама карточка появляется не чаще раза в календарный день, через несколько секунд после запуска
 *    и только когда на экране нет окон и в руке нет инструмента;
 *  - в день первого запуска подсказок нет: человеку хватает онбординга;
 *  - приём, которым уже пользуются (нажали сочетание, потянули с Shift), сами не показываем;
 *  - показанное не повторяется; когда всё показано — карточка сама больше не появляется;
 *  - без внимания карточка через время тихо уходит; вернуть её можно лампочкой на верхней панели;
 *  - «Не показывать» выключает только автопоказ: лампочка и листание работают всегда.
 */
interface Saved {
  enabled?: boolean
  seen?: string[]
  learned?: string[]
  /** день последнего автопоказа */
  day?: string
  /** последняя показанная подсказка: с неё открывается карточка по лампочке */
  last?: string
}

const saved = load<Saved>('tips', {})
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!tipById(x)) : [])

export const tips = reactive({
  enabled: saved.enabled !== false,
  seen: ids(saved.seen),
  learned: ids(saved.learned),
  // первый запуск: сегодняшний день считаем занятым — первая подсказка придёт завтра
  day: typeof saved.day === 'string' ? saved.day : app.onboardingOpen ? dayKey() : '',
  last: tipById(saved.last)?.id ?? null,

  // не сохраняется
  /** подсказка на экране */
  current: null as string | null,
  /** карточка появилась сама (а не по лампочке): тогда без внимания она сама и уйдёт */
  auto: false,
})

const snapshot = () => ({ enabled: tips.enabled, seen: tips.seen, learned: tips.learned, day: tips.day, last: tips.last })
persist('tips', tips, snapshot)
// день первого запуска запоминаем сразу: иначе после перезагрузки страницы подсказка пришла бы в тот же день
if (saved.day === undefined && tips.day) save('tips', snapshot())

/** Сенсорное устройство: телефон или планшет без мыши — приёмы с Shift и Ctrl там ни к чему */
const coarse = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null
const touchDevice = computed(() => isPhone.value || !!coarse?.matches)

export const tipList = computed(() => tipsFor(touchDevice.value))
export const currentTip = computed<Tip | undefined>(() => tipById(tips.current))
/** «3 из 41» */
export const tipPlace = computed(() => ({ n: tipList.value.findIndex((t) => t.id === tips.current) + 1, of: tipList.value.length }))

function show(tip: Tip, auto: boolean) {
  tips.current = tip.id
  tips.auto = auto
  tips.last = tip.id
  if (!tips.seen.includes(tip.id)) tips.seen.push(tip.id)
}

/** Лампочка: открыть подсказку (сегодняшнюю или последнюю показанную), повторное нажатие — убрать */
export function toggleTips() {
  if (tips.current) return closeTip()
  const tip = pickDaily(tipList.value, tips) ?? tipList.value.find((t) => t.id === tips.last) ?? tipList.value[0]
  if (!tip) return
  // открыли сами — на сегодня автопоказ уже не нужен
  tips.day = dayKey()
  show(tip, false)
}

export function closeTip() {
  tips.current = null
}

/** Листание по порядку, по кругу */
export function stepTip(step: number) {
  const next = neighbor(tipList.value, tips.current, step)
  if (next) show(next, false)
}

export function setTipsEnabled(on: boolean) {
  tips.enabled = on
}

/** Приёмом воспользовались — подсказка о нём уже не нужна */
export function learn(id: string | undefined) {
  if (id && tipById(id) && !tips.learned.includes(id)) tips.learned.push(id)
}
/** То же по нажатию клавиш (запись — comboOf) */
export const learnCombo = (combo: string) => learn(tipOfCombo(combo))

// ---------- расписание ----------

/** через сколько после запуска показывать: человек успевает осмотреться и начать работу */
const START_DELAY = 8000
/** сколько карточка ждёт внимания, прежде чем уйти */
const LINGER = 45000

/** Сейчас карточка не помешает: нет окон, не идёт рисование, вкладка на виду */
const calm = () => !modalOpen.value && !app.zen && app.tool === 'cursor' && document.visibilityState === 'visible'

function due(): Tip | undefined {
  if (!tips.enabled || tips.current || tips.day === dayKey()) return undefined
  return pickDaily(tipList.value, tips)
}

let timer = 0
function schedule(ms: number) {
  clearTimeout(timer)
  timer = window.setTimeout(() => {
    const tip = due()
    if (!tip) return
    // сейчас не до подсказок — заглянем позже
    if (!calm()) return schedule(15000)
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
  // терминал держат открытым сутками: новый день — новая подсказка, когда к нему вернутся
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && due()) schedule(START_DELAY)
  })
  watch(
    () => [tips.current, tips.auto],
    () => holdTip(false),
  )
  // открыли окно или взяли инструмент — карточка, появившаяся сама, не должна лежать поверх работы
  watch(
    () => modalOpen.value || app.zen,
    (busy) => {
      if (busy && tips.auto) closeTip()
    },
  )
}
