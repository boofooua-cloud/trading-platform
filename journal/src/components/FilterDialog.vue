<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { cleanFilter, type TradeFilter } from '../core/filters'
import { t } from '../lib/i18n'
import { allCats, allExits, allTags } from '../store/journal'
import JModal from './JModal.vue'

/** Условия отбора сделок: монеты, сторона, результат, метки, время, размер */
const props = defineProps<{ modelValue: TradeFilter; symbols: string[]; title?: string }>()
const emit = defineEmits<{ 'update:modelValue': [f: TradeFilter]; close: [] }>()

const f = reactive<TradeFilter>(JSON.parse(JSON.stringify(props.modelValue)))
const symQuery = ref('')

const toggle = (key: 'syms' | 'tags' | 'exits' | 'cats', value: string) => {
  const list = new Set(f[key] ?? [])
  if (list.has(value)) list.delete(value)
  else list.add(value)
  f[key] = [...list]
}
const toggleDay = (d: number) => {
  const list = new Set(f.weekdays ?? [])
  if (list.has(d)) list.delete(d)
  else list.add(d)
  f.weekdays = [...list].sort()
}
const symList = computed(() => {
  const q = symQuery.value.trim().toUpperCase()
  const picked = f.syms ?? []
  const rest = props.symbols.filter((s) => !picked.includes(s) && (!q || s.includes(q)))
  return [...picked, ...rest].slice(0, 40)
})
const WD = () => [t('Пн'), t('Вт'), t('Ср'), t('Чт'), t('Пт'), t('Сб'), t('Вс')]

/** Поле «от/до»: пустая строка — условия нет; минуты хранятся секундами */
const num = (key: keyof TradeFilter, scale = 1) =>
  computed({
    get: () => (f[key] == null ? '' : String((f[key] as number) / scale)),
    set: (v: string) => {
      const n = v === '' ? NaN : Number(v)
      if (isFinite(n)) (f as Record<string, unknown>)[key] = n * scale
      else delete f[key]
    },
  })
const pnlMin = num('pnlMin')
const pnlMax = num('pnlMax')
const holdMin = num('holdMin', 60)
const holdMax = num('holdMax', 60)
const sizeMin = num('sizeMin')
const sizeMax = num('sizeMax')
const hourFrom = num('hourFrom')
const hourTo = num('hourTo')

function apply() {
  emit('update:modelValue', cleanFilter(JSON.parse(JSON.stringify(f))))
  emit('close')
}
function reset() {
  for (const k of Object.keys(f)) delete (f as Record<string, unknown>)[k]
}
</script>

