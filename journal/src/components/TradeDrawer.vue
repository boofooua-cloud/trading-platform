<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { EXCHANGES } from '../core/protocol'
import { netOf } from '../core/types'
import { fmtDateTime, fmtMoney, fmtPrice, fmtQty, fmtSpan } from '../lib/format'
import { t } from '../lib/i18n'
import { allCats, allExits, allTags, notes, setNote } from '../store/journal'
import { accountOf, openTradeChart, pickAccounts, testEntryOf, tradesOf, ui, unit } from '../store/view'
import { isTestAcct } from '../core/types'
import TagEditor from './TagEditor.vue'

/** Боковая карточка сделки: цифры, метки, заметка, переход на график tvx */
// сделку могли открыть с любой доски — ищем среди всех счетов
const trade = computed(() => (ui.open ? (tradesOf(pickAccounts([])).find((x) => x.id === ui.open) ?? null) : null))
const account = computed(() => (trade.value ? accountOf(trade.value.acct) : undefined))
/** сделка журнала тестов: позиция с сохранённого графика, результат в R */
const isTest = computed(() => !!trade.value && isTestAcct(trade.value.acct))
/** запись сделана с сохранённых графиков — откроется так же, как была сохранена */
const hasScene = computed(() => !!trade.value && isTest.value && !!testEntryOf(trade.value.id)?.sc)
const note = computed(() => (trade.value ? notes[trade.value.id] : undefined))
const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')

const text = ref('')
const out = ref('')
watch(
  trade,
  (x) => {
    text.value = x ? (notes[x.id]?.text ?? '') : ''
    out.value = x ? (notes[x.id]?.out ?? '') : ''
  },
  { immediate: true },
)

let timer = 0
/** Текст сохраняется с небольшой задержкой, пока его набирают */
function saveText() {
  clearTimeout(timer)
  const x = trade.value
  if (!x) return
  timer = window.setTimeout(() => setNote(x, { text: text.value, out: out.value }), 400)
}
function flushText() {
  clearTimeout(timer)
  if (trade.value && ((note.value?.text ?? '') !== text.value || (note.value?.out ?? '') !== out.value)) setNote(trade.value, { text: text.value, out: out.value })
}
const setTags = (tags: string[]) => trade.value && setNote(trade.value, { tags })
const setExits = (exits: string[]) => trade.value && setNote(trade.value, { exits })
const setCat = (cat: string) => trade.value && setNote(trade.value, { cat })

/** Цены плана (стоп, тейк): пустое поле убирает цену */
function setPlan(key: 'sl' | 'tp', e: Event) {
  const x = trade.value
  if (!x) return
  const v = parseFloat((e.target as HTMLInputElement).value.replace(/\s/g, '').replace(',', '.'))
  setNote(x, { [key]: isFinite(v) && v > 0 ? v : undefined })
}
/** отношение прибыли к риску по плану */
const planRR = computed(() => {
  const x = trade.value
  const n = note.value
  if (!x || !n?.sl || !n.tp || !x.entry) return ''
  const risk = Math.abs(x.entry - n.sl)
  return risk ? (Math.abs(n.tp - x.entry) / risk).toFixed(2) : ''
})
/** График сделки — в окне поверх журнала */
function showChart() {
  const x = trade.value
  if (!x) return
  flushText()
  openTradeChart(x)
}

function close() {
  flushText()
  ui.open = ''
}
function onKey(e: KeyboardEvent) {
  // пока поверх открыт график, Esc закрывает его, а не карточку
  if (e.key === 'Escape' && ui.open && !ui.chart) close()
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  flushText()
})
</script>

