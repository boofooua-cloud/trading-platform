import { reactive } from 'vue'
import { ServerError, api, loadToken, saveToken, sealKey, serverUrl, type AccountKind, type ServerAccount, type ServerData, type ServerInfo, type ServerStatus } from '../collector/api'
import { buildTrades } from '../core/positions'
import type { BridgeErrorCode } from '../core/protocol'
import type { ExchangeId, Fill, Funding } from '../core/types'
import { i18n } from '../lib/i18n'
import { kvDel, kvGet, kvSet } from './db'
import { persistAccounts, prefs, removeAccount, state, takeData, trades } from './journal'

/**
 * Сборщик сделок на сервере — второй, платный источник истории наряду с расширением-мостом.
 * Сервер по ключу только для чтения сам загружает историю счёта с биржи; журнал забирает у него
 * исполнения (только новые, с места, до которого уже дошёл), хранит их у себя и собирает сделки.
 *
 * Счета с сервера ложатся в общий список счетов с пометкой server — остальному журналу всё равно,
 * откуда пришли сделки.
 */
export type CollectorError = '' | 'no_trial' | 'network' | 'rate_limited' | 'full' | 'server' | 'pay_failed' | 'inactive' | 'limit' | 'duplicate' | 'key'

export const collector = reactive({
  /** есть ли на сервере сборщик: unknown — ещё не спросили */
  info: null as ServerInfo | null,
  /** это устройство привязано к Telegram */
  telegram: false,
  active: false,
  free: false,
  paidUntil: 0,
  /** сколько дней пробного срока можно включить сейчас; 0 — нельзя */
  trial: 0,
  slots: 0,
  /** сколько счетов уже занято на сервере */
  used: 0,
  /** ссылка на бота, пока ждём Start */
  link: '',
  /** ссылка на выставленный счёт, пока ждём оплату */
  invoice: '',
  busy: false,
  error: '' as CollectorError,
  /** при ошибке ключа: код, по которому подбирается объяснение, и ответ биржи */
  keyError: undefined as BridgeErrorCode | 'not-readonly' | undefined,
  keyDetail: '',
})

let token = ''
let timer = 0
let started = false
/** до какого времени подписка была оплачена в момент, когда выставили счёт */
let paidAtClick = 0

/** Что журнал уже забрал у сервера по счёту */
interface Cache {
  gen: number
  fillsPos: number
  fundingPos: number
  fills: Fill[]
  funding: Funding[]
}
/** какую версию данных счёта журнал уже забрал */
const taken: Record<string, number> = {}
const loading = new Set<string>()

const fail = (e: unknown): CollectorError => {
  if (!(e instanceof ServerError)) return 'server'
  const known: CollectorError[] = ['no_trial', 'network', 'rate_limited', 'full', 'pay_failed', 'inactive', 'limit', 'duplicate', 'key']
  return known.includes(e.code as CollectorError) ? (e.code as CollectorError) : 'server'
}

/** Устройство больше не подключено (ключ удалён на сервере) — начинаем сначала */
function unlinked() {
  token = ''
  saveToken('')
  collector.telegram = collector.active = false
  collector.used = 0
}

export async function startCollector() {
  if (started) return
  started = true
  token = loadToken()
  if (!serverUrl()) {
    collector.info = { on: false }
    return
  }
  try {
    collector.info = await api<ServerInfo>('GET', '/v1/journal/info')
  } catch {
    // сервер недоступен или старой версии: сбора на нём нет, но уже загруженные сделки остаются
    collector.info = { on: false }
    return
  }
  if (collector.info.on && token) void poll()
}

function schedule(delay?: number) {
  clearTimeout(timer)
  const waiting = !!collector.link || !!collector.invoice
  const busy = state.accounts.some((a) => a.server && state.jobs[a.id]?.busy)
  timer = window.setTimeout(poll, delay ?? (waiting ? 2500 : busy ? 1500 : 30_000))
}

/** Спросить сервер сейчас — например, когда вкладку снова открыли */
export function pollCollector() {
  if (token && collector.info?.on) schedule(0)
}

