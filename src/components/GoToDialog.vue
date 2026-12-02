<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import Modal from './Modal.vue'
import { app, activeIndex, paneCount } from '../stores/app'
import { allCharts, chartAt } from '../chart/registry'
import { tzOffsetSec } from '../lib/timezone'
import { t } from '../lib/i18n'

const input = ref<HTMLInputElement>()
const pad = (n: number) => String(n).padStart(2, '0')
// по умолчанию — то, что сейчас в центре активного графика, иначе «сейчас»; время — как на шкале графиков
const start = new Date((chartAt(activeIndex.value)?.viewedWallTime() ?? Date.now() / 1000 + tzOffsetSec(app.view.tz)) * 1000)
const date = ref(`${start.getUTCFullYear()}-${pad(start.getUTCMonth() + 1)}-${pad(start.getUTCDate())}`)
const time = ref(`${pad(start.getUTCHours())}:${pad(start.getUTCMinutes())}`)
/** все окна раскладки или только активное */
const all = ref(app.gotoAll)

onMounted(() => nextTick(() => input.value?.focus()))

function close() {
  app.gotoOpen = false
}
function go() {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.value)
  if (!d) return
  const tm = /^(\d{1,2}):(\d{2})/.exec(time.value)
  const wall = Date.UTC(+d[1], +d[2] - 1, +d[3], tm ? +tm[1] : 0, tm ? +tm[2] : 0) / 1000
  if (!isFinite(wall)) return
  app.gotoAll = all.value
  const charts = all.value ? allCharts() : [chartAt(activeIndex.value)]
  for (const c of charts) c?.goToDate(wall)
  close()
}
</script>

<template>
  <Modal :title="t('Перейти к дате')" :width="320" @close="close">
    <form class="gt" @submit.prevent="go">
      <div class="gt-row">
        <input ref="input" v-model="date" class="field" type="date" required :aria-label="t('Дата')" />
        <input v-model="time" class="field gt-time" type="time" :aria-label="t('Время')" />
      </div>
      <label v-if="paneCount > 1" class="check"><input v-model="all" type="checkbox" />{{ t('Во всех окнах раскладки') }}</label>
      <p class="hint">{{ t('Время — как на шкале графика. Работает на любом интервале: свечи вокруг даты загрузятся сразу.') }}</p>
      <button class="btn primary" type="submit">{{ t('Перейти') }}</button>
    </form>
  </Modal>
</template>

<style scoped>
.gt {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px 14px;
}
.gt-row {
  display: flex;
  gap: 8px;
}
.gt-row .field {
  flex: 1;
  min-width: 0;
}
.gt-time {
  max-width: 110px;
}
.check {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 13px;
}
.hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
</style>
