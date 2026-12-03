/**
 * Настройки пользователя, которые синхронизируются между устройствами целиком, одним документом
 * каждая: доски, правила риска и прочие настройки, заметки. Модуль, владеющий данными, записывает
 * сюда, как их взять и как принять присланные; синхронизация (sync.ts) публикует их как «u:имя».
 */
export interface UserDoc {
  /** содержимое на этом устройстве; undefined — публиковать нечего */
  get(): unknown
  /** принять присланное с другого устройства */
  set(v: unknown): void
}

export const USER_DOCS: Record<string, UserDoc> = {}

export function registerUserDoc(name: string, doc: UserDoc) {
  USER_DOCS[name] = doc
}

/**
 * Семейство документов с общим началом имени — по одному на запись (журнал тестов: «test-<id>»).
 * Каждая запись синхронизируется отдельно: правка одной не пересылает остальные.
 */
export interface UserDocFamily {
  prefix: string
  /** идентификаторы записей, у которых есть что публиковать (в том числе отметки об удалении) */
  ids(): string[]
  get(id: string): unknown
  set(id: string, v: unknown): void
}

const FAMILIES: UserDocFamily[] = []

export function registerUserDocFamily(f: UserDocFamily) {
  FAMILIES.push(f)
}

/** Документ по имени: отдельный или запись семейства */
export function userDoc(name: string): UserDoc | undefined {
  if (USER_DOCS[name]) return USER_DOCS[name]
  const f = FAMILIES.find((x) => name.startsWith(x.prefix))
  if (!f) return undefined
  const id = name.slice(f.prefix.length)
  return { get: () => f.get(id), set: (v) => f.set(id, v) }
}

/** Имена всех документов, которые есть на этом устройстве */
export function userDocNames(): string[] {
  const out = Object.entries(USER_DOCS).filter(([, d]) => d.get() !== undefined).map(([name]) => name)
  for (const f of FAMILIES) for (const id of f.ids()) out.push(f.prefix + id)
  return out
}