async function poll() {
  if (!token) return
  if (document.visibilityState === 'visible' || collector.link || collector.invoice) {
    try {
      apply(await api<ServerStatus>('GET', '/v1/journal', { token }))
      if (collector.error === 'network') collector.error = ''
    } catch (e) {
      if (e instanceof ServerError && e.status === 401) {
        // ключ ещё не подтверждён в боте — ждём; иначе устройство отключили
        if (!collector.link) unlinked()
      } else if (fail(e) === 'network') collector.error = 'network'
    }
  }
  if (token) schedule()
}

function apply(s: ServerStatus) {
  collector.telegram = s.telegram
  if (!s.telegram) return
  if (collector.link) {
    collector.link = ''
    saveToken(token)
  }
  collector.active = !!s.active
  collector.free = !!s.free
  collector.paidUntil = s.paidUntil ?? 0
  collector.trial = s.trial ?? 0
  collector.slots = s.slots ?? 0
  // счёт оплачен (срок вырос) или истёк — больше не ждём
  if (collector.invoice && (!s.invoice || collector.paidUntil > paidAtClick)) collector.invoice = ''
  const list = s.accounts ?? []
  collector.used = list.length
  const ids = new Set(list.map((a) => a.id))
  let changed = false
  for (const a of list) {
    // счёт, удалённый из журнала на этом устройстве, сам не возвращается
    if (state.removed.includes(a.id)) continue
    const view = { id: a.id, exchange: a.exchange, label: a.label || defaultLabel(a), hint: a.hint, addedAt: a.addedAt, expiresAt: a.expiresAt, kind: a.kind, unchecked: a.unchecked, depthDays: a.depthDays, server: true, local: false }
    const have = state.accounts.find((x) => x.id === a.id)
    if (have) Object.assign(have, view)
    else {
      state.accounts.push(view)
      trades[a.id] ??= []
      changed = true
    }
    const st = a.status
    state.jobs[a.id] = { busy: st.busy, progress: st.progress, error: st.error, message: st.message }
    if (st.pulledAt) state.pulled[a.id] = st.pulledAt
    // пока история загружается заново, начало загруженного ещё неизвестно
    if (st.from) state.loadedFrom[a.id] = st.from
    else delete state.loadedFrom[a.id]
    if (st.rev && taken[a.id] !== st.rev) void fetchData(a)
  }
  // счёт удалили на сервере (с другого устройства): сделки остаются, но обновляться он перестал
  for (const a of state.accounts) {
    if (a.server && !ids.has(a.id)) {
      a.server = false
      delete state.jobs[a.id]
      void kvDel('cf:' + a.id)
      changed = true
    }
  }
  persistAccounts()
  if (changed) state.rev++
}

const KIND_LABEL: Record<AccountKind, [string, string]> = { live: ['Основной', 'Main'], demo: ['Демо', 'Demo'], copy: ['Копитрейдинг', 'Copy trading'] }
const defaultLabel = (a: ServerAccount) => KIND_LABEL[a.kind]?.[i18n.lang === 'ru' ? 0 : 1] ?? a.kind

/** Забирает у сервера новые исполнения счёта и пересобирает сделки */
async function fetchData(a: ServerAccount) {
  if (loading.has(a.id)) return
  loading.add(a.id)
  try {
    let c = (await kvGet<Cache>('cf:' + a.id)) ?? { gen: 0, fillsPos: 0, fundingPos: 0, fills: [], funding: [] }
    for (;;) {
      const d = await api<ServerData>('GET', `/v1/journal/accounts/${a.id}/data?gen=${c.gen}&f=${c.fillsPos}&u=${c.fundingPos}`, { token })
      // история на сервере начата заново — выбрасываем то, что успели забрать
      if (d.gen !== c.gen) c = { gen: d.gen, fillsPos: 0, fundingPos: 0, fills: [], funding: [] }
      c.fills.push(...d.fills)
      c.funding.push(...d.funding)
      c.fillsPos = d.fillsPos
      c.fundingPos = d.fundingPos
      if (d.more) continue
      await kvSet('cf:' + a.id, c)
      const earliest = c.fills.reduce((m, f) => Math.min(m, f.t), Infinity)
      takeData(a.id, { trades: buildTrades(a.id, c.fills, c.funding), snapshot: d.snapshot, earliest: isFinite(earliest) ? earliest : 0, rev: d.rev })
      taken[a.id] = d.rev
      break
    }
  } catch {
    /* не получилось — попробуем при следующем опросе */
  } finally {
    loading.delete(a.id)
  }
}