<template>
  <JModal :title="title ?? t('Условия отбора')" :width="560" @close="emit('close')">
    <section class="fd-sec">
      <h4>{{ t('Сторона и результат') }}</h4>
      <div class="fd-row">
        <div class="segs">
          <button class="sg" :class="{ on: !f.side }" @click="delete f.side">{{ t('Все') }}</button>
          <button class="sg" :class="{ on: f.side === 1 }" @click="f.side = 1">{{ t('Лонг') }}</button>
          <button class="sg" :class="{ on: f.side === -1 }" @click="f.side = -1">{{ t('Шорт') }}</button>
        </div>
        <div class="segs">
          <button class="sg" :class="{ on: !f.result }" @click="delete f.result">{{ t('Любой итог') }}</button>
          <button class="sg" :class="{ on: f.result === 'win' }" @click="f.result = 'win'">{{ t('В плюс') }}</button>
          <button class="sg" :class="{ on: f.result === 'loss' }" @click="f.result = 'loss'">{{ t('В минус') }}</button>
        </div>
      </div>
    </section>

    <section class="fd-sec">
      <h4>{{ t('Монеты') }}</h4>
      <input v-if="symbols.length > 12" v-model="symQuery" class="field fd-search" :placeholder="t('найти монету')" />
      <div class="fd-chips">
        <button v-for="s in symList" :key="s" class="tagchip" :class="{ on: f.syms?.includes(s) }" @click="toggle('syms', s)">{{ s }}</button>
        <span v-if="!symbols.length" class="muted">{{ t('Сделок пока нет') }}</span>
      </div>
    </section>

    <section v-if="allTags.length || allExits.length || allCats.length" class="fd-sec">
      <h4>{{ t('Метки') }}</h4>
      <div v-if="allTags.length" class="fd-line">
        <span class="muted fd-cap">{{ t('Причины входа') }}</span>
        <div class="fd-chips"><button v-for="s in allTags" :key="s" class="tagchip" :class="{ on: f.tags?.includes(s) }" @click="toggle('tags', s)">#{{ s }}</button></div>
      </div>
      <div v-if="allExits.length" class="fd-line">
        <span class="muted fd-cap">{{ t('Причины выхода') }}</span>
        <div class="fd-chips"><button v-for="s in allExits" :key="s" class="tagchip" :class="{ on: f.exits?.includes(s) }" @click="toggle('exits', s)">#{{ s }}</button></div>
      </div>
      <div v-if="allCats.length" class="fd-line">
        <span class="muted fd-cap">{{ t('Категория') }}</span>
        <div class="fd-chips"><button v-for="s in allCats" :key="s" class="tagchip" :class="{ on: f.cats?.includes(s) }" @click="toggle('cats', s)">{{ s }}</button></div>
      </div>
    </section>

    <section class="fd-sec">
      <h4>{{ t('Числа') }}</h4>
      <div class="fd-grid">
        <label><span class="muted">{{ t('Итог сделки, $') }}</span><span class="fd-range"><input v-model="pnlMin" class="field" type="number" :placeholder="t('от')" /><input v-model="pnlMax" class="field" type="number" :placeholder="t('до')" /></span></label>
        <label><span class="muted">{{ t('Время в сделке, мин') }}</span><span class="fd-range"><input v-model="holdMin" class="field" type="number" min="0" :placeholder="t('от')" /><input v-model="holdMax" class="field" type="number" min="0" :placeholder="t('до')" /></span></label>
        <label><span class="muted">{{ t('Размер позиции, $') }}</span><span class="fd-range"><input v-model="sizeMin" class="field" type="number" min="0" :placeholder="t('от')" /><input v-model="sizeMax" class="field" type="number" min="0" :placeholder="t('до')" /></span></label>
        <label><span class="muted">{{ t('Час входа') }}</span><span class="fd-range"><input v-model="hourFrom" class="field" type="number" min="0" max="23" :placeholder="t('от')" /><input v-model="hourTo" class="field" type="number" min="0" max="23" :placeholder="t('до')" /></span></label>
      </div>
    </section>

    <section class="fd-sec">
      <h4>{{ t('День недели входа') }}</h4>
      <div class="fd-chips">
        <button v-for="(d, i) in WD()" :key="i" class="tagchip" :class="{ on: f.weekdays?.includes(i) }" @click="toggleDay(i)">{{ d }}</button>
      </div>
    </section>

    <footer class="fd-foot">
      <button class="btn bordered" @click="reset"><Icon name="x" :size="15" /> {{ t('Сбросить всё') }}</button>
      <span class="grow" />
      <button class="btn bordered" @click="emit('close')">{{ t('Отмена') }}</button>
      <button class="btn primary" @click="apply">{{ t('Применить') }}</button>
    </footer>
  </JModal>
</template>

<style>
.fd-sec h4 {
  margin: 0 0 8px;
  font-size: 13px;
}
.fd-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
.fd-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.fd-search {
  margin-bottom: 8px;
  max-width: 220px;
}
.fd-line {
  display: grid;
  grid-template-columns: 120px 1fr;
  gap: 8px;
  align-items: start;
  margin-bottom: 8px;
}
.fd-cap {
  font-size: 12px;
  padding-top: 5px;
}
.fd-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 16px;
}
.fd-grid label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.fd-range {
  display: flex;
  gap: 6px;
}
.fd-foot {
  display: flex;
  gap: 8px;
  align-items: center;
  padding-top: 4px;
}
@media (max-width: 560px) {
  .fd-grid {
    grid-template-columns: 1fr;
  }
  .fd-line {
    grid-template-columns: 1fr;
  }
}
</style>
