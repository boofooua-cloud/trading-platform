import { watch } from 'vue'
import { bridgeConfig } from '../bridge/client'
import { prefs, state } from './journal'
import { cloud } from './sync'

/**
 * Передаёт мосту настройки фоновой работы и держит их в актуальном виде: код синхронизации
 * (чтобы мост сам выгружал сделки для других устройств, когда журнал закрыт), глубину истории
 * (общую — для новых счетов — и свою у каждого счёта) и счета, удалённые из журнала.
 */
const localIds = () => state.accounts.filter((a) => a.local && !a.demo).map((a) => a.id)

export function startBridgeConfig() {
  watch(
    () => [state.bridge, cloud.code, cloud.relays.join(' '), prefs.depthDays, JSON.stringify(prefs.depths), localIds().join(' '), state.removed.join(' ')],
    () => {
      if (state.bridge !== 'ready') return
      // счёт, который журнал видит впервые, получает общую глубину — дальнейшая смена общей его не трогает
      for (const id of localIds()) prefs.depths[id] ??= prefs.depthDays
      bridgeConfig({
        sync: cloud.code ? { code: cloud.code, relays: cloud.relays.filter((u) => u.startsWith('wss://')) } : null,
        depthDays: prefs.depthDays,
        depths: Object.fromEntries(localIds().map((id) => [id, prefs.depths[id]])),
        removed: [...state.removed],
      }).catch(() => {})
    },
    { immediate: true },
  )
}
