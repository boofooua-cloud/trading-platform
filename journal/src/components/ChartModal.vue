<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { t } from '../lib/i18n'
import { tvxHome, ui } from '../store/view'

/**
 * График tvx в окне поверх журнала — без перехода в другую вкладку. Терминал открывается во
 * встроенном режиме (?embed): показывает сделку или запись журнала тестов и ничего не сохраняет,
 * так что рабочее место в самом терминале остаётся как было.
 */
const src = computed(() => (ui.chart ? tvxHome() + '?embed=1' + ui.chart.hash : ''))

function close() {
  ui.chart = null
}
function onKey(e: KeyboardEvent) {
  // окно закрыто — клавиша не наша: Esc достаётся карточке сделки и диалогам
  if (e.key === 'Escape' && ui.chart) {
    e.stopPropagation()
    close()
  }
}
/** Esc внутри графика, которому там нечего закрывать, приходит сюда сообщением */
function onMessage(e: MessageEvent) {
  if (e.origin === location.origin && (e.data as { tvx?: string } | null)?.tvx === 'close') close()
}
onMounted(() => {
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('message', onMessage)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
  window.removeEventListener('message', onMessage)
})
</script>

<template>
  <div v-if="ui.chart" class="cm-back" @pointerdown.self="close">
    <div class="cm" role="dialog" :aria-label="ui.chart.title">
      <header class="cm-head">
        <Icon name="chart" :size="18" />
        <b class="cm-title">{{ ui.chart.title }}</b>
        <span class="muted cm-note">{{ t('просмотр: изменения здесь не сохраняются') }}</span>
        <span class="grow" />
        <a class="btn" :href="ui.chart.link" target="_blank" rel="noopener" :title="t('Открыть в терминале tvx в отдельной вкладке')"><Icon name="external" :size="16" /><span class="cm-ext">{{ t('В терминале') }}</span></a>
        <button class="btn" :aria-label="t('Закрыть')" @click="close"><Icon name="x" /></button>
      </header>
      <iframe class="cm-frame" :src="src" :title="ui.chart.title" allow="clipboard-write; fullscreen" />
    </div>
  </div>
</template>

<style>
.cm-back {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  padding: 3vh 3vw;
  background: rgba(0, 0, 0, 0.55);
}
.cm {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow);
  overflow: hidden;
}
.cm-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 6px 6px 14px;
  border-bottom: 1px solid var(--border);
}
.cm-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cm-note {
  font-size: 12px;
  white-space: nowrap;
}
.cm-head .btn {
  text-decoration: none;
}
.cm-frame {
  flex: 1;
  min-height: 0;
  width: 100%;
  border: 0;
  background: var(--bg);
}
@media (max-width: 719px) {
  .cm-back {
    padding: 0;
  }
  .cm {
    border: 0;
    border-radius: 0;
    padding-top: env(safe-area-inset-top);
  }
  .cm-note,
  .cm-ext {
    display: none;
  }
}
</style>
