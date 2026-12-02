<script setup lang="ts">
import { EXCHANGES } from '../core/protocol'
import { t } from '../lib/i18n'
import { prefs, state } from '../store/journal'

/** Выбор счетов для списка сделок, журнала и риска: все отмечены — то же, что ни одного */
function toggle(id: string) {
  const set = new Set(prefs.accounts.length ? prefs.accounts : state.accounts.map((a) => a.id))
  if (set.has(id)) set.delete(id)
  else set.add(id)
  prefs.accounts = set.size === state.accounts.length || !set.size ? [] : [...set]
}
const on = (id: string) => !prefs.accounts.length || prefs.accounts.includes(id)
</script>

<template>
  <div v-if="state.accounts.length > 1 && !prefs.tests" class="acct-chips" role="group" :aria-label="t('Счета')">
    <button v-for="a in state.accounts" :key="a.id" class="achip" :class="{ on: on(a.id) }" :aria-pressed="on(a.id)" @click="toggle(a.id)">
      <i class="ex" :class="a.exchange" :title="EXCHANGES.find((x) => x.id === a.exchange)?.name" />{{ a.label }}
    </button>
  </div>
</template>
