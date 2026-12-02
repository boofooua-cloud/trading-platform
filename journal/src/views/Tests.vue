<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { posFilled, rrOf, type TestEntry } from '../../../src/lib/scene'
import JModal from '../components/JModal.vue'
import TagEditor from '../components/TagEditor.vue'
import { fmtDate, fmtPrice } from '../lib/format'
import { t } from '../lib/i18n'
import { prefs } from '../store/journal'
import { entryResult, patchTest, removeTest, shots, tests, testsState } from '../store/tests'
import { openTestChart, tvxHome, ui } from '../store/view'

/**
 * Журнал тестов: записи из терминала tvx (кнопка «В журнал тестов») — графики с уровнями, позицией
 * и текстами. Отдельно от сделок с биржи: здесь то, что проверяли на истории. Запись открывается
 * на графике в окне поверх журнала — так же, как была сохранена.
 */
const query = ref('')
const tag = ref('')
const outcome = ref<'all' | 'win' | 'loss' | 'open'>('all')
const editId = ref('')
const confirmDel = ref(false)

const all = computed(() => Object.values(tests).sort((a, b) => b.at - a.at))
const tags = computed(() => {
  const count = new Map<string, number>()
  for (const e of all.value) for (const x of e.tags) count.set(x, (count.get(x) ?? 0) + 1)
  return [...count].sort((a, b) => b[1] - a[1]).map(([x]) => x)
})
const kind = (e: TestEntry): 'win' | 'loss' | 'open' => {
  const res = entryResult(e)
  return !res.done ? 'open' : res.r > 0 ? 'win' : 'loss'
}
const list = computed(() => {
  const q = query.value.trim().toLowerCase()
  return all.value.filter(
    (e) =>
      (!tag.value || e.tags.includes(tag.value)) &&
      (outcome.value === 'all' || kind(e) === outcome.value) &&
      (!q || e.title.toLowerCase().includes(q) || e.text.toLowerCase().includes(q) || e.ref.symbol.toLowerCase().includes(q)),
  )
})
/** сводка по позициям показанных записей — в рисках */
const stats = computed(() => {
  const all = list.value.flatMap((e) => e.list).filter((p) => p.status === 'tp' || p.status === 'sl' || p.status === 'closed')
  const rs = all.map((p) => p.r ?? 0)
  const sumR = rs.reduce((a, b) => a + b, 0)
  const wins = rs.filter((r) => r > 0).length
  return { count: list.value.length, done: all.length, wins, losses: rs.filter((r) => r < 0).length, sumR, avgR: all.length ? sumR / all.length : 0, winRate: all.length ? wins / all.length : 0 }
})
/** Сводка, список сделок и журнал — по тестам: тот же журнал, только из сохранённых графиков */
function analyze() {
  prefs.tests = true
  ui.tab = 'board'
}
const editing = computed(() => tests[editId.value])

const OUTCOMES: { id: 'all' | 'win' | 'loss' | 'open'; label: () => string }[] = [
  { id: 'all', label: () => t('Все') },
  { id: 'win', label: () => t('В плюс') },
  { id: 'loss', label: () => t('В минус') },
  { id: 'open', label: () => t('Без итога') },
]
const STATUS: Record<string, () => string> = {
  tp: () => t('тейк'),
  sl: () => t('стоп'),
  closed: () => t('по времени'),
  open: () => t('ещё идёт'),
  pending: () => t('вход не исполнен'),
  missed: () => t('не дошла до входа'),
}
const fmtR = (r: number) => `${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r).toFixed(2)}R`
const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')

function open(e: TestEntry) {
  openTestChart(e.id, e.title || e.ref.symbol)
}
function edit(e: TestEntry) {
  editId.value = e.id
  confirmDel.value = false
}
function remove() {
  removeTest(editId.value)
  editId.value = ''
}
</script>

