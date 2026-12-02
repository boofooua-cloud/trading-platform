import { shallowRef } from 'vue'

/** Перекрестие, которое пользователь ведёт в одной из панелей, — остальные показывают его у себя */
export const crosshairBus = shallowRef<{
  pane: number
  key: string
  /** начало свечи под курсором (сек UTC); правее данных — момент в будущем */
  time: number
  price: number
  /** длина свечи панели-источника, сек */
  span: number
} | null>(null)

/**
 * Просьба показать дату во всех окнах (вставленный сетап или ссылка). key — инструмент, к которому
 * она относится: окно выполняет просьбу, когда в нём загружены данные этого инструмента.
 */
/** t — точный момент (сек): на внутридневных интервалах график встаёт на него, а не на начало дня */
export const dateFocus = shallowRef<{ id: number; key: string; y: number; m: number; d: number; at: number; t?: number } | null>(null)

/** Момент времени в центре панели, которую прокручивает пользователь, — для синхронизации времени */
export const timeBus = shallowRef<{ pane: number; time: number; realtime: boolean } | null>(null)
