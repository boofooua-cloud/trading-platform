import { computed, reactive, watch } from 'vue'
import { load, save } from '../lib/storage'
import { onWake } from '../lib/wake'
import { i18n, t } from '../lib/i18n'
import { b64ToBytes, cleanServerUrl, firedToMark, outgoing, sameKey, type FiredIn } from '../lib/notify'
import { alerts, markFired } from './alerts'
import { embedded } from '../lib/embed'
import { cloud } from './cloud'
import { toast } from './app'

/**
 * Уведомления при закрытом терминале: Telegram и пуш-уведомления браузера через сервер уведомлений
 * (server/alerts). Необязательная часть: без адреса сервера ничего не отправляется. Адрес по умолчанию
 * задаётся при сборке (VITE_ALERTS_URL), пользователь может указать свой.
 *
 * У каждого устройства свой ключ, он не синхронизируется. К ключу можно привязать Telegram, пуши этого
 * браузера или оба канала. Одинаковые оповещения с двух устройств (через синхронизацию) сервер присылает
 * в один чат Telegram один раз; пуш приходит на каждое устройство, где он включён.
 */

const DEFAULT_URL = cleanServerUrl(String(import.meta.env.VITE_ALERTS_URL ?? ''))

const saved = load<{ url?: string; token?: string; telegram?: boolean; push?: boolean }>('notify', {})

export type NotifyError = '' | 'network' | 'rate_limited' | 'full' | 'unlinked' | 'server' | 'push_off' | 'push_denied' | 'push_failed'

export const notify = reactive({
  /** свой сервер; пусто — сервер по умолчанию */
  url: cleanServerUrl(saved.url ?? ''),
  /** ключ доступа этого устройства; пусто — не подключено */
  token: saved.token ?? '',
  telegram: !!saved.telegram,
  push: !!saved.push,
  /** последняя ошибка связи с сервером */
  error: '' as NotifyError,
  /** время последней успешной отправки */
  syncedAt: 0,
  /** отклонённые сервером оповещения: id → причина */
  rejected: {} as Record<string, string>,
  /** ссылка на бота для подключения (пока ждём Start) */
  link: '',
  linking: false,
  pushBusy: false,
})

export const serverUrl = computed(() => notify.url || DEFAULT_URL)
export const defaultServerUrl = DEFAULT_URL
/** Есть хотя бы один канал — оповещения уходят на сервер */
export const notifyOn = computed(() => !!notify.token && !!serverUrl.value && (notify.telegram || notify.push))

const persist = () => save('notify', { url: notify.url, token: notify.token, telegram: notify.telegram, push: notify.push })

// ---------- пуши: поддержка браузером ----------

const nav = typeof navigator !== 'undefined' ? navigator : undefined
const isIOS = !!nav && (/iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1))
const standalone = typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || (nav as { standalone?: boolean } | undefined)?.standalone === true)
/** ok — можно включить; ios_install — на iPhone пуши работают только у терминала, добавленного на экран «Домой» */
export const pushSupport: 'ok' | 'ios_install' | 'none' =
  typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
    ? 'ok'
    : isIOS && !standalone
      ? 'ios_install'
      : 'none'

// ---------- запросы ----------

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
      // ключ устройства — в заголовке, куки и сведения о странице серверу не нужны
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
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

const errCode = (e: unknown): NotifyError => {
  if (!(e instanceof ApiError)) return 'server'
  if (e.status === 401) return 'unlinked'
  if (e.code === 'network' || e.code === 'rate_limited' || e.code === 'full' || e.code === 'push_off') return e.code
  return 'server'
}

export function errorText(code: NotifyError): string {
  switch (code) {
    case 'network':
      return t('Нет связи с сервером уведомлений')
    case 'rate_limited':
      return t('Слишком много запросов — попробуйте через несколько минут')
    case 'full':
      return t('Сервер уведомлений переполнен')
    case 'unlinked':
      return t('Устройство отключено от уведомлений')
    case 'push_off':
      return t('На этом сервере пуш-уведомления выключены')
    case 'push_denied':
      return t('Уведомления для сайта запрещены в настройках браузера')
    case 'push_failed':
      return t('Браузер не смог включить пуш-уведомления')
    case 'server':
      return t('Сервер уведомлений ответил ошибкой')
    default:
      return ''
  }
}

export function rejectText(code: string): string {
  if (code === 'unknown_symbol') return t('Сервер уведомлений не нашёл эту монету — уведомление не придёт')
  if (code === 'limit') return t('Превышен лимит оповещений на сервере — уведомление не придёт')
  return t('Сервер уведомлений не принял оповещение')
}

function dropToken() {
  notify.token = ''
  notify.telegram = false
  notify.push = false
  notify.rejected = {}
  persist()
}

