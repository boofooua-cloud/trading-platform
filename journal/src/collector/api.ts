import { cleanServerUrl } from '../../../src/lib/notify'
import { load, save } from '../../../src/lib/storage'
import type { BridgeErrorCode } from '../core/protocol'
import type { ExchangeId, Fill, Funding, Snapshot } from '../core/types'

/**
 * Обмен со сборщиком сделок на сервере (server/alerts, journal_api.go) — платной заменой расширению:
 * сервер сам, круглосуточно, загружает историю счетов с биржи, журнал забирает у него исполнения
 * и собирает из них сделки тем же кодом, что и при работе через мост.
 *
 * Сервер тот же, что у уведомлений терминала, и доступ тот же — ключ устройства, привязанный к
 * Telegram. Ключ биржи шифруется здесь, в браузере, открытым ключом сервера и только так уходит
 * в сеть; обратно сервер его не отдаёт ни одним запросом.
 */

/** Вид счёта: основной, демо или счёт ведущего трейдера в копитрейдинге */
export type AccountKind = 'live' | 'demo' | 'copy'

export interface ServerInfo {
  on: boolean
  /** на сервере включена оплата; иначе сбор открыт всем, кто подключился */
  pay?: boolean
  price?: string
  days?: number
  /** сроки подписки и их цены; первый — основной (price за days) */
  plans?: { days: number; price: string }[]
  slots?: number
  trial?: number
  /** открытый ключ сервера для шифрования ключа биржи */
  key?: string
  /** адреса, с которых сервер ходит на биржи: к ним привязывают ключ */
  ips?: string[]
}

export interface ServerAccount {
  id: string
  exchange: ExchangeId
  kind: AccountKind
  label: string
  hint: string
  addedAt: number
  expiresAt?: number
  /** биржа не дала проверить, что ключ только для чтения */
  unchecked?: boolean
  gen: number
  /** на сколько дней назад нужна история; больше, чем отдаёт биржа, — вся доступная */
  depthDays?: number
  /** from — с какого момента история загружена */
  status: { busy: boolean; progress: number; pulledAt: number; rev: number; from?: number; error?: BridgeErrorCode; message?: string }
}

export interface ServerStatus {
  telegram: boolean
  active?: boolean
  free?: boolean
  paidUntil?: number
  /** сколько дней пробного срока можно включить сейчас; 0 — нельзя */
  trial?: number
  slots?: number
  invoice?: string
  accounts?: ServerAccount[]
}

export interface ServerData {
  gen: number
  rev: number
  pulledAt: number
  fills: Fill[]
  fillsPos: number
  funding: Funding[]
  fundingPos: number
  more: boolean
  snapshot?: Snapshot
}

export class ServerError extends Error {
  constructor(
    public status: number,
    public code: string,
    /** для ошибки ключа: код биржи, как у моста */
    public keyCode?: BridgeErrorCode | 'not-readonly',
    public detail?: string,
  ) {
    super(code)
  }
}

const DEFAULT_URL = cleanServerUrl(String(import.meta.env?.VITE_ALERTS_URL ?? ''))

/** Адрес сервера — тот же, что выбран для уведомлений в терминале */
export function serverUrl(): string {
  return cleanServerUrl(load<{ url?: string }>('notify', {}).url ?? '') || DEFAULT_URL
}

/**
 * Ключ устройства. У журнала он свой; если в терминале на этом же адресе уже подключён Telegram,
 * берётся его ключ — подключать бота второй раз не нужно.
 */
export function loadToken(): string {
  const own = load<{ token?: string }>('j:collector', {}).token
  if (own) return own
  const n = load<{ token?: string; telegram?: boolean }>('notify', {})
  return n.telegram && n.token ? n.token : ''
}
export const saveToken = (token: string) => save('j:collector', { token })

export async function api<T>(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<T> {
  const base = serverUrl()
  if (!base) throw new ServerError(0, 'no_server')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30_000)
  let res: Response
  try {
    res = await fetch(base + path, {
      method,
      headers: { ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}), ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
  } catch {
    throw new ServerError(0, 'network')
  } finally {
    clearTimeout(timer)
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: BridgeErrorCode | 'not-readonly'; message?: string }
  if (!res.ok) throw new ServerError(res.status, data.error || 'server', data.code, data.message)
  return data as T
}

// ---------- шифрование ключа биржи для сервера ----------

const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
function unb64u(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
const enc = new TextEncoder()

async function sha256hex(text: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)))
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Шифрует ключ и секрет биржи открытым ключом сервера: ECDH P-256 с одноразовой парой → HKDF-SHA256 →
 * AES-256-GCM. Сообщение привязано к ключу этого устройства: от имени другого устройства сервер его
 * не примет. Формат: открытый ключ отправителя (65 байт) ‖ nonce (12) ‖ шифртекст; разбирает его
 * Vault.Unbox в server/alerts/journal_vault.go.
 */
export async function sealKey(serverKey: string, apiKey: string, secret: string, token: string): Promise<string> {
  const serverRaw = unb64u(serverKey)
  const server = await crypto.subtle.importKey('raw', serverRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const ephRaw = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey))
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: server }, eph.privateKey, 256)
  const salt = new Uint8Array(ephRaw.length + serverRaw.length)
  salt.set(ephRaw)
  salt.set(serverRaw, ephRaw.length)
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('tvx-journal/key/v1') }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const aad = enc.encode(await sha256hex(token))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, aes, enc.encode(JSON.stringify({ k: apiKey, s: secret }))))
  const out = new Uint8Array(ephRaw.length + nonce.length + ct.length)
  out.set(ephRaw)
  out.set(nonce, ephRaw.length)
  out.set(ct, ephRaw.length + nonce.length)
  return b64u(out)
}
