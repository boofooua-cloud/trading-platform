<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import Icon from './Icon.vue'

/**
 * Переключатель между двумя частями tvx — графиками (терминал) и журналом сделок.
 *
 * Это разные сборки, поэтому вторая половина — обычная ссылка. Переключатель один на оба приложения
 * и стоит в них на одном месте (слева в шапке), чтобы было видно: у tvx две части и вот где между
 * ними переходят. Подписи передаёт приложение — у терминала и журнала свои словари.
 */
const props = defineProps<{
  current: 'charts' | 'journal'
  /** адрес второй части */
  href: string
  labels: { charts: string; journal: string }
  /** подсказка у ссылки на вторую часть */
  hint: string
  /** подпись для читалок экрана */
  label: string
  /** при окне уже этого у текущей части остаётся только значок: место нужнее названию той, куда можно перейти */
  compactBelow?: number
  /** во всю ширину — для меню */
  block?: boolean
}>()

const ITEMS = [
  { id: 'charts', icon: 'chart' },
  { id: 'journal', icon: 'trendUp' },
] as const

const compact = ref(false)
if (props.compactBelow) {
  const mq = matchMedia(`(max-width: ${props.compactBelow - 1}px)`)
  const sync = () => (compact.value = mq.matches)
  sync()
  mq.addEventListener('change', sync)
  onBeforeUnmount(() => mq.removeEventListener('change', sync))
}
</script>

<template>
  <nav class="psw" :class="{ compact, block }" :aria-label="label">
    <template v-for="x in ITEMS" :key="x.id">
      <span v-if="x.id === current" class="psw-i on" aria-current="page" :title="labels[x.id]">
        <Icon :name="x.icon" :size="16" /><span class="psw-t">{{ labels[x.id] }}</span>
      </span>
      <a v-else class="psw-i" :href="href" :title="hint" :data-product="x.id">
        <Icon :name="x.icon" :size="16" /><span class="psw-t">{{ labels[x.id] }}</span>
      </a>
    </template>
  </nav>
</template>

<style scoped>
.psw {
  display: inline-flex;
  flex: none;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.psw-i {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  color: var(--muted);
  text-decoration: none;
  cursor: default;
}
a.psw-i {
  cursor: pointer;
}
a.psw-i:hover {
  color: var(--text);
  background: var(--hover);
}
.psw-i.on {
  color: var(--sel);
  background: var(--sel-bg);
}
/* тесно: текущая часть — значком, вторая — названием */
.compact .on .psw-t,
.compact a.psw-i .icon {
  display: none;
}
.compact .psw-i {
  padding: 0 6px;
}
.block {
  display: flex;
}
.block .psw-i {
  flex: 1;
  height: 32px;
}
</style>
