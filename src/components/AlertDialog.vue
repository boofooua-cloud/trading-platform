<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import Modal from './Modal.vue'
import { app, toast } from '../stores/app'
import { addAlert, alertDefaults, alerts, settingsOf, updateAlert } from '../stores/alerts'
import { tickers } from '../stores/tickers'
import { symbolKey } from '../types'
import { fmtPrice, precisionOf } from '../lib/format'
import type { AlertCond } from '../lib/alertRules'
import { learn } from '../stores/tips'
import { t } from '../lib/i18n'

/** Настройки оповещения, как в TradingView: условие, срабатывание, срок, название и сообщение, звук */
const edit = app.alertEdit!
const existing = edit.id ? alerts.find((a) => a.id === edit.id) : undefined
const ref0 = existing?.ref ?? edit.ref
const key = symbolKey(ref0)
const last = computed(() => tickers[key]?.last ?? 0)
const init = existing ? settingsOf(existing) : { price: edit.price, cond: 'cross' as AlertCond, repeat: alertDefaults.repeat, sound: true, expiresAt: undefined, name: '', message: '' }

const price = ref(fmtPrice(init.price, precisionOf(key, init.price)).replace(/\s/g, ''))
const cond = ref<AlertCond>(init.cond)
const repeat = ref(init.repeat)
const sound = ref(init.sound)
const name = ref(init.name ?? '')
const message = ref(init.message ?? '')

const pad = (n: number) => String(n).padStart(2, '0')
/** срок в виде значения поля datetime-local (местное время) */
const toLocal = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const limited = ref(!!init.expiresAt)
const expires = ref(toLocal(init.expiresAt ?? Date.now() + 30 * 86_400_000))

const CONDS: { id: AlertCond; label: () => string; hint: () => string }[] = [
  { id: 'cross', label: () => t('Пересечение'), hint: () => t('Цена дошла до уровня с любой стороны') },
  { id: 'up', label: () => t('Пересечение вверх'), hint: () => t('Цена поднялась до уровня снизу') },
  { id: 'down', label: () => t('Пересечение вниз'), hint: () => t('Цена опустилась до уровня сверху') },
  { id: 'above', label: () => t('Больше'), hint: () => t('Цена выше уровня — сработает сразу, если она уже там') },
  { id: 'below', label: () => t('Меньше'), hint: () => t('Цена ниже уровня — сработает сразу, если она уже там') },
]

const value = computed(() => parseFloat(price.value.replace(/\s/g, '').replace(',', '.')))
const until = computed(() => (limited.value ? new Date(expires.value).getTime() : undefined))
const valid = computed(() => isFinite(value.value) && value.value > 0 && (!limited.value || (isFinite(until.value!) && until.value! > Date.now())))

const input = ref<HTMLInputElement>()
onMounted(() => nextTick(() => input.value?.select()))

function close() {
  app.alertEdit = null
}
function save() {
  if (!valid.value) return
  const s = { price: value.value, cond: cond.value, repeat: repeat.value, sound: sound.value, expiresAt: until.value, name: name.value, message: message.value }
  const lastPrice = last.value || value.value
  if (existing) updateAlert(existing, s, lastPrice)
  else addAlert(ref0, s.price, lastPrice, s)
  // выбор «каждый раз» запоминается для оповещений, которые ставятся в один щелчок
  alertDefaults.repeat = repeat.value
  learn('alert-settings')
  toast(t('Оповещение: {symbol} {price}', { symbol: ref0.symbol, price: fmtPrice(s.price, precisionOf(key, s.price)) }))
  close()
}
</script>

<template>
  <Modal :title="existing ? t('Настройки оповещения — {symbol}', { symbol: ref0.symbol }) : t('Новое оповещение — {symbol}', { symbol: ref0.symbol })" :width="400" @close="close">
    <form class="ad" @submit.prevent="save">
      <label class="ad-l" for="ad-cond">{{ t('Условие') }}</label>
      <div class="ad-row">
        <select id="ad-cond" v-model="cond" class="field">
          <option v-for="c in CONDS" :key="c.id" :value="c.id">{{ c.label() }}</option>
        </select>
        <input ref="input" v-model="price" class="field ad-price" inputmode="decimal" autocomplete="off" :aria-label="t('Цена')" :placeholder="t('Цена')" />
      </div>
      <p class="hint">{{ CONDS.find((c) => c.id === cond)!.hint() }}<template v-if="last"> · {{ t('сейчас {last}', { last: fmtPrice(last, precisionOf(key, last)) }) }}</template></p>

      <span class="ad-l">{{ t('Срабатывание') }}</span>
      <div class="ad-seg" role="radiogroup" :aria-label="t('Срабатывание')">
        <button type="button" role="radio" :aria-checked="!repeat" :class="{ on: !repeat }" @click="repeat = false">{{ t('Один раз') }}</button>
        <button type="button" role="radio" :aria-checked="repeat" :class="{ on: repeat }" @click="repeat = true">{{ t('Каждый раз') }}</button>
      </div>
      <p class="hint">
        {{ repeat ? t('Оповещение остаётся и срабатывает при каждом пересечении — не чаще раза в минуту.') : t('После срабатывания оповещение выключается; его можно включить снова.') }}
      </p>

      <label class="check"><input v-model="limited" type="checkbox" />{{ t('Срок действия') }}</label>
      <input v-if="limited" v-model="expires" class="field" type="datetime-local" :aria-label="t('Действует до')" />

      <label class="ad-l" for="ad-name">{{ t('Название') }}</label>
      <input id="ad-name" v-model="name" class="field" maxlength="60" autocomplete="off" :placeholder="t('например: пробой уровня')" />
      <label class="ad-l" for="ad-msg">{{ t('Сообщение') }}</label>
      <textarea id="ad-msg" v-model="message" class="field ad-msg" rows="2" maxlength="300" :placeholder="t('Придёт вместе с оповещением — и в Telegram')" />

      <label class="check"><input v-model="sound" type="checkbox" />{{ t('Звук в терминале') }}</label>

      <div class="ad-btns">
        <button class="btn" type="button" @click="close">{{ t('Отмена') }}</button>
        <button class="btn primary" type="submit" :disabled="!valid">{{ existing ? t('Сохранить') : t('Создать') }}</button>
      </div>
    </form>
  </Modal>
</template>

<style scoped>
.ad {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px 14px;
  overflow-y: auto;
}
.ad-l {
  font-size: 12px;
  color: var(--muted);
  margin-top: 4px;
}
.ad-row {
  display: flex;
  gap: 8px;
}
.ad-row .field {
  flex: 1;
  min-width: 0;
}
.ad-price {
  max-width: 140px;
}
.ad-seg {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--panel-2);
  border: 1px solid var(--border);
}
.ad-seg button {
  height: 30px;
  border-radius: 6px;
  color: var(--muted);
}
.ad-seg button.on {
  background: var(--accent);
  color: #fff;
}
.ad-msg {
  height: auto;
  padding: 7px 10px;
  resize: vertical;
  font: inherit;
  line-height: 1.4;
}
.check {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 13px;
  margin-top: 4px;
}
.hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
.ad-btns {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
</style>