<template>
  <div class="tj">
    <div class="tiles">
      <div class="card tile">
        <span class="cap">{{ t('Сохранённых графиков') }}</span>
        <span class="tile-num">{{ stats.count }}</span>
        <span class="tile-sub">{{ t('сделок с итогом: {n}', { n: stats.done }) }}</span>
      </div>
      <div class="card tile">
        <span class="cap">{{ t('В плюс') }}</span>
        <span class="tile-num">{{ stats.done ? Math.round(stats.winRate * 100) + '%' : '—' }}</span>
        <span class="tile-sub">{{ t('{w} в плюс · {l} в минус', { w: stats.wins, l: stats.losses }) }}</span>
      </div>
      <div class="card tile">
        <span class="cap">{{ t('Итог в R') }}</span>
        <span class="tile-num" :class="tone(stats.sumR)">{{ stats.done ? fmtR(stats.sumR) : '—' }}</span>
        <span class="tile-sub">{{ t('в среднем {r} на сделку', { r: stats.done ? fmtR(stats.avgR) : '—' }) }}</span>
      </div>
    </div>

    <div class="card tj-bar">
      <div class="bar">
        <input v-model="query" class="field tj-search" :placeholder="t('найти: монета, название, описание')" :aria-label="t('Поиск по тестам')" />
        <div class="tj-seg" role="radiogroup" :aria-label="t('Итог теста')">
          <button v-for="o in OUTCOMES" :key="o.id" role="radio" :aria-checked="outcome === o.id" :class="{ on: outcome === o.id }" @click="outcome = o.id">{{ o.label() }}</button>
        </div>
        <button class="btn primary" :title="t('Сводка, список сделок, журнал и отборы — по тестам, результат в R')" @click="analyze"><Icon name="dashboard" :size="16" /> {{ t('Разобрать как журнал') }}</button>
        <a class="btn bordered tj-new" :href="tvxHome()"><Icon name="chart" :size="16" /> {{ t('Новый тест — в терминале') }}</a>
      </div>
      <div v-if="tags.length" class="tj-tags">
        <button class="tagchip" :class="{ on: !tag }" @click="tag = ''">{{ t('Все') }}</button>
        <button v-for="x in tags" :key="x" class="tagchip" :class="{ on: tag === x }" @click="tag = tag === x ? '' : x">#{{ x }}</button>
      </div>
    </div>

    <div v-if="list.length" class="tj-grid">
      <article v-for="e in list" :key="e.id" class="card tj-card">
        <button class="tj-shot" :title="t('Открыть на графике — так же, как сохранено')" @click="open(e)">
          <img v-if="shots[e.id]" :src="shots[e.id]" alt="" loading="lazy" />
          <span v-else class="tj-noshot"><Icon name="chart" :size="30" /></span>
          <span class="tj-open"><Icon name="expand" :size="16" /> {{ t('Открыть график') }}</span>
        </button>
        <div class="tj-body">
          <div class="tj-head">
            <b class="tj-title">{{ e.title || e.ref.symbol }}</b>
            <button class="btn sm" :title="t('Название, метки, описание')" :aria-label="t('Название, метки, описание')" @click="edit(e)"><Icon name="pencil" :size="15" /></button>
          </div>
          <div class="tj-line">
            <span>{{ [...new Set(e.list.map((p) => p.ref.symbol))].join(', ') || e.ref.symbol }}</span>
            <span v-if="e.list.length > 1" class="muted">{{ t('позиций: {n}', { n: e.list.length }) }}</span>
            <span v-if="entryResult(e).done" class="tj-res" :class="kind(e)">{{ fmtR(entryResult(e).r) }}</span>
          </div>
          <div v-if="e.list.length" class="tj-rows">
            <div v-for="p in e.list.slice(0, 4)" :key="p.id" class="tj-row">
              <span class="pill" :class="p.side">{{ p.side === 'long' ? 'Long' : 'Short' }}</span>
              <span>{{ fmtPrice(p.entry) }}</span>
              <span class="muted">R/R {{ rrOf(p).toFixed(2) }}</span>
              <span class="tj-st" :class="posFilled(p) ? ((p.r ?? 0) > 0 ? 'win' : (p.r ?? 0) < 0 ? 'loss' : '') : ''">
                {{ p.status ? STATUS[p.status]() : '' }}<template v-if="posFilled(p)"> · {{ fmtR(p.r ?? 0) }}</template>
              </span>
            </div>
            <span v-if="e.list.length > 4" class="muted tj-more">{{ t('…и ещё {n}', { n: e.list.length - 4 }) }}</span>
          </div>
          <p v-else class="muted tj-nopos">{{ t('Без позиции: только графики и разметка') }}</p>
          <p v-if="e.text" class="tj-text">{{ e.text }}</p>
          <div class="muted tj-meta">
            {{ fmtDate(e.list[0] ? e.list[0].t * 1000 : e.at, true) }}<template v-for="x in e.tags" :key="x"> · #{{ x }}</template>
          </div>
        </div>
      </article>
    </div>
    <section v-else class="card tj-empty">
      <Icon name="flask" :size="30" />
      <template v-if="all.length">
        <p class="muted">{{ t('Ничего не нашлось') }}</p>
      </template>
      <template v-else-if="testsState.loaded">
        <h3>{{ t('Журнал тестов пока пуст') }}</h3>
        <p class="muted">
          {{ t('Разметьте в терминале tvx ситуацию на истории — уровни, позиции инструментом «Лонг» или «Шорт», тексты — и нажмите кнопку с колбой «В журнал тестов». В запись попадёт всё, что видно на экране; позиции станут сделками с итогом в R, и с ними можно работать как с обычным журналом.') }}
        </p>
        <a class="btn primary" :href="tvxHome()"><Icon name="chart" :size="16" /> {{ t('Открыть терминал') }}</a>
      </template>
    </section>

    <JModal v-if="editing" :title="t('Запись журнала тестов')" :width="480" @close="editId = ''">
      <input class="field" maxlength="120" :value="editing.title" :placeholder="t('Название')" :aria-label="t('Название')" @change="patchTest(editing.id, { title: ($event.target as HTMLInputElement).value })" />
      <TagEditor :model-value="editing.tags" :suggestions="tags" @update:model-value="patchTest(editing.id, { tags: $event })" />
      <textarea class="field" rows="6" maxlength="8000" :value="editing.text" :placeholder="t('Что проверяли и что получилось')" :aria-label="t('Описание')" @change="patchTest(editing.id, { text: ($event.target as HTMLTextAreaElement).value })" />
      <div class="bar">
        <button class="btn primary" @click="(open(editing), (editId = ''))"><Icon name="chart" :size="16" /> {{ t('Открыть график') }}</button>
        <span class="grow" />
        <template v-if="confirmDel">
          <button class="btn sm danger" @click="remove">{{ t('Удалить') }}</button>
          <button class="btn sm" @click="confirmDel = false">{{ t('Отмена') }}</button>
        </template>
        <button v-else class="btn sm" :title="t('Удалить запись')" :aria-label="t('Удалить запись')" @click="confirmDel = true"><Icon name="trash" :size="16" /></button>
      </div>
    </JModal>
  </div>
