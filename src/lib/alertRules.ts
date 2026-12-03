/**
 * Условия оповещений о цене — как в TradingView: пересечение (в любую сторону, только вверх, только
 * вниз), «больше» и «меньше»; срабатывание один раз или каждый раз (не чаще раза в минуту);
 * срок действия. Здесь только правила, без интерфейса и хранилища: те же правила повторяет сервер
 * уведомлений (server/alerts/engine.go) — правка здесь требует той же правки там.
 */
export type AlertCond = 'cross' | 'up' | 'down' | 'above' | 'below'

export const ALERT_CONDS: AlertCond[] = ['cross', 'up', 'down', 'above', 'below']

/** «Каждый раз» — не чаще раза в минуту, как в TradingView */
export const REPEAT_GAP_MS = 60_000

/** Та часть оповещения, от которой зависит срабатывание */
export interface AlertRule {
  price: number
  /** какое движение сработает следующим: up — цена поднимется до уровня, down — опустится */
  dir: 'up' | 'down'
  /** условие; нет — пересечение */
  cond?: AlertCond
  /** срабатывать каждый раз, а не один */
  repeat?: boolean
  /** цена ещё не побывала по ту сторону уровня, откуда должно начаться пересечение */
  wait?: boolean
  /** срок действия, мс; нет — бессрочно */
  expiresAt?: number
  triggeredAt?: number
}

const beyond = (dir: 'up' | 'down', price: number, last: number) => (dir === 'up' ? last < price : last > price)

/** Начальное состояние: сторона и надо ли ждать, пока цена уйдёт по ту сторону уровня */
export function armState(cond: AlertCond, price: number, last: number): { dir: 'up' | 'down'; wait?: boolean } {
  if (cond === 'above') return { dir: 'up' }
  if (cond === 'below') return { dir: 'down' }
  // пересечение в любую сторону: сработает то движение, которое приведёт цену к уровню
  if (cond === 'cross') return { dir: price >= last ? 'up' : 'down' }
  // цена уже за уровнем — «пересечь вверх» она сможет, только вернувшись под него
  return beyond(cond, price, last) ? { dir: cond } : { dir: cond, wait: true }
}

/**
 * Очередная цена. Возвращает 'fire' — сработало, 'expire' — истёк срок, null — ничего.
 * Сторону и ожидание меняет на месте; отметить срабатывание (время, активность) — дело вызывающего.
 */
export function stepAlert(a: AlertRule, last: number, now: number): 'fire' | 'expire' | null {
  if (a.expiresAt && now >= a.expiresAt) return 'expire'
  if (!(last > 0)) return null
  const cond = a.cond ?? 'cross'
  const quiet = !!a.repeat && !!a.triggeredAt && now - a.triggeredAt < REPEAT_GAP_MS
  if (cond === 'above' || cond === 'below') {
    const hit = cond === 'above' ? last > a.price : last < a.price
    return hit && !quiet ? 'fire' : null
  }
  if (a.wait) {
    if (beyond(a.dir, a.price, last)) a.wait = undefined
    return null
  }
  if (a.dir === 'up' ? last < a.price : last > a.price) return null
  if (a.repeat) {
    // следующее пересечение: в любую сторону — обратное, в одну — после возврата за уровень
    if (cond === 'cross') a.dir = a.dir === 'up' ? 'down' : 'up'
    a.wait = beyond(a.dir, a.price, last) ? undefined : true
  }
  // пересечение в «тихую» минуту состояние меняет, но не сообщает
  return quiet ? null : 'fire'
}