/** Состояние каналов с сервера (их могли отключить из бота или браузера) */
export async function refreshStatus(): Promise<void> {
  if (!notify.token || !serverUrl.value) return
  try {
    const me = await api<{ device: boolean; telegram: boolean; push: boolean }>('GET', '/v1/me', { token: notify.token })
    if (!me.device) return dropToken()
    notify.telegram = me.telegram
    notify.push = me.push
    persist()
  } catch (e) {
    if (errCode(e) === 'unlinked') dropToken()
  }
}

// ---------- Telegram ----------

let pending: { token: string; url: string; at: number } | null = null
let pollTimer = 0
let pollUntil = 0

/** Готовит ссылку на бота. Канал заработает, когда пользователь нажмёт Start в Telegram */
export async function prepareLink(): Promise<void> {
  if (notify.telegram || notify.linking || !serverUrl.value) return
  // ссылка действует полчаса — не создаём новую при каждом открытии окна
  if (pending && Date.now() - pending.at < 25 * 60_000) {
    notify.link = pending.url
    startPolling()
    return
  }
  notify.linking = true
  notify.error = ''
  try {
    // есть ключ (например, включены пуши) — Telegram привязывается к этому же устройству
    const r = await api<{ token?: string; url: string }>('POST', '/v1/link', { token: notify.token || undefined, body: { lang: i18n.lang } })
    pending = { token: r.token ?? notify.token, url: r.url, at: Date.now() }
    notify.link = r.url
    startPolling()
  } catch (e) {
    notify.error = errCode(e)
    if (notify.error === 'unlinked') dropToken()
  } finally {
    notify.linking = false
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
  if (!pending || notify.telegram) return
  try {
    const me = await api<{ telegram: boolean }>('GET', '/v1/me', { token: pending.token })
    if (me.telegram) {
      notify.token = pending.token
      notify.telegram = true
      pending = null
      notify.link = ''
      notify.error = ''
      persist()
      toast(t('Telegram подключён: оповещения придут туда, даже когда терминал закрыт'))
      syncNow(true)
      return
    }
  } catch (e) {
    // 401 — ссылка устарела
    if (e instanceof ApiError && e.status === 401) {
      pending = null
      notify.link = ''
      return
    }
  }
  if (Date.now() < pollUntil) pollTimer = window.setTimeout(poll, 2000)
}

export async function disconnectTelegram(): Promise<void> {
  try {
    const r = await api<{ device: boolean }>('DELETE', '/v1/telegram', { token: notify.token })
    notify.telegram = false
    if (!r.device) dropToken()
    persist()
  } catch (e) {
    notify.error = errCode(e)
    if (notify.error === 'unlinked') dropToken()
  }
}

// ---------- пуши ----------

async function swRegistration(): Promise<ServiceWorkerRegistration> {
  const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register('./sw.js'))
  await navigator.serviceWorker.ready
  return reg
}

async function subscribe(reg: ServiceWorkerRegistration): Promise<PushSubscription> {
  const { key } = await api<{ key: string }>('GET', '/v1/push/key')
  const appKey = b64ToBytes(key)
  let sub = await reg.pushManager.getSubscription()
  // подписка от другого сервера (сменили адрес) не подойдёт
  if (sub && !sameKey(sub.options.applicationServerKey, appKey)) {
    await sub.unsubscribe().catch(() => {})
    sub = null
  }
  return sub ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey }))
}

/** Включает пуши в этом браузере. Вызывать прямо из нажатия кнопки: иначе Safari не спросит разрешение */
export async function enablePush(): Promise<void> {
  if (pushSupport !== 'ok' || notify.pushBusy) return
  notify.pushBusy = true
  notify.error = ''
  let created = ''
  try {
    const perm = await Notification.requestPermission()
    if (perm !== 'granted') {
      notify.error = 'push_denied'
      return
    }
    if (!notify.token) {
      const r = await api<{ token: string }>('POST', '/v1/device', { body: { lang: i18n.lang } })
      notify.token = created = r.token
      persist()
    }
    let sub: PushSubscription
    try {
      sub = await subscribe(await swRegistration())
    } catch (e) {
      if (e instanceof ApiError) throw e
      notify.error = 'push_failed'
      return
    }
    await api('PUT', '/v1/push', { token: notify.token, body: sub.toJSON() })
    notify.push = true
    persist()
    toast(t('Пуш-уведомления включены на этом устройстве'))
    syncNow(true)
  } catch (e) {
    notify.error = errCode(e)
    if (notify.error === 'unlinked') dropToken()
  } finally {
    notify.pushBusy = false
    // устройство создали, а пуш не включился — пустое устройство не оставляем ни здесь, ни на сервере
    if (created && created === notify.token && !notify.telegram && !notify.push) {
      dropToken()
      void api('DELETE', '/v1/me', { token: created }).catch(() => {})
    }
  }
}