<template>
  <div v-if="trade" class="dr-back" @pointerdown.self="close">
    <aside class="dr" role="dialog" :aria-label="t('Сделка')">
      <header class="dr-head">
        <div class="dr-title">
          <b>{{ trade.sym }}</b>
          <span class="pill" :class="trade.side > 0 ? 'long' : 'short'">{{ trade.side > 0 ? 'Long' : 'Short' }}</span>
        </div>
        <button class="btn" :aria-label="t('Закрыть')" @click="close"><Icon name="x" /></button>
      </header>
      <div class="dr-body scroll">
        <div class="dr-net">
          <div class="cap">{{ trade.close ? t('Результат сделки') : t('Зафиксировано к этому моменту') }}</div>
          <div class="hero-num" :class="tone(netOf(trade))">{{ fmtMoney(netOf(trade)) }} <small>{{ unit() }}</small></div>
          <div class="muted dr-acct">
            <span class="tag" :class="account?.exchange">{{ EXCHANGES.find((x) => x.id === account?.exchange)?.name }}</span>
            {{ account?.label }}
          </div>
        </div>

        <p v-if="trade.partial" class="warn">{{ t('Начало этой сделки не попало в загруженную историю: цена входа неизвестна, результат неполный. В статистике она не учитывается.') }}</p>

        <button class="btn primary dr-chart" @click="showChart"><Icon name="chart" :size="18" /> {{ hasScene ? t('Открыть сохранённый график') : t('Открыть на графике tvx') }}</button>

        <section v-if="!isTest">
          <h4>{{ t('План: стоп и тейк') }}</h4>
          <div class="dr-plan">
            <label>
              <span class="muted">{{ t('Стоп') }}</span>
              <input class="field" inputmode="decimal" autocomplete="off" :value="note?.sl ?? ''" :placeholder="t('цена')" @change="setPlan('sl', $event)" />
            </label>
            <label>
              <span class="muted">{{ t('Тейк') }}</span>
              <input class="field" inputmode="decimal" autocomplete="off" :value="note?.tp ?? ''" :placeholder="t('цена')" @change="setPlan('tp', $event)" />
            </label>
            <span v-if="planRR" class="muted dr-rr">R/R {{ planRR }}</span>
          </div>
          <p class="muted dr-hint">{{ t('Биржа не сообщает стоп и тейк. Запишите их — и на графике сделка будет видна целиком: вход, выход, стоп и тейк.') }}</p>
        </section>

        <dl class="dr-grid">
          <div>
            <dt>{{ t('Вход') }}</dt>
            <dd>{{ trade.entry ? fmtPrice(trade.entry) : '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('Выход') }}</dt>
            <dd>{{ trade.exit ? fmtPrice(trade.exit) : '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('Объём') }}</dt>
            <dd>{{ fmtQty(trade.qty) }}</dd>
          </div>
          <div>
            <dt>{{ t('Стоимость позиции') }}</dt>
            <dd>{{ fmtMoney(trade.entry * trade.qty, { sign: false }) }}</dd>
          </div>
          <div>
            <dt>{{ t('Открыта') }}</dt>
            <dd>{{ fmtDateTime(trade.open) }}</dd>
          </div>
          <div>
            <dt>{{ t('Закрыта') }}</dt>
            <dd>{{ trade.close ? fmtDateTime(trade.close) : t('ещё открыта') }}</dd>
          </div>
          <div>
            <dt>{{ t('Длилась') }}</dt>
            <dd>{{ fmtSpan(((trade.close || ui.now) - trade.open) / 1000) }}</dd>
          </div>
          <div>
            <dt>{{ t('Исполнений') }}</dt>
            <dd>{{ trade.fills }}</dd>
          </div>
        </dl>

        <dl class="dr-sum">
          <div>
            <dt>{{ t('По ценам') }}</dt>
            <dd :class="tone(trade.gross)">{{ fmtMoney(trade.gross) }}</dd>
          </div>
          <div>
            <dt>{{ t('Комиссии') }}</dt>
            <dd>{{ fmtMoney(-trade.fee) }}</dd>
          </div>
          <div>
            <dt>{{ t('Фандинг') }}</dt>
            <dd>{{ fmtMoney(trade.funding) }}</dd>
          </div>
          <div class="sum-total">
            <dt>{{ t('Итого') }}</dt>
            <dd :class="tone(netOf(trade))">{{ fmtMoney(netOf(trade)) }}</dd>
          </div>
        </dl>

        <section>
          <h4>{{ t('Причины входа') }}</h4>
          <TagEditor :model-value="note?.tags ?? []" :suggestions="allTags" :placeholder="t('причина входа')" @update:model-value="setTags" />
        </section>

        <section>
          <h4>{{ t('Причины выхода') }}</h4>
          <TagEditor :model-value="note?.exits ?? []" :suggestions="allExits" :placeholder="t('причина выхода')" @update:model-value="setExits" />
        </section>

        <section>
          <h4>{{ t('Категория') }}</h4>
          <div class="dr-cats">
            <button v-for="c in allCats" :key="c" class="tagchip" :class="{ on: note?.cat === c }" @click="setCat(note?.cat === c ? '' : c)">{{ c }}</button>
            <input class="field tag-in" maxlength="32" :value="note?.cat && !allCats.includes(note.cat) ? note.cat : ''" :placeholder="t('новая категория')" :aria-label="t('Категория сделки')" @change="(setCat(($event.target as HTMLInputElement).value), (($event.target as HTMLInputElement).value = ''))" />
          </div>
        </section>

        <section>
          <h4>{{ t('Описание') }}</h4>
          <textarea v-model="text" class="field note" rows="3" maxlength="4000" :placeholder="t('Почему вошёл: что увидел на графике, какой был план')" @input="saveText" @blur="flushText" />
        </section>

        <section>
          <h4>{{ t('Вывод') }}</h4>
          <textarea v-model="out" class="field note" rows="3" maxlength="4000" :placeholder="t('Что получилось, что пошло не так, что повторить в следующий раз')" @input="saveText" @blur="flushText" />
        </section>
      </div>
    </aside>
  </div>
</template>

<style>
.dr-back {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  justify-content: flex-end;
}
.dr {
  width: 400px;
  max-width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow);
  padding-top: env(safe-area-inset-top);
  padding-bottom: env(safe-area-inset-bottom);
}
.dr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 8px 8px 16px;
  border-bottom: 1px solid var(--border);
  flex: none;
}
.dr-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
}
.dr-body {
  flex: 1;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  user-select: text;
  -webkit-user-select: text;
}
.dr-acct {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 12px;
}
.dr-chart {
  height: 40px;
  text-decoration: none;
}
.dr-plan {
  display: flex;
  align-items: flex-end;
  gap: 10px;
}
.dr-plan label {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
}
.dr-plan .field {
  width: 120px;
}
.dr-rr {
  padding-bottom: 8px;
  white-space: nowrap;
}
.dr-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.4;
}
.dr-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 16px;
  margin: 0;
}
.dr dt {
  color: var(--muted);
  font-size: 12px;
}
.dr dd {
  margin: 1px 0 0;
}
.dr-sum {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dr-sum > div {
  display: flex;
  justify-content: space-between;
}
.dr-sum dt {
  font-size: 13px;
}
.dr-sum .sum-total {
  padding-top: 6px;
  border-top: 1px solid var(--border);
  font-weight: 600;
}
.dr-sum .sum-total dt {
  color: var(--text);
}
.dr h4 {
  margin: 0 0 8px;
  font-size: 13px;
}
.tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.tags.sug {
  margin-top: 8px;
}
.tagchip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border-radius: 13px;
  border: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
}
.tagchip:hover {
  color: var(--text);
  border-color: var(--muted);
}
.tagchip.on {
  color: var(--text);
  background: var(--accent-soft);
  border-color: transparent;
}
.dr-cats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.tag-in {
  width: 130px;
  height: 26px;
  font-size: 12px;
  border-radius: 13px;
}
.note {
  height: auto;
  padding: 8px 10px;
  resize: vertical;
  line-height: 1.45;
  font: inherit;
  user-select: text;
  -webkit-user-select: text;
}
.warn {
  margin: 0;
  padding: 9px 11px;
  border-radius: 8px;
  font-size: 12.5px;
  background: color-mix(in srgb, var(--warn) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
}
@media (max-width: 719px) {
  .dr {
    width: 100%;
    border-left: 0;
  }
}
</style>
