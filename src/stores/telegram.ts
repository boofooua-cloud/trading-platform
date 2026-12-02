import { computed, reactive, watch } from 'vue'
import { load, save } from '../lib/storage'
import { onWake } from '../lib/wake'
import { i18n, t } from '../lib/i18n'
import { cleanServerUrl, firedToMark, outgoing, type FiredIn } from '../lib/telegram'
import { alerts, markFired } from './alerts'
import { cloud } from './cloud'
import { toast } from './app'

/**
 * Уведомления в Telegram через сервер уведомлений (server/alerts). Необязательная часть:
 * без адреса сервера ничего не отправляется. Адрес по умолчанию задаётся при сборке
 * (VITE_ALERTS_URL), пользователь может указать свой.
 *
 * Ключ доступа у каждого устройства свой и не синхронизируется. Одинаковые оповещения с двух
 * устройств (через синхронизацию) сервер присылает в Telegram один раз.
 */

const DEFAULT_URL = cleanServerUrl(String(import.meta.env.VITE_ALERTS_URL ?? ''))

const saved = load<{ url?: string; token?: string }>('telegram', {})

export type TelegramError = '' | 'network' | 'rate_limited' | 'full' | 'unlinked' | 'server'

export const telegram = reactive({
  /** свой сервер; пусто — сервер по умолчанию */
  url: cleanServerUrl(saved.url ?? ''),
  /** ключ доступа этого устройства; пусто — не подключено */
  token: saved.token ?? '',
  /** последняя ошибка связи с сервером */
  error: '' as TelegramError,
  /** время последней успешной отправки */
  syncedAt: 0,
  /** отклонённые сервером оповещения: id → причина */
  rejected: {} as Record<string, string>,
  /** ссылка на бота для подключения (пока ждём Start) */
  link: '',
  linking: false,
})

export const serverUrl = computed(() => telegram.url || DEFAULT_URL)
export const defaultServerUrl = DEFAULT_URL
export const telegramOn = computed(() => !!telegram.token && !!serverUrl.value)

const persistTelegram = () => save('telegram', { url: telegram.url, token: telegram.token })

class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}

async function api<T>(method: string, path: string, opts: { token?: string; body?: unknown; keepalive?: boolean } = {}): Promise<T> {
  const base = serverUrl.value
  if (!base) throw new ApiError(0, 'server')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15_000)
  let res: Response
  try {
    res = await fetch(base + path, {
      method,
      headers: { ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}), ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
      keepalive: opts.keepalive,
    })
  } catch {
    throw new ApiError(0, 'network')
  } finally {
    clearTimeout(timer)
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error || 'server')
  return data as T
}

const errCode = (e: unknown): TelegramError => {
  if (!(e instanceof ApiError)) return 'server'
  if (e.status === 401) return 'unlinked'
  if (e.code === 'network' || e.code === 'rate_limited' || e.code === 'full') return e.code
  return 'server'
}

export function errorText(code: TelegramError): string {
  switch (code) {
    case 'network':
      return t('Нет связи с сервером уведомлений')
    case 'rate_limited':
      return t('Слишком много запросов — попробуйте через несколько минут')
    case 'full':
      return t('Сервер уведомлений переполнен')
    case 'unlinked':
      return t('Устройство отключено от Telegram')
    case 'server':
      return t('Сервер уведомлений ответил ошибкой')
    default:
      return ''
  }
}

export function rejectText(code: string): string {
  if (code === 'unknown_symbol') return t('Сервер уведомлений не нашёл эту монету — в Telegram не придёт')
  if (code === 'limit') return t('Превышен лимит оповещений на сервере — в Telegram не придёт')
  return t('Сервер уведомлений не принял оповещение')
}

// ---------- подключение ----------

let pending: { token: string; url: string; at: number } | null = null
let pollTimer = 0
let pollUntil = 0

/** Готовит ссылку на бота. Ключ начнёт работать, когда пользователь нажмёт Start в Telegram */
export async function prepareLink(): Promise<void> {
  if (telegram.token || telegram.linking) return
  // ссылка действует полчаса — не создаём новую при каждом открытии окна
  if (pending && Date.now() - pending.at < 25 * 60_000) {
    telegram.link = pending.url
    startPolling()
    return
  }
  telegram.linking = true
  telegram.error = ''
  try {
    const r = await api<{ token: string; url: string }>('POST', '/v1/link', { body: { lang: i18n.lang } })
    pending = { token: r.token, url: r.url, at: Date.now() }
    telegram.link = r.url
    startPolling()
  } catch (e) {
    telegram.error = errCode(e)
  } finally {
    telegram.linking = false
  }
}

function startPolling() {
  pollUntil = Date.now() + 10 * 60_000
  if (!pollTimer) pollTimer = window.setTimeout(poll, 2000)
}

/** Перестать ждать подключения (окно закрыли) */
export function stopLinkPolling() {
  clearTimeout(pollTimer)
  pollTimer = 0
}

