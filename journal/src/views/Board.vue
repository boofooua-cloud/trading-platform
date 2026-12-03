<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import AccountChips from '../components/AccountChips.vue'
import Icon from '../../../src/components/Icon.vue'
import AddWidget from '../components/AddWidget.vue'
import FilterDialog from '../components/FilterDialog.vue'
import JModal from '../components/JModal.vue'
import PeriodPicker from '../components/PeriodPicker.vue'
import Popover from '../components/Popover.vue'
import WidgetCard from '../components/WidgetCard.vue'
import WidgetForm from '../components/WidgetForm.vue'
import { useWidth } from '../components/useSize'
import { dayStartMs, filterCount, type TradeFilter } from '../core/filters'
import { EXCHANGES } from '../core/protocol'
import { TEMPLATES, widgetTitle, type WidgetDef } from '../lib/catalog'
import { plural, t } from '../lib/i18n'
import { activeBoard, addBoard, addWidget, boards, duplicateBoard, exportBoard, importBoard, moveWidget, removeBoard, removeWidget } from '../store/boards'
import { prefs, state, tzMin } from '../store/journal'
import { boardData, boardPeriod, listPeriod, setBoardPeriod, ui } from '../store/view'

/**
 * Доска: сетка виджетов, которую собирают под себя. В режиме настройки виджеты переставляются
 * перетаскиванием, меняют размер, настраиваются и удаляются; досок может быть несколько.
 */
const board = computed(() => activeBoard()!)
const data = computed(() => boardData(board.value))
const symbols = computed(() => [...new Set(data.value.pool.map((x) => x.sym))].sort())
const filterN = computed(() => filterCount(board.value.filter))

// ---------- сетка ----------

const grid = ref<HTMLElement | null>(null)
const width = useWidth(grid, 1200)
const ROW = 64
const GAP = 12
/** число колонок по ширине: телефон — 4, планшет — 8, иначе 12 */
const cols = computed(() => (width.value < 640 ? 4 : width.value < 1000 ? 8 : 12))

function span(w: WidgetDef): number {
  const number = !w.special && !w.dim
  if (cols.value === 12) return Math.min(12, w.w)
  if (cols.value === 8) return number ? 2 : w.w <= 4 ? 4 : 8
  return number ? 2 : 4
}
const cellStyle = (w: WidgetDef) => ({ gridColumn: `span ${span(w)}`, gridRow: `span ${w.h}` })

// ---------- перетаскивание и размер ----------

const dragging = ref('')
let stop: (() => void) | null = null

function track(move: (e: PointerEvent) => void, end: () => void) {
  const up = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
    stop = null
    end()
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', up)
  stop = up
}
onBeforeUnmount(() => stop?.())

function startDrag(w: WidgetDef) {
  dragging.value = w.id
  let last = ''
  track(
    (e) => {
      // виджет под указателем: встаём на его место
      const el = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-wid]')
      const id = el?.dataset.wid
      if (!id || id === w.id || id === last) {
        if (!id || id === w.id) last = ''
        return
      }
      last = id
      const list = board.value.widgets
      const from = list.findIndex((x) => x.id === w.id)
      const to = list.findIndex((x) => x.id === id)
      // тянем вперёд — встаём после цели, назад — перед ней
      moveWidget(w.id, from < to ? (list[to + 1]?.id ?? null) : id)
    },
    () => (dragging.value = ''),
  )
}

function startResize(w: WidgetDef, e: PointerEvent) {
  const x0 = e.clientX
  const y0 = e.clientY
  const w0 = span(w)
  const h0 = w.h
  const colW = (width.value - GAP * (cols.value - 1)) / cols.value
  dragging.value = w.id
  track(
    (ev) => {
      const dw = Math.round((ev.clientX - x0) / (colW + GAP))
      const dh = Math.round((ev.clientY - y0) / (ROW + GAP))
      // ширину на узком экране задаёт раскладка — там меняется только высота
      if (cols.value === 12) w.w = Math.max(2, Math.min(12, w0 + dw))
      w.h = Math.max(1, Math.min(12, h0 + dh))
    },
    () => (dragging.value = ''),
  )
}

// ---------- окна ----------

const addOpen = ref(false)
const filterOpen = ref(false)
const editingId = ref('')
const editingWidget = computed(() => board.value.widgets.find((x) => x.id === editingId.value))

