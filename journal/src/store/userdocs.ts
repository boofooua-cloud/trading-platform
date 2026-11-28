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