export async function disablePush(): Promise<void> {
  notify.pushBusy = true
  try {
    const reg = await navigator.serviceWorker?.getRegistration()
    await (await reg?.pushManager.getSubscription())?.unsubscribe().catch(() => {})
    const r = await api<{ device: boolean }>('DELETE', '/v1/push', { token: notify.token })
    notify.push = false
    if (!r.device) dropToken()
    persist()
  } catch (e) {
    notify.error = errCode(e)
    if (notify.error === 'unlinked') dropToken()
  } finally {
    notify.pushBusy = false
  }
}

/** При запуске: подписка браузера могла смениться или пропасть — сверяем с сервером */
async function checkPush() {
  if (!notify.push || pushSupport !== 'ok' || Notification.permission !== 'granted') {
    if (notify.push && pushSupport === 'ok' && Notification.permission === 'denied') await disablePush()
    return
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration()
    const sub = await reg?.pushManager.getSubscription()
    if (!sub) return void (await disablePush())
    await api('PUT', '/v1/push', { token: notify.token, body: sub.toJSON() })
  } catch {
    /* проверим в следующий раз */
  }
}

// ---------- общее ----------

export async function sendTest(): Promise<boolean> {
  try {
    await api('POST', '/v1/test', { token: notify.token })
    return true
  } catch (e) {
    notify.error = errCode(e)
    if (notify.error === 'unlinked') dropToken()
    return false
  }
}

/** Отключить всё на этом устройстве */
export async function disconnectAll(): Promise<void> {
  const token = notify.token
  if (notify.push) await (await (await navigator.serviceWorker?.getRegistration())?.pushManager.getSubscription())?.unsubscribe().catch(() => {})
  dropToken()
  if (token) await api('DELETE', '/v1/me', { token }).catch(() => {})
}

/** Свой адрес сервера; пусто — по умолчанию. Ключ от другого сервера не подходит — подключаться заново */
export function setServerUrl(raw: string): boolean {
  const url = cleanServerUrl(raw)
  if (raw.trim() && !url) return false
  const next = url === DEFAULT_URL ? '' : url
  if (next === notify.url) return true
  if (notify.token) void disconnectAll()
  pending = null
  notify.link = ''
  notify.url = next
  persist()
  return true
}

// ---------- синхронизация оповещений ----------

let timer = 0
let inflight = false
let again = false
let retry = 0
let lastSent = ''
let lastAt = 0

function schedule(delay = 1500) {
  if (!notifyOn.value) return
  clearTimeout(timer)
  timer = window.setTimeout(() => syncNow(), delay)
}

/** Отправляет набор оповещений; force — даже если он не менялся (узнать о сработавших на сервере) */
export async function syncNow(force = false): Promise<void> {
  clearTimeout(timer)
  timer = 0
  if (!notifyOn.value) return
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
  const token = notify.token
  try {
    const res = await api<{ fired: FiredIn[]; rejected: { id: string; error: string }[] }>('PUT', '/v1/alerts', { token, body: { alerts: list } })
    if (token !== notify.token) return
    for (const m of firedToMark(alerts, list, res.fired ?? [])) markFired(m.alert, m.at, m.last, m.state)
    notify.rejected = Object.fromEntries((res.rejected ?? []).map((r) => [r.id, r.error]))
    notify.error = ''
    notify.syncedAt = Date.now()
    lastSent = json
    lastAt = Date.now()
    retry = 0
  } catch (e) {
    if (e instanceof ApiError && e.code === 'no_channel') {
      // каналы отключили на сервере (/stop в боте, подписку отозвали) — узнаём, что осталось
      await refreshStatus()
      return
    }
    notify.error = errCode(e)
    if (notify.error === 'unlinked') {
      if (token === notify.token) {
        dropToken()
        toast(t('Устройство отключено от уведомлений'), 'error')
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
  if (!timer || !notifyOn.value || (cloud.code && !cloud.ready)) return
  clearTimeout(timer)
  timer = 0
  void api('PUT', '/v1/alerts', { token: notify.token, body: { alerts: outgoing(alerts, Date.now()) }, keepalive: true }).catch(() => {})
}

if (typeof window !== 'undefined' && !embedded) {
  watch(alerts, () => schedule(), { deep: true })
  watch(notifyOn, (on) => on && schedule(500))
  watch(
    () => cloud.ready,
    (ready) => ready && schedule(500),
  )
  // вернулись в терминал — узнать, что сработало на сервере, пока он был закрыт
  onWake(() => syncNow(true))
  window.addEventListener('pagehide', flushOnHide)
  if (notify.token)
    window.setTimeout(async () => {
      await refreshStatus()
      await checkPush()
      syncNow(true)
    }, 2000)
}
