<script setup lang="ts">
import { computed } from 'vue'
import { EXCHANGES } from '../core/protocol'
import { t } from '../lib/i18n'
import { prefs, state } from '../store/journal'
import { defaultAccounts, pickAccounts, shownAccounts } from '../store/view'

/**
 * Выбор источников: счета бирж и журналы тестов. Без modelValue — общий выбор журнала (шапка,
 * список сделок, календарь, риск); с ним — выбор одной доски, у которой пустой набор значит «как в шапке».
 * Пустой общий набор — все настоящие счета: тесты в общий итог сами не подмешиваются.
 */
const props = defineProps<{ modelValue?: string[] }>()
const emit = defineEmits<{ 'update:modelValue': [v: string[]] }>()

const own = computed(() => props.modelValue !== undefined)
const current = computed(() => (own.value ? (props.modelValue!.length ? pickAccounts(props.modelValue!) : shownAccounts.value) : shownAccounts.value))
const on = (id: string) => current.value.includes(id)

function toggle(id: string) {
  const set = new Set(current.value)
  if (set.has(id)) set.delete(id)
  else set.add(id)
  // набор, совпавший с тем, что и так действует по умолчанию, хранится пустым
  const base = own.value ? shownAccounts.value : defaultAccounts()
  const same = !set.size || (set.size === base.length && base.every((x) => set.has(x)))
  const next = same ? [] : state.accounts.map((a) => a.id).filter((x) => set.has(x))
  if (own.value) emit('update:modelValue', next)
  else prefs.accounts = next
}
const real = computed(() => state.accounts.filter((a) => !a.test))
const books = computed(() => state.accounts.filter((a) => a.test))
</script>

<template>
  <div v-if="state.accounts.length > 1" class="acct-chips" role="group" :aria-label="t('Счета и журналы тестов')">
    <button v-for="a in real" :key="a.id" class="achip" :class="{ on: on(a.id) }" :aria-pressed="on(a.id)" @click="toggle(a.id)">
      <i class="ex" :class="a.exchange" :title="EXCHANGES.find((x) => x.id === a.exchange)?.name" />{{ a.label }}
    </button>
    <i v-if="real.length && books.length" class="achip-sep" />
    <button v-for="a in books" :key="a.id" class="achip test" :class="{ on: on(a.id) }" :aria-pressed="on(a.id)" :title="t('Журнал тестов')" @click="toggle(a.id)">
      <i class="bk" :style="{ background: a.color }" />{{ a.label }}
    </button>
  </div>
</template>
