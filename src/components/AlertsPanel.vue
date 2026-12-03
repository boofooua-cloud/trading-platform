<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { EXCHANGE_NAMES, MARKET_NAMES, symbolKey } from '../types'
import { app, activePane, setSymbol } from '../stores/app'
import { tickers, useTickers } from '../stores/tickers'
import Dropdown from './Dropdown.vue'
import NotifyDialog from './NotifyDialog.vue'
import { errorText, notify, notifyOn, rejectText } from '../stores/notify'
import {
  alerts,
  alertDefaults,
  isUnread,
  addAlert,
  removeAlert,
  rearmAlert,
  unreadAlerts,
  waitingAlerts,
  doneAlerts,
  markAllRead,
  clearDone,
  clearAllAlerts,
  rearmDone,
  notifySupported,
  requestNotifications,
  type PriceAlert,
} from '../stores/alerts'
import { fmtPrice, precisionOf } from '../lib/format'
import { locale, t } from '../lib/i18n'

const symbol = computed(() => activePane.value.symbol)
const key = computed(() => symbolKey(symbol.value))
useTickers(() => [symbol.value])

const last = computed(() => tickers[key.value]?.last ?? 0)
const price = ref('')
const input = ref<HTMLInputElement>()
// Alt+A открывает панель и ставит курсор в поле цены
watch(
  () => app.alertFocus,
  () => nextTick(() => input.value?.select()),
  { immediate: app.alertFocus > 0 },
)
const permission = ref(notifySupported ? Notification.permission : 'denied')

// подставляем текущую цену, пока пользователь не начал вводить свою
let touched = false
watch(key, () => {
  touched = false
  price.value = ''
})
watch(
  last,
  (v) => {
    if (!touched && !price.value && v) price.value = fmtPrice(v, precisionOf(key.value, v))
  },
  { immediate: true },
)

const value = computed(() => parseFloat(price.value.replace(',', '.')))
const valid = computed(() => isFinite(value.value) && value.value > 0)

function create() {
  if (!valid.value) return
  addAlert(symbol.value, value.value, last.value || value.value)
  touched = false
  price.value = ''
  setTimeout(() => (permission.value = notifySupported ? Notification.permission : 'denied'), 1500)
}

async function allow() {
  requestNotifications()
  setTimeout(() => (permission.value = notifySupported ? Notification.permission : 'denied'), 1500)
}

// сначала непрочитанные сработавшие, затем ожидающие, затем прочитанные — каждые от новых к старым
const sorted = computed(() => {
  const rank = (a: PriceAlert) => (isUnread(a) ? 0 : a.active ? 1 : 2)
  return alerts.slice().sort((a, b) => rank(a) - rank(b) || (b.triggeredAt ?? b.createdAt) - (a.triggeredAt ?? a.createdAt))
})
const lastOf = (a: PriceAlert) => tickers[symbolKey(a.ref)]?.last ?? a.price
function open(a: PriceAlert) {
  if (isUnread(a)) a.read = true
  setSymbol(a.ref)
}
/** Окно настроек: условие, срабатывание, срок, сообщение */
function settings(a?: PriceAlert) {
  app.alertEdit = a ? { id: a.id, ref: a.ref, price: a.price } : { ref: { ...symbol.value }, price: valid.value ? value.value : last.value }
}
const SIGNS: Record<string, string> = { cross: '⇅', up: '↗', down: '↘', above: '>', below: '<' }
/** Знак условия: у пересечения в любую сторону — сторона, с которой цена подойдёт к уровню */
const sign = (a: PriceAlert) => (a.cond ? SIGNS[a.cond] : a.dir === 'up' ? '≥' : '≤')
function status(a: PriceAlert): string {
  if (a.expired) return t('Срок вышел')
  if (!a.active) return t('Сработало {time}', { time: a.triggeredAt ? time(a.triggeredAt) : '' })
  const parts = [a.repeat && a.triggeredAt ? t('Ждёт · сработало {n} раз, последний — {time}', { n: a.count ?? 1, time: time(a.triggeredAt) }) : t('Ждёт')]
  if (a.expiresAt) parts.push(t('до {time}', { time: time(a.expiresAt) }))
  return parts.join(' · ')
}
function removeAll() {
  if (confirm(t('Удалить все оповещения ({n})?', { n: alerts.length }))) clearAllAlerts()
}