</template>

<style>
.tj {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.tj-bar {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.tj-search {
  flex: 1;
  min-width: 160px;
  width: auto;
}
.tj-new {
  text-decoration: none;
}
.tj-seg {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 9px;
  background: var(--panel-2);
}
.tj-seg button {
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  color: var(--muted);
  font-size: 13px;
}
.tj-seg button.on {
  background: var(--panel);
  color: var(--text);
  box-shadow: 0 0 0 1px var(--border);
}
.tj-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tj-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
  gap: 12px;
}
.tj-card {
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.tj-shot {
  position: relative;
  display: block;
  aspect-ratio: 16 / 9;
  background: var(--panel-2);
  overflow: hidden;
}
.tj-shot img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
  display: block;
}
.tj-noshot {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--muted);
}
.tj-open {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: #fff;
  font-weight: 600;
  background: rgba(0, 0, 0, 0.45);
  opacity: 0;
  transition: opacity 0.12s;
}
.tj-shot:hover .tj-open,
.tj-shot:focus-visible .tj-open {
  opacity: 1;
}
.tj-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 12px;
}
.tj-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tj-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tj-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
}
.tj-res {
  margin-left: auto;
  font-weight: 600;
  color: var(--muted);
}
.tj-res.win {
  color: var(--up);
}
.tj-res.loss {
  color: var(--down);
}
.tj-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tj-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}
.tj-st {
  margin-left: auto;
  color: var(--muted);
}
.tj-st.win {
  color: var(--up);
}
.tj-st.loss {
  color: var(--down);
}
.tj-more {
  font-size: 11.5px;
}
.tj-nopos,
.tj-text {
  margin: 0;
  font-size: 12.5px;
}
.tj-text {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: pre-line;
  line-height: 1.4;
}
.tj-meta {
  font-size: 11.5px;
}
.tj-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 40px 24px;
  text-align: center;
}
.tj-empty h3 {
  margin: 0;
}
.tj-empty p {
  margin: 0;
  max-width: 560px;
  line-height: 1.5;
}
.tj-empty .btn {
  text-decoration: none;
}
</style>