async function poll() {
  pollTimer = 0
  if (!pending || telegram.token) return
  try {
    const me = await api<{ linked: boolean }>('GET', '/v1/me', { token: pending.token })
    if (me.linked) {
      telegram.token = pending.token
      pending = null
      telegram.link = ''
      telegram.error = ''
      persistTelegram()
      toast(t('Telegram подключён: оповещения придут туда, даже когда терминал закрыт'))
      syncNow(true)
      return
    }
  } catch (e) {
    // 401 — ссылка устарела
    if (e instanceof ApiError && e.status === 401) {
      pending = null
      telegram.link = ''
      return
    }
  }
  if (Date.now() < pollUntil) pollTimer = window.setTimeout(poll, 2000)
}

export async function disconnect(): Promise<void> {
  const token = telegram.token
  telegram.token = ''
  telegram.rejected = {}
  telegram.error = ''
  persistTelegram()
  if (token) await api('DELETE', '/v1/me', { token }).catch(() => {})
}

export async function sendTest(): Promise<boolean> {
  try {
    await api('POST', '/v1/test', { token: telegram.token })
    return true
  } catch (e) {
    telegram.error = errCode(e)
    if (telegram.error === 'unlinked') dropToken()
    return false
  }
}

/** Свой адрес сервера; пусто — по умолчанию. Ключ от другого сервера не подходит — подключаться заново */
export function setServerUrl(raw: string): boolean {
  const url = cleanServerUrl(raw)
  if (raw.trim() && !url) return false
  const next = url === DEFAULT_URL ? '' : url
  if (next === telegram.url) return true
  if (telegram.token) void disconnect()
  pending = null
  telegram.link = ''
  telegram.url = next
  persistTelegram()
  return true
}

function dropToken() {
  telegram.token = ''
  telegram.rejected = {}
  persistTelegram()
}

// ---------- синхронизация оповещений ----------

let timer = 0
let inflight = false
let again = false
let retry = 0
let lastSent = ''
let lastAt = 0

function schedule(delay = 1500) {
  if (!telegramOn.value) return
  clearTimeout(timer)
  timer = window.setTimeout(() => syncNow(), delay)
}

/** Отправляет набор оповещений; force — даже если он не менялся (узнать о сработавших на сервере) */
export async function syncNow(force = false): Promise<void> {
  clearTimeout(timer)
  timer = 0
  if (!telegramOn.value) return
  if (inflight) {
    again = true
    return
  }
  // при включённой синхронизации устройств сначала дожидаемся свежих данных, иначе отправим устаревший набор
  if (cloud.code && !cloud.ready) return schedule(2000)
  const list = outgoing(alerts, Date.now())
  const json = JSON.stringify(list)
  if (!force && json === lastSent && Date.now() - lastAt < 5 * 60_000) return
  inflight = true
  const token = telegram.token
  try {
    const res = await api<{ fired: FiredIn[]; rejected: { id: string; error: string }[] }>('PUT', '/v1/alerts', { token, body: { alerts: list } })
    if (token !== telegram.token) return
    for (const m of firedToMark(alerts, list, res.fired ?? [])) markFired(m.alert, m.at, m.last)
    telegram.rejected = Object.fromEntries((res.rejected ?? []).map((r) => [r.id, r.error]))
    telegram.error = ''
    telegram.syncedAt = Date.now()
    lastSent = json
    lastAt = Date.now()
    retry = 0
  } catch (e) {
    telegram.error = errCode(e)
    if (telegram.error === 'unlinked') {
      if (token === telegram.token) {
        dropToken()
        toast(t('Устройство отключено от Telegram'), 'error')
      }
    } else {
      // нет связи — повторяем всё реже, до двух минут
      schedule(Math.min(5000 * 2 ** retry++, 120_000))
    }
  } finally {
    inflight = false
    if (again) {
      again = false
      schedule(300)
    }
  }
}

/** Последнее изменение перед закрытием страницы — отправить, не дожидаясь задержки */
function flushOnHide() {
  if (!timer || !telegramOn.value || (cloud.code && !cloud.ready)) return
  clearTimeout(timer)
  timer = 0
  void api('PUT', '/v1/alerts', { token: telegram.token, body: { alerts: outgoing(alerts, Date.now()) }, keepalive: true }).catch(() => {})
}

if (typeof window !== 'undefined') {
  watch(alerts, () => schedule(), { deep: true })
  watch(
    () => telegram.token,
    (tok) => tok && schedule(500),
  )
  watch(
    () => cloud.ready,
    (ready) => ready && schedule(500),
  )
  // вернулись в терминал — узнать, что сработало на сервере, пока он был закрыт
  onWake(() => syncNow(true))
  window.addEventListener('pagehide', flushOnHide)
  if (telegram.token) window.setTimeout(() => syncNow(true), 2000)
}
