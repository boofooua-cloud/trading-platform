import type { PriceAlert } from '../stores/alerts'

/**
 * Обмен с сервером уведомлений (server/alerts, Telegram и пуши): что отправить и как принять ответ.
 * Терминал каждый раз отправляет полный набор своих оповещений — сервер сам видит, что добавилось,
 * изменилось или исчезло. Поэтому неважно, как оповещение поменялось (график, панель, синхронизация
 * с другим устройством): достаточно отправить набор заново.
 */

/** Оповещение для сервера */
export interface OutAlert {
  id: string
  exchange: string
  market: string
  symbol: string
  price: number
  dir: 'up' | 'down'
  /** «версия»: включили снова — новое оповещение для сервера */
  armed: number
  /** терминал сам заметил срабатывание — сервер пришлёт его в Telegram, если ещё не прислал */
  triggered?: number
  last?: number
  /** условие, если не «пересечение»; повтор; ожидание возврата цены за уровень; срок; подпись */
  cond?: string
  repeat?: boolean
  wait?: boolean
  expires?: number
  name?: string
  msg?: string
}

/** Сработавшее на сервере */
export interface FiredIn {
  id: string
  at: number
  last: number
  /** у повторяющегося: в каком состоянии сервер оставил его после срабатывания */
  repeat?: boolean
  dir?: 'up' | 'down'
  wait?: boolean
}

/** Сработавшие в терминале отправляются, только если это было недавно: о давних писать поздно */
export const RECENT_MS = 15 * 60_000

export const armedOf = (a: PriceAlert) => a.armedAt ?? a.createdAt

/** Набор для сервера: ожидающие и недавно сработавшие */
export function outgoing(list: readonly PriceAlert[], now: number): OutAlert[] {
  const out: OutAlert[] = []
  for (const a of list) {
    const recent = !a.active && a.triggeredAt && now - a.triggeredAt < RECENT_MS
    if (!a.active && !recent) continue
    const o: OutAlert = { id: a.id, exchange: a.ref.exchange, market: a.ref.market, symbol: a.ref.symbol, price: a.price, dir: a.dir, armed: armedOf(a) }
    if (a.cond) o.cond = a.cond
    if (a.repeat) o.repeat = true
    if (a.active && a.wait) o.wait = true
    if (a.active && a.expiresAt) o.expires = a.expiresAt
    if (a.name) o.name = a.name
    if (a.message) o.msg = a.message
    // сработавшее здесь: одноразовое — выключено, повторяющееся — ждёт дальше, но сервер должен узнать
    if ((!a.active || a.repeat) && a.triggeredAt) {
      o.triggered = a.triggeredAt
      if (a.triggeredPrice) o.last = a.triggeredPrice
    }
    out.push(o)
  }
  return out
}

/**
 * Какие оповещения отметить сработавшими по ответу сервера. Отмечаем, только если оповещение
 * с тех пор не поменяли: сервер отвечает про ту версию, что ему отправили.
 */
export function firedToMark(
  list: readonly PriceAlert[],
  sent: readonly OutAlert[],
  fired: readonly FiredIn[],
): { alert: PriceAlert; at: number; last: number; state?: { dir: 'up' | 'down'; wait?: boolean } }[] {
  const byId = new Map(sent.map((o) => [o.id, o]))
  const out: { alert: PriceAlert; at: number; last: number; state?: { dir: 'up' | 'down'; wait?: boolean } }[] = []
  for (const f of fired) {
    const o = byId.get(f.id)
    const a = list.find((x) => x.id === f.id)
    if (!o || !a || !a.active) continue
    if (a.price !== o.price || armedOf(a) !== o.armed || !!a.repeat !== !!o.repeat) continue
    if (a.repeat) {
      // сторона повторяющегося меняется сама; важно лишь, что это срабатывание новее известного здесь
      if (!f.repeat || f.at <= (a.triggeredAt ?? 0)) continue
      out.push({ alert: a, at: f.at, last: f.last, state: { dir: f.dir === 'down' ? 'down' : f.dir === 'up' ? 'up' : a.dir, wait: f.wait } })
      continue
    }
    if (a.dir !== o.dir) continue
    out.push({ alert: a, at: f.at, last: f.last })
  }
  return out
}

/** Адрес сервера: без пробелов и завершающей косой черты; только https (или http для локальной проверки) */
export function cleanServerUrl(raw: string): string {
  let s = raw.trim().replace(/\/+$/, '')
  if (!s) return ''
  // адрес без схемы (alerts.example.com) — значит https
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s
  try {
    const u = new URL(s)
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return ''
    return s
  } catch {
    return ''
  }
}

/** Ключ VAPID (base64url) → байты для pushManager.subscribe */
export function b64ToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  const out = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}

/** Совпадает ли ключ существующей подписки с ключом сервера (сменили сервер — нужна новая подписка) */
export function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false
  const x = new Uint8Array(a)
  return x.length === b.length && x.every((v, i) => v === b[i])
}
