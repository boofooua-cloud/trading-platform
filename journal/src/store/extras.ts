import { reactive, watch } from 'vue'
import type { RiskRules, RuleId } from '../core/risk'
import { newId } from '../lib/catalog'
import { kvGet, kvSet } from './db'
import { state } from './journal'
import { registerUserDoc } from './userdocs'

/**
 * Настройки и записи пользователя помимо сделок: правила риска, начало недели, заметки к периодам
 * (день, неделя, месяц) и отдельные заметки. Хранятся на устройстве и синхронизируются.
 */
export const settings = reactive({
  /** 0 — неделя с понедельника, 6 — с воскресенья */
  weekStart: 0 as 0 | 6,
  rules: {} as RiskRules,
})

/** Заметки к периодам: «d:2026-11-27», «w:2026-11-23», «m:2026-11» → текст */
export const periodNotes = reactive<Record<string, string>>({})

export interface FreeNote {
  id: string
  /** мс, дата заметки */
  at: number
  title: string
  text: string
  tags: string[]
}
export const freeNotes = reactive<Record<string, FreeNote>>({})

const RULES: RuleId[] = ['dayLossPct', 'dayLossUsd', 'tradeLossPct', 'tradeLossUsd', 'maxTrades', 'maxLossStreak']

function cleanRules(raw: unknown): RiskRules {
  const out: RiskRules = {}
  const r = (raw ?? {}) as Record<string, unknown>
  for (const k of RULES) {
    const v = r[k]
    if (typeof v === 'number' && isFinite(v) && v > 0) out[k] = v
  }
  return out
}

function cleanFreeNote(raw: unknown): FreeNote | null {
  const n = (raw ?? {}) as Partial<FreeNote>
  if (typeof n.id !== 'string' || !n.id) return null
  return {
    id: n.id.slice(0, 40),
    at: Number(n.at) || 0,
    title: String(n.title ?? '').slice(0, 120),
    text: String(n.text ?? '').slice(0, 20_000),
    tags: Array.isArray(n.tags) ? n.tags.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 32)).slice(0, 12) : [],
  }
}

const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v))
let loaded = false

function replace(target: Record<string, unknown>, next: Record<string, unknown>) {
  for (const k of Object.keys(target)) if (!(k in next)) delete target[k]
  Object.assign(target, next)
}

export async function initExtras() {
  const [s, p, f] = await Promise.all([kvGet<Record<string, unknown>>('settings'), kvGet<Record<string, string>>('pnotes'), kvGet<Record<string, unknown>>('jnotes')])
  if (s) {
    settings.weekStart = s.weekStart === 6 ? 6 : 0
    settings.rules = cleanRules(s.rules)
  }
  Object.assign(periodNotes, p ?? {})
  for (const raw of Object.values(f ?? {})) {
    const n = cleanFreeNote(raw)
    if (n) freeNotes[n.id] = n
  }
  loaded = true

  let timer = 0
  const save = () => {
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      kvSet('settings', plain(settings))
      kvSet('pnotes', plain(periodNotes))
      kvSet('jnotes', plain(freeNotes))
      state.rev++
    }, 400)
  }
  watch([settings, periodNotes, freeNotes], save, { deep: true })

  registerUserDoc('prefs', {
    get: () => (loaded ? plain(settings) : undefined),
    set(v) {
      const r = (v ?? {}) as Record<string, unknown>
      settings.weekStart = r.weekStart === 6 ? 6 : 0
      settings.rules = cleanRules(r.rules)
    },
  })
  registerUserDoc('pnotes', {
    get: () => (loaded && Object.keys(periodNotes).length ? plain(periodNotes) : undefined),
    set(v) {
      if (!v || typeof v !== 'object') return
      const next: Record<string, string> = {}
      for (const [k, text] of Object.entries(v as Record<string, unknown>)) if (/^[dwm]:\d{4}-\d{2}(-\d{2})?$/.test(k) && typeof text === 'string' && text.trim()) next[k] = text.slice(0, 8000)
      replace(periodNotes, next)
    },
  })
  registerUserDoc('notes', {
    get: () => (loaded && Object.keys(freeNotes).length ? plain(freeNotes) : undefined),
    set(v) {
      if (!v || typeof v !== 'object') return
      const next: Record<string, FreeNote> = {}
      for (const raw of Object.values(v as Record<string, unknown>)) {
        const n = cleanFreeNote(raw)
        if (n) next[n.id] = n
      }
      replace(freeNotes, next)
    },
  })
}

export function setPeriodNote(key: string, text: string) {
  if (text.trim()) periodNotes[key] = text.slice(0, 8000)
  else delete periodNotes[key]
}

export function addFreeNote(at = Date.now()): FreeNote {
  const n: FreeNote = { id: newId(), at, title: '', text: '', tags: [] }
  freeNotes[n.id] = n
  return freeNotes[n.id]
}

export function removeFreeNote(id: string) {
  delete freeNotes[id]
}