const notifyOpen = ref(false)
const channels = computed(() =>
  notify.telegram && notify.push ? t('Telegram и пуши: включено') : notify.telegram ? t('Telegram: подключено') : t('Пуш-уведомления: включены'),
)

const fmt = (a: (typeof alerts)[number]) => fmtPrice(a.price, precisionOf(symbolKey(a.ref), a.price))
const time = (ms: number) => new Date(ms).toLocaleString(locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
</script>

<template>
  <div class="al">
    <form class="al-form" @submit.prevent="create">
      <label class="muted" for="alert-price">{{ t('Оповестить, когда {symbol} достигнет', { symbol: symbol.symbol }) }}</label>
      <div class="al-inputs">
        <input id="alert-price" ref="input" v-model="price" class="field" inputmode="decimal" autocomplete="off" :placeholder="t('Цена')" @input="touched = true" />
        <button class="btn primary" type="submit" :disabled="!valid">{{ t('Создать') }}</button>
        <button class="btn" type="button" :title="t('Оповещение с настройками: условие, срок, сообщение')" :aria-label="t('Оповещение с настройками: условие, срок, сообщение')" @click="settings()"><Icon name="gear" :size="16" /></button>
      </div>
      <label class="al-repeat" :title="t('Оповещение остаётся и срабатывает при каждом пересечении — не чаще раза в минуту.')">
        <input v-model="alertDefaults.repeat" type="checkbox" />{{ t('Оставлять после срабатывания: при каждом пересечении') }}
      </label>
      <p v-if="notifySupported && permission === 'default'" class="hint">
        <button type="button" class="link" @click="allow">{{ t('Разрешить уведомления') }}</button>{{ t(', чтобы получать их, когда вкладка в фоне.') }}
      </p>
      <p v-else-if="permission === 'denied' && !notifyOn" class="hint muted">{{ t('Уведомления браузера выключены — сигнал придёт только в открытом приложении.') }}</p>
      <p v-if="notifyOn" class="hint">
        <button type="button" class="link-plain" :title="t('Настроить уведомления')" @click="notifyOpen = true">
          <Icon name="bellRing" :size="14" />{{ channels }}<span v-if="notify.error" class="down"> · {{ errorText(notify.error) }}</span>
          <Icon name="gear" :size="13" />
        </button>
      </p>
      <!-- без каналов сигнал приходит только в открытый терминал — предлагаем это заметно, а не строкой мелкого текста -->
      <button v-else type="button" class="notify-cta" @click="notifyOpen = true">
        <span class="cta-icon"><Icon name="bellRing" :size="18" /></span>
        <span class="cta-text">
          <b>{{ t('Получать оповещения в Telegram или пушами') }}</b>
          <span class="muted">{{ t('Сигнал придёт, даже когда терминал закрыт. Настройка — минута.') }}</span>
        </span>
        <Icon name="chevron" :size="16" class="cta-arrow" />
      </button>
    </form>
    <NotifyDialog v-if="notifyOpen" @close="notifyOpen = false" />

    <div v-if="alerts.length" class="al-bar">
      <span class="muted">{{ t('ждут {waiting} · сработали {done}', { waiting: waitingAlerts, done: doneAlerts }) }}</span>
      <span class="grow" />
      <button v-if="unreadAlerts" class="btn sm" :title="t('Отметить все сработавшие прочитанными')" @click="markAllRead"><Icon name="checkAll" :size="16" />{{ t('Прочитать все') }}</button>
      <Dropdown align="right">
        <template #trigger="{ toggle }">
          <button class="btn sm" :title="t('Действия со всеми оповещениями')" @click="toggle"><Icon name="more" :size="16" /></button>
        </template>
        <template #default="{ close }">
          <button class="menu-item" :disabled="!unreadAlerts" @click="markAllRead(), close()"><Icon name="checkAll" :size="16" />{{ t('Прочитать все') }}</button>
          <button class="menu-item" :disabled="!doneAlerts" @click="rearmDone(lastOf), close()"><Icon name="bell" :size="16" />{{ t('Включить сработавшие снова') }}</button>
          <button class="menu-item" :disabled="!doneAlerts" @click="clearDone(), close()"><Icon name="trash" :size="16" />{{ t('Удалить сработавшие') }}</button>
          <button class="menu-item" @click="(notifyOpen = true), close()"><Icon name="bellRing" :size="16" />{{ t('Уведомления при закрытом терминале') }}</button>
          <div class="menu-sep" />
          <button class="menu-item" @click="removeAll(), close()"><Icon name="trash" :size="16" />{{ t('Удалить все') }}</button>
        </template>
      </Dropdown>
    </div>

    <div class="al-list scroll">
      <div v-for="a in sorted" :key="a.id" class="al-row" :class="{ done: !a.active, unread: isUnread(a) }">
        <button class="al-main" :title="t('Открыть {symbol}', { symbol: a.ref.symbol })" @click="open(a)">
          <span>
            <i v-if="isUnread(a)" class="new" :title="t('Не прочитано')" />
            <b>{{ a.ref.symbol }}</b>
            <Icon v-if="a.repeat" name="repeat" :size="13" class="muted" :title="t('Срабатывает каждый раз')" />
            <span class="tag" :class="a.ref.exchange">{{ EXCHANGE_NAMES[a.ref.exchange] }} · {{ MARKET_NAMES[a.ref.market] }}</span>
          </span>
          <span :class="a.dir === 'up' ? 'up' : 'down'">{{ sign(a) }} {{ fmt(a) }}</span>
          <span class="muted status"
            >{{ status(a) }}<template v-if="a.name || a.message"> · {{ [a.name, a.message].filter(Boolean).join(' — ') }}</template>
            <span v-if="a.active && notifyOn && notify.rejected[a.id]" class="down" :title="rejectText(notify.rejected[a.id])">· {{ t('уведомление не придёт') }}</span></span
          >
        </button>
        <button v-if="isUnread(a)" class="btn sm" :title="t('Отметить прочитанным')" @click="a.read = true"><Icon name="check" :size="16" /></button>
        <button class="btn sm" :title="t('Настройки оповещения')" :aria-label="t('Настройки оповещения')" @click="settings(a)"><Icon name="gear" :size="16" /></button>
        <button v-if="!a.active" class="btn sm" :title="t('Включить снова')" @click="rearmAlert(a, lastOf(a))"><Icon name="bell" :size="16" /></button>
        <button class="btn sm" :title="t('Удалить')" @click="removeAlert(a.id)"><Icon name="trash" :size="16" /></button>
      </div>
      <p v-if="!alerts.length" class="empty muted">
        {{ t('Оповещений нет. Задайте цену выше или вызовите меню правой кнопкой мыши на графике. Линию оповещения на графике можно тянуть мышью.') }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.al {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.al-form {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  flex: none;
}
.al-form label {
  display: block;
  font-size: 12px;
  margin-bottom: 6px;
}
.al-inputs {
  display: flex;
  gap: 8px;
}
.al-repeat {
  display: flex !important;
  align-items: center;
  gap: 7px;
  margin: 8px 0 0 !important;
  color: var(--text);
  cursor: pointer;
}
.hint {
  margin: 8px 0 0;
  font-size: 12px;
}
.link {
  color: var(--accent);
  text-decoration: underline;
}
.link-plain {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--muted);
}
.link-plain:hover {
  color: var(--text);
}
.notify-cta {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  margin-top: 10px;
  padding: 9px 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 9%, transparent);
  text-align: left;
  font-size: 12px;
  line-height: 1.35;
}
.notify-cta:hover {
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}
.cta-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--accent);
  color: #fff;
}
.cta-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.cta-text b {
  font-size: 13px;
  color: var(--text);
}
.cta-arrow {
  flex: none;
  margin-left: auto;
  color: var(--accent);
  transform: rotate(-90deg);
}
.al-list {
  flex: 1;
  min-height: 0;
}
.al-row {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 6px 0 0;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 55%, transparent);
}
.al-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px 4px 12px;
  font-size: 12px;
  border-bottom: 1px solid var(--border);
  flex: none;
}
.grow {
  flex: 1;
}
.al-row.done:not(.unread) .al-main {
  opacity: 0.6;
}
.al-row.unread {
  background: color-mix(in srgb, var(--warn) 10%, transparent);
}
.new {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--warn);
  flex: none;
}
.al-main {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: 1fr auto;
  row-gap: 3px;
  padding: 8px 6px 8px 12px;
  text-align: left;
}
.al-main:hover {
  background: var(--hover);
}
.al-main > span:first-child {
  display: flex;
  align-items: center;
  gap: 6px;
}
.status {
  grid-column: 1 / -1;
  font-size: 11px;
}
.empty {
  padding: 20px 14px;
  text-align: center;
}
</style>
