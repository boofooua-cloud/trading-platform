<script setup lang="ts">
import { computed } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { t } from '../lib/i18n'
import { closeTip, currentTip, holdTip, keepTip, setTipsEnabled, stepTip, tipPlace, tips } from '../store/tips'
import { ui, type Tab } from '../store/view'

// Подсказка дня: небольшая карточка в углу, а не окно — работе с журналом не мешает и фокус не забирает.
// Правила показа — store/tips.ts, сами подсказки — lib/tips.ts.
const tip = currentTip
const TAB_NAMES: Record<Tab, () => string> = {
  board: () => t('Сводка'),
  trades: () => t('Сделки'),
  journal: () => t('Журнал'),
  risk: () => t('Риск'),
  tests: () => t('Тесты'),
  notes: () => t('Заметки'),
  accounts: () => t('Счета'),
}
/** раздел, о котором подсказка, если сейчас открыт другой */
const goTab = computed(() => (tip.value?.tab && tip.value.tab !== ui.tab ? tip.value.tab : null))

function openTab() {
  if (!goTab.value) return
  keepTip()
  ui.tab = goTab.value
}
</script>

<template>
  <aside v-if="tip" class="daytip" role="complementary" :aria-label="t('Подсказка дня')" @pointerenter="holdTip(true)" @pointerleave="holdTip(false)" @focusin="holdTip(true)" @focusout="holdTip(false)">
    <header>
      <span class="ico"><Icon :name="tip.icon" :size="16" /></span>
      <span class="label">{{ t('Подсказка дня') }}</span>
      <span class="place">{{ tipPlace.n }} / {{ tipPlace.of }}</span>
      <button class="btn sm" :title="t('Предыдущая подсказка')" :aria-label="t('Предыдущая подсказка')" @click="stepTip(-1)"><Icon name="prev" :size="16" /></button>
      <button class="btn sm" :title="t('Следующая подсказка')" :aria-label="t('Следующая подсказка')" @click="stepTip(1)"><Icon name="next" :size="16" /></button>
      <button class="btn sm" :title="t('Закрыть')" :aria-label="t('Закрыть')" @click="closeTip"><Icon name="x" :size="16" /></button>
    </header>
    <div :key="tip.id" class="tip-body" aria-live="polite">
      <h3>{{ tip.title() }}</h3>
      <p>{{ tip.text() }}</p>
    </div>
    <footer>
      <button v-if="goTab" class="link" @click="openTab"><Icon name="next" :size="15" />{{ t('Открыть раздел «{name}»', { name: TAB_NAMES[goTab]() }) }}</button>
      <span v-else />
      <button v-if="tips.enabled" class="link quiet" :title="t('Карточка перестанет появляться сама. Подсказки останутся под лампочкой в шапке')" @click="(setTipsEnabled(false), closeTip())">{{ t('Не показывать') }}</button>
      <button v-else class="link quiet" :title="t('Раз в день карточка будет появляться сама')" @click="setTipsEnabled(true)">{{ t('Показывать каждый день') }}</button>
    </footer>
  </aside>
</template>

<style scoped>
.daytip {
  position: fixed;
  left: 16px;
  bottom: 16px;
  /* ниже окон и карточки сделки */
  z-index: 30;
  width: min(360px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 8px 10px 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  box-shadow: var(--shadow);
}
/* телефон: над нижней панелью разделов */
@media (max-width: 899px) {
  .daytip {
    left: calc(8px + env(safe-area-inset-left));
    right: calc(8px + env(safe-area-inset-right));
    bottom: calc(64px + env(safe-area-inset-bottom));
    width: auto;
  }
}
header {
  display: flex;
  align-items: center;
  gap: 2px;
}
.ico {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  margin-right: 6px;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent);
  flex: none;
}
.label {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.place {
  margin-right: 4px;
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tip-body {
  padding-right: 4px;
}
h3 {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.3;
}
p {
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--text);
  user-select: text;
}
footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-right: 4px;
}
.link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--accent);
}
.link:hover {
  text-decoration: underline;
}
.link.quiet {
  font-weight: 400;
  color: var(--muted);
}
</style>

<style>
.tip-enter-active,
.tip-leave-active {
  transition:
    opacity 0.22s,
    transform 0.22s;
}
.tip-enter-from,
.tip-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
@media (prefers-reduced-motion: reduce) {
  .tip-enter-active,
  .tip-leave-active {
    transition: none;
  }
}
</style>
