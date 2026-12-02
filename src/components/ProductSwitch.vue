<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'

/**
 * Переключатель между двумя частями tvx — графиками (терминал) и журналом сделок.
 *
 * Это разные сборки, поэтому вторая половина — обычная ссылка. Переключатель один на оба приложения
 * и стоит в них на одном месте (слева в шапке), чтобы было видно: у tvx две части и вот где между
 * ними переходят. Подписи передаёт приложение — у терминала и журнала свои словари.
 *
 * У каждой части — её логотип (те же рисунки, что в public/icon.svg и journal/public/icon.svg; здесь они
 * повторены, потому что сборки раздельные и чужой файл значка при разработке недоступен).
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

const ITEMS = ['charts', 'journal'] as const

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
    <component
      :is="id === current ? 'span' : 'a'"
      v-for="id in ITEMS"
      :key="id"
      class="psw-i"
      :class="{ on: id === current }"
      :href="id === current ? undefined : href"
      :aria-current="id === current ? 'page' : undefined"
      :title="id === current ? labels[id] : hint"
      :data-product="id"
    >
      <svg class="psw-logo" viewBox="0 0 512 512" aria-hidden="true">
        <rect width="512" height="512" rx="112" fill="#ffffff" stroke="#e1e5eb" stroke-width="4" />
        <g v-if="id === 'charts'" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="40">
          <path d="M90 170h120M150 170v190" stroke="#1c2230" />
          <path d="M206 250l56 110 56-110" stroke="#2f6fe4" />
          <path d="M330 250l96 110" stroke="#e0445c" />
          <path d="M426 190l-96 170" stroke="#ffffff" stroke-width="66" />
          <path d="M426 190l-96 170" stroke="#12997a" />
          <path d="M372 180h56v56" stroke="#12997a" />
        </g>
        <g v-else fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="44">
          <path d="M132 372v-64" stroke="#e0445c" />
          <path d="M226 372v-120" stroke="#1c2230" />
          <path d="M320 372v-84" stroke="#2f6fe4" />
          <path d="M414 372v-196" stroke="#12997a" />
        </g>
      </svg>
      <span class="psw-t">{{ labels[id] }}</span>
    </component>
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
  gap: 6px;
  height: 26px;
  padding: 0 8px 0 4px;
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
.psw-logo {
  flex: none;
  width: 20px;
  height: 20px;
}
a.psw-i .psw-logo {
  opacity: 0.8;
}
a.psw-i:hover .psw-logo {
  opacity: 1;
}
/* тесно: текущая часть — логотипом, вторая — названием */
.compact .on .psw-t,
.compact a.psw-i .psw-logo {
  display: none;
}
.compact .psw-i {
  padding: 0 7px;
}
.compact .psw-i.on {
  padding: 0 4px;
}
.block {
  display: flex;
}
.block .psw-i {
  flex: 1;
  height: 32px;
}
</style>