function onAdd(w: WidgetDef) {
  addWidget(w)
  addOpen.value = false
  requestAnimationFrame(() => document.querySelector(`[data-wid="${w.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }))
}

// ---------- доски ----------

const dialog = ref<'' | 'new' | 'rename' | 'copy' | 'share' | 'import'>('')
const nameInput = ref('')
const template = ref('overview')
const importText = ref('')
const importError = ref('')
const copied = ref(false)
const confirmDelete = ref(false)

function openDialog(kind: typeof dialog.value) {
  dialog.value = kind
  confirmDelete.value = false
  importError.value = ''
  importText.value = ''
  nameInput.value = kind === 'rename' ? board.value.name : kind === 'copy' ? t('{name} — копия', { name: board.value.name }) : ''
}
function submit() {
  const name = nameInput.value.trim()
  if (dialog.value === 'new') {
    addBoard(template.value, name)
    boards.editing = template.value === 'empty'
  } else if (dialog.value === 'rename' && name) board.value.name = name
  else if (dialog.value === 'copy' && name) duplicateBoard(board.value.id, name)
  else if (dialog.value === 'import') {
    if (!importBoard(importText.value.trim())) return (importError.value = t('Это не похоже на доску: вставьте текст целиком, как он был скопирован.'))
  }
  dialog.value = ''
}
const shareText = computed(() => (dialog.value === 'share' ? exportBoard(board.value.id) : ''))
async function copyShare() {
  try {
    await navigator.clipboard.writeText(shareText.value)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
  } catch {
    /* буфер недоступен — текст можно выделить вручную */
  }
}

function toggleAccount(id: string) {
  const set = new Set(state.accounts.map((a) => a.id).filter(accountOn))
  if (set.has(id)) set.delete(id)
  else set.add(id)
  board.value.accounts = set.size === state.accounts.length || !set.size ? [] : [...set]
}
/** без своего выбора доска показывает то, что отмечено в шапке */
const accountOn = (id: string) => (board.value.accounts.length ? board.value.accounts : prefs.accounts.length ? prefs.accounts : [id]).includes(id)

// ---------- переходы в список сделок ----------

function openDay(day: number) {
  listPeriod.value = { id: 'custom', from: dayStartMs(day, tzMin), to: dayStartMs(day + 1, tzMin) - 1 }
  prefs.accounts = [...board.value.accounts]
  ui.filter = { ...board.value.filter }
  ui.tab = 'trades'
}
function openFiltered(patch: Record<string, unknown>) {
  const { accounts, ...rest } = patch as TradeFilter
  listPeriod.value = { ...boardPeriod(board.value) }
  prefs.accounts = accounts ?? [...board.value.accounts]
  ui.filter = { ...board.value.filter, ...rest }
  ui.tab = 'trades'
}
</script>

<template>
  <div class="bd" :data-trades="data.trades.length" :data-widgets="board.widgets.length">
    <div class="bd-bar">
      <Popover>
        <template #button="{ toggle, open }">
          <button class="btn bordered bd-name" :class="{ on: open }" @click="toggle"><Icon name="dashboard" :size="16" /> <b>{{ board.name }}</b> <Icon name="chevron" :size="14" /></button>
        </template>
        <template #default="{ close }">
          <button v-for="b in boards.list" :key="b.id" class="menu-item" :class="{ on: b.id === board.id }" @click="((boards.active = b.id), close())">
            <Icon name="dashboard" :size="16" /> {{ b.name }} <span class="muted bd-count">{{ b.widgets.length }}</span>
          </button>
          <div class="menu-sep" />
          <button class="menu-item" @click="(openDialog('new'), close())"><Icon name="plus" :size="16" /> {{ t('Новая доска…') }}</button>
          <button class="menu-item" @click="(openDialog('rename'), close())"><Icon name="pencil" :size="16" /> {{ t('Переименовать') }}</button>
          <button class="menu-item" @click="(openDialog('copy'), close())"><Icon name="copy" :size="16" /> {{ t('Сделать копию') }}</button>
          <button class="menu-item" @click="(openDialog('share'), close())"><Icon name="share" :size="16" /> {{ t('Поделиться доской') }}</button>
          <button class="menu-item" @click="(openDialog('import'), close())"><Icon name="download" :size="16" /> {{ t('Вставить чужую доску') }}</button>
          <button v-if="boards.list.length > 1" class="menu-item danger-item" @click="(removeBoard(board.id), close())"><Icon name="trash" :size="16" /> {{ t('Удалить доску') }}</button>
        </template>
      </Popover>

      <PeriodPicker :model-value="boardPeriod(board)" @update:model-value="setBoardPeriod(board, $event)" />

      <button class="btn bordered" :class="{ active: filterN }" @click="filterOpen = true">
        <Icon name="filter" :size="16" /> {{ filterN ? plural(filterN, ['условие', 'условия', 'условий'], ['filter', 'filters']) : t('Фильтры') }}
      </button>

      <!-- в режиме «Тесты» у досок общий выбор журналов тестов -->
      <AccountChips v-if="prefs.tests" />
      <div v-else-if="state.accounts.length > 1" class="acct-chips" role="group" :aria-label="t('Счета')">
        <button v-for="a in state.accounts" :key="a.id" class="achip" :class="{ on: accountOn(a.id) }" :aria-pressed="accountOn(a.id)" @click="toggleAccount(a.id)">
          <i class="ex" :class="a.exchange" :title="EXCHANGES.find((x) => x.id === a.exchange)?.name" />{{ a.label }}
        </button>
      </div>

      <span class="grow" />
      <span class="muted bd-total" data-test="board-total">{{ plural(data.trades.length, ['сделка', 'сделки', 'сделок'], ['trade', 'trades']) }}</span>
      <button class="btn" :class="boards.editing ? 'primary' : 'bordered'" @click="boards.editing = !boards.editing">
        <Icon :name="boards.editing ? 'check' : 'sliders'" :size="16" /> {{ boards.editing ? t('Готово') : t('Настроить') }}
      </button>
      <button class="btn primary" @click="addOpen = true"><Icon name="plus" :size="16" /> {{ t('Виджет') }}</button>
    </div>

    <p v-if="boards.editing" class="bd-tip">
      <Icon name="info" :size="16" />
      {{ t('Перетаскивайте виджеты за ручку слева от названия, тяните за правый нижний угол, чтобы изменить размер. Шестерёнка — состав виджета и его собственные период и условия.') }}
    </p>

    <TransitionGroup tag="div" name="wg" class="bd-grid" :class="{ editing: boards.editing }" :style="{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoRows: ROW + 'px', gap: GAP + 'px' }">
      <div v-for="w in board.widgets" :key="w.id" class="bd-cell" :class="{ dragging: dragging === w.id }" :style="cellStyle(w)" :data-wid="w.id">
        <WidgetCard :board="board" :data="data" :widget="w" :editing="boards.editing" @settings="editingId = w.id" @remove="removeWidget(w.id)" @drag="startDrag(w)" @resize="startResize(w, $event)" @day="openDay" @filter="openFiltered" />
      </div>
    </TransitionGroup>
    <!-- измеритель ширины сетки -->
    <div ref="grid" class="bd-ruler" />

    <div v-if="!board.widgets.length" class="bd-empty card">
      <Icon name="dashboard" :size="28" />
      <b>{{ t('На этой доске пока пусто') }}</b>
      <p class="muted">{{ t('Добавьте виджеты из каталога или соберите свой: показатель, разрез и вид.') }}</p>
      <button class="btn primary" @click="addOpen = true"><Icon name="plus" :size="16" /> {{ t('Добавить виджет') }}</button>
    </div>

    <AddWidget v-if="addOpen" :board="board" :data="data" :symbols="symbols" @add="onAdd" @close="addOpen = false" />
    <FilterDialog v-if="filterOpen" v-model="board.filter" :symbols="symbols" :title="t('Условия доски')" @close="filterOpen = false" />

    <JModal v-if="editingWidget" :title="t('Настройка виджета')" :width="520" @close="editingId = ''">
      <label class="wf-row">
        <span>{{ t('Название') }}</span>
        <input class="field" maxlength="80" :value="editingWidget.title ?? ''" :placeholder="widgetTitle({ ...editingWidget, title: undefined })" @input="(($event.target as HTMLInputElement).value.trim() ? (editingWidget!.title = ($event.target as HTMLInputElement).value) : delete editingWidget!.title)" />
      </label>
      <WidgetForm :widget="editingWidget" :symbols="symbols" />
      <div class="wf-sep" />
      <div class="wf-row">
        <span>{{ t('Размер') }}</span>
        <div class="bd-size">
          <label>{{ t('ширина') }} <input class="field wf-num" type="number" min="2" max="12" v-model.number="editingWidget.w" /></label>
          <label>{{ t('высота') }} <input class="field wf-num" type="number" min="1" max="12" v-model.number="editingWidget.h" /></label>
          <span class="muted">{{ t('в клетках сетки; ширина доски — 12') }}</span>
        </div>
      </div>
      <footer class="fd-foot">
        <button class="btn bordered" @click="(removeWidget(editingWidget!.id), (editingId = ''))"><Icon name="trash" :size="15" /> {{ t('Убрать с доски') }}</button>
        <span class="grow" />
        <button class="btn primary" @click="editingId = ''">{{ t('Готово') }}</button>
      </footer>
    </JModal>

    <JModal v-if="dialog === 'new'" :title="t('Новая доска')" :width="560" @close="dialog = ''">
      <div class="bd-tpls">
        <button v-for="x in TEMPLATES" :key="x.id" class="bd-tpl" :class="{ on: template === x.id }" @click="template = x.id">
          <b>{{ x.name() }}</b>
          <span class="muted">{{ x.about() }}</span>
        </button>
      </div>
      <input v-model="nameInput" class="field" maxlength="60" :placeholder="TEMPLATES.find((x) => x.id === template)?.name()" :aria-label="t('Название доски')" @keydown.enter="submit" />
      <footer class="fd-foot">
        <span class="grow" />
        <button class="btn bordered" @click="dialog = ''">{{ t('Отмена') }}</button>
        <button class="btn primary" @click="submit">{{ t('Создать') }}</button>
      </footer>
    </JModal>

    <JModal v-if="dialog === 'rename' || dialog === 'copy'" :title="dialog === 'rename' ? t('Переименовать доску') : t('Копия доски')" :width="420" @close="dialog = ''">
      <input v-model="nameInput" class="field" maxlength="60" :aria-label="t('Название доски')" @keydown.enter="submit" />
      <footer class="fd-foot">
        <span class="grow" />
        <button class="btn bordered" @click="dialog = ''">{{ t('Отмена') }}</button>
        <button class="btn primary" :disabled="!nameInput.trim()" @click="submit">{{ t('Сохранить') }}</button>
      </footer>
    </JModal>

    <JModal v-if="dialog === 'share'" :title="t('Поделиться доской')" :width="520" @close="dialog = ''">
      <p class="lead">{{ t('В этом тексте — только устройство доски: какие виджеты, где стоят, с какими условиями. Сделок, счетов и ключей в нём нет. Получатель вставляет его через «Вставить чужую доску».') }}</p>
      <textarea class="field bd-text" readonly :value="shareText" @focus="($event.target as HTMLTextAreaElement).select()" />
      <footer class="fd-foot">
        <span class="grow" />
        <button class="btn primary" @click="copyShare"><Icon :name="copied ? 'check' : 'copy'" :size="16" /> {{ copied ? t('Скопировано') : t('Копировать') }}</button>
      </footer>
    </JModal>

    <JModal v-if="dialog === 'import'" :title="t('Вставить чужую доску')" :width="520" @close="dialog = ''">
      <textarea v-model="importText" class="field bd-text" :placeholder="t('вставьте сюда текст доски')" />
      <p v-if="importError" class="err">{{ importError }}</p>
      <footer class="fd-foot">
        <span class="grow" />
        <button class="btn bordered" @click="dialog = ''">{{ t('Отмена') }}</button>
        <button class="btn primary" :disabled="!importText.trim()" @click="submit">{{ t('Добавить доску') }}</button>
      </footer>
    </JModal>
  </div>
</template>

<style>
.bd {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.bd-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.bd-name {
  max-width: 260px;
}
.bd-name b {
  overflow: hidden;
  text-overflow: ellipsis;
}
.bd-count {
  margin-left: auto;
  font-size: 12px;
}
.bd-total {
  font-size: 12.5px;
  white-space: nowrap;
}
.btn.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.danger-item {
  color: var(--down);
}
.bd-tip {
  margin: 0;
  display: flex;
  gap: 8px;
  align-items: flex-start;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--accent-soft);
  font-size: 12.5px;
  line-height: 1.4;
}
.bd-tip .icon {
  flex: none;
  margin-top: 1px;
}
.bd-grid {
  display: grid;
  grid-auto-flow: dense;
}
.bd-ruler {
  height: 0;
  margin-top: -12px;
}
.bd-cell {
  min-width: 0;
  min-height: 0;
}
.bd-cell.dragging {
  opacity: 0.55;
  z-index: 2;
}
.bd-grid.editing .wc {
  user-select: none;
}
.wg-move {
  transition: transform 0.18s ease;
}
.bd-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 40px 20px;
  text-align: center;
}
.bd-empty p {
  margin: 0;
}
.bd-size {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.bd-size label {
  display: flex;
  align-items: center;
  gap: 6px;
}
.bd-size .muted {
  font-size: 12px;
}
.bd-tpls {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.bd-tpl {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  text-align: left;
}
.bd-tpl .muted {
  font-size: 12px;
  line-height: 1.35;
}
.bd-tpl.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.bd-text {
  height: 140px;
  padding: 8px 10px;
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-size: 11.5px;
  resize: vertical;
  user-select: text;
  -webkit-user-select: text;
}
@media (max-width: 719px) {
  .bd-tpls {
    grid-template-columns: 1fr;
  }
  .bd-total {
    display: none;
  }
}
</style>
