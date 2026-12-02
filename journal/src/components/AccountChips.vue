<script setup lang="ts">
import { EXCHANGES } from '../core/protocol'
import { t } from '../lib/i18n'
import { tests } from '../../../src/stores/tests'
import { prefs, state } from '../store/journal'
import { shownBooks, toggleBook } from '../store/view'

/**
 * С чем работаем: счета — для сделок с биржи, журналы тестов — в режиме «Тесты · R».
 * Выбор действует на список сделок, журнал и риск: все отмечены — то же, что ни одного.
 */
function toggle(id: string) {
  const set = new Set(prefs.accounts.length ? prefs.accounts : state.accounts.map((a) => a.id))
  if (set.has(id)) set.delete(id)
  else set.add(id)
  prefs.accounts = set.size === state.accounts.length || !set.size ? [] : [...set]
}
const on = (id: string) => !prefs.accounts.length || prefs.accounts.includes(id)
</script>

<template>
  <div v-if="prefs.tests && tests.books.length > 1" class="acct-chips" role="group" :aria-label="t('Журналы тестов')">
    <button v-for="b in tests.books" :key="b.id" class="achip test" :class="{ on: shownBooks().includes(b.id) }" :aria-pressed="shownBooks().includes(b.id)" :title="t('Журнал тестов')" @click="toggleBook(b.id)">
      <i class="bk" :style="{ background: b.color }" />{{ b.name }}
    </button>
  </div>
  <div v-else-if="state.accounts.length > 1 && !prefs.tests" class="acct-chips" role="group" :aria-label="t('Счета')">
    <button v-for="a in state.accounts" :key="a.id" class="achip" :class="{ on: on(a.id) }" :aria-pressed="on(a.id)" @click="toggle(a.id)">
      <i class="ex" :class="a.exchange" :title="EXCHANGES.find((x) => x.id === a.exchange)?.name" />{{ a.label }}
    </button>
  </div>
</template>

<style scoped>
.bk {
  width: 8px;
  height: 8px;
  border-radius: 3px;
  flex: none;
}
</style>