async function act<T>(run: () => Promise<T>): Promise<T | undefined> {
  collector.busy = true
  collector.error = ''
  collector.keyError = undefined
  collector.keyDetail = ''
  try {
    return await run()
  } catch (e) {
    if (e instanceof ServerError && e.status === 401) unlinked()
    collector.error = fail(e)
    if (e instanceof ServerError && e.code === 'key') {
      collector.keyError = e.keyCode
      collector.keyDetail = e.detail ?? ''
    }
    return undefined
  } finally {
    collector.busy = false
  }
}

/** Подключить Telegram: возвращает ссылку на бота; дальше ждём, пока пользователь нажмёт Start */
export function connectTelegram() {
  return act(async () => {
    const r = await api<{ url: string; token?: string }>('POST', '/v1/link', { token: token || undefined, body: { lang: i18n.lang, for: 'journal' } })
    if (r.token) token = r.token
    collector.link = r.url
    schedule(1500)
    return r.url
  })
}

export function cancelConnect() {
  collector.link = ''
  if (!collector.telegram && !loadToken()) token = ''
}

/** Счёт на оплату подписки на срок days: ссылка открывается в Crypto Bot */
export function pay(days: number) {
  return act(async () => {
    const r = await api<{ url: string }>('POST', '/v1/journal/pay', { token, body: { days } })
    paidAtClick = collector.paidUntil
    collector.invoice = r.url
    schedule(2000)
    return r.url
  })
}

/** Включить пробный срок (раз в полгода, пока нет подписки) */
export function startTrial() {
  return act(async () => {
    await api('POST', '/v1/journal/trial', { token })
    schedule(0)
    return true
  })
}

export function addServerAccount(exchange: ExchangeId, kind: AccountKind, label: string, apiKey: string, secret: string) {
  return act(async () => {
    const box = await sealKey(collector.info?.key ?? '', apiKey.trim(), secret.trim(), token)
    const a = await api<ServerAccount>('POST', '/v1/journal/accounts', { token, body: { exchange, kind, label, box, depthDays: serverDepth(prefs.depthDays) } })
    // счёт могли раньше удалить из журнала — раз добавляют снова, он нужен
    state.removed = state.removed.filter((x) => x !== a.id)
    schedule(0)
    return a
  })
}

/** «всю доступную» (0) сервер понял бы как ошибку — просим наибольшую глубину, что он принимает */
const serverDepth = (days: number) => days || 730

/**
 * Меняет глубину истории серверного счёта. Глубже загруженного — сервер загружает историю заново
 * с новой даты; журнал заменит сделки, когда она загрузится вся, а до тех пор показывает прежние.
 */
export async function setServerDepth(id: string, days: number) {
  const a = state.accounts.find((x) => x.id === id)
  const was = a?.depthDays
  if (a) a.depthDays = serverDepth(days)
  const ok = await act(() => api('PATCH', `/v1/journal/accounts/${id}`, { token, body: { depthDays: serverDepth(days) } }))
  if (!ok && a) a.depthDays = was
  schedule(800)
}

/** Удаляет счёт с сервера (ключ и собранную историю) и из журнала */
export async function removeServerAccount(id: string) {
  const ok = await act(async () => {
    try {
      await api('DELETE', `/v1/journal/accounts/${id}`, { token })
    } catch (e) {
      // на сервере его уже нет — удаляем из журнала
      if (!(e instanceof ServerError) || e.status !== 404) throw e
    }
    return true
  })
  if (!ok) return
  await kvDel('cf:' + id)
  delete taken[id]
  await removeAccount(id)
  collector.used = Math.max(0, collector.used - 1)
}

/** Просит сервер догрузить историю сейчас; без id — все счета */
export async function refreshServer(only?: string) {
  if (!token || !collector.active) return
  for (const a of state.accounts) {
    if (!a.server || (only && a.id !== only)) continue
    state.jobs[a.id] = { ...(state.jobs[a.id] ?? { progress: 0 }), busy: true, error: undefined, message: undefined }
    void api('POST', `/v1/journal/accounts/${a.id}/refresh`, { token }).catch(() => {})
  }
  schedule(800)
}
