<script setup lang="ts">
import { computed, reactive } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import type { AccountKind } from '../collector/api'
import { EXCHANGES } from '../core/protocol'
import type { ExchangeId } from '../core/types'
import { explainError } from '../lib/errors'
import { fmtDate } from '../lib/format'
import { plural, t } from '../lib/i18n'
import { addServerAccount, cancelConnect, collector, connectTelegram, pay, startTrial } from '../store/collector'

/**
 * Сбор сделок на сервере: подключение через Telegram, оплата подписки и добавление ключей.
 * Сами счета показываются в общем списке ниже.
 */
const form = reactive({ open: false, exchange: 'binance' as ExchangeId, kind: 'live' as AccountKind, label: '', apiKey: '', secret: '' })

const info = computed(() => collector.info)
const full = computed(() => collector.slots > 0 && collector.used >= collector.slots)
const daysLeft = computed(() => Math.ceil((collector.paidUntil - Date.now()) / 86_400_000))
/** Срок словами: «30 дней», «6 месяцев» */
const period = (days: number) =>
  days >= 60 && days % 30 === 0 ? plural(days / 30, ['месяц', 'месяца', 'месяцев'], ['month', 'months']) : plural(days, ['день', 'дня', 'дней'], ['day', 'days'])

/** Сроки подписки; у длинных — на сколько процентов они выгоднее основного */
const plans = computed(() => {
  const list = info.value?.plans?.length ? info.value.plans : [{ days: info.value?.days ?? 30, price: info.value?.price ?? '' }]
  const base = Number(list[0].price) / list[0].days
  return list.map((p) => {
    const save = base > 0 ? Math.round((1 - Number(p.price) / p.days / base) * 100) : 0
    return { ...p, period: period(p.days), save: save > 0 ? save : 0 }
  })
})
const priceLine = computed(() =>
  t('от {price} $ за {days}, до {slots}', {
    price: plans.value[0].price,
    days: plans.value[0].period,
    slots: plural(info.value?.slots ?? 5, ['счёта', 'счетов', 'счетов'], ['account', 'accounts']),
  }),
)

const KINDS: { id: AccountKind; label: () => string }[] = [
  { id: 'live', label: () => t('Основной') },
  { id: 'demo', label: () => t('Демо-торговля') },
  { id: 'copy', label: () => t('Копитрейдинг (ведущий)') },
]

/** Где на бирже создаётся ключ для выбранного вида счёта */
const hint = computed(() => {
  const bn = form.exchange === 'binance'
  if (form.kind === 'demo')
    return bn
      ? t('Ключ создаётся на сайте демо-торговли Binance (demo.binance.com), в управлении API. Ключ основного счёта здесь не подойдёт.')
      : t('Переключитесь на Bybit в режим «Демо-торговля» и создайте ключ там, в разделе API. Ключ основного счёта здесь не подойдёт. Демо-счёт хранит историю недолго — сервер будет забирать её, пока она есть.')
  if (form.kind === 'copy')
    return bn
      ? t('Ключ создаётся у портфеля ведущего трейдера: Фьючерсы → Копитрейдинг → Мой портфель → API. Счета подписчиков биржа по API не отдаёт.')
      : t('Ключ создаётся в субаккаунте копитрейдинга ведущего трейдера, только для чтения. Счета подписчиков биржа по API не отдаёт.')
  return bn
    ? t('Создайте на Binance ключ API и оставьте у него только «Чтение» (Enable Reading). Ключ с правом торговли или вывода сервер не примет.')
    : t('Создайте на Bybit ключ API с доступом «Только чтение». Ключ с правом торговли или вывода сервер не примет.')
})

function open(url?: string) {
  if (url) window.open(url, '_blank', 'noopener')
}
const connect = async () => open(await connectTelegram())
const payNow = async (days: number) => open(await pay(days))

async function add() {
  const a = await addServerAccount(form.exchange, form.kind, form.label, form.apiKey, form.secret)
  // секрет в памяти страницы дольше нужного не держим
  form.secret = ''
  if (!a) return
  form.apiKey = form.label = ''
  form.open = false
}

const errorText = computed(() => {
  switch (collector.error) {
    case '':
      return ''
    case 'network':
      return t('Нет связи с сервером. Попробуйте ещё раз.')
    case 'rate_limited':
      return t('Слишком много запросов — попробуйте через несколько минут.')
    case 'full':
      return t('На сервере закончились места. Попробуйте позже.')
    case 'pay_failed':
      return t('Не получилось выставить счёт. Попробуйте чуть позже.')
    case 'inactive':
      return t('Подписка не оплачена — сначала оплатите её.')
    case 'no_trial':
      return t('Пробный срок сейчас недоступен: он уже использован в последние полгода.')
    case 'limit':
      return t('Все счета подписки заняты. Удалите ненужный счёт, чтобы добавить новый.')
    case 'duplicate':
      return t('Этот ключ уже добавлен.')
    case 'key':
      if (collector.keyError === 'not-readonly') return t('У ключа есть права, кроме чтения ({flags}). Создайте ключ только для чтения — сервер принимает только такие.', { flags: collector.keyDetail })
      if (collector.keyError === 'auth') return t('Биржа не принимает этот ключ. Проверьте ключ и секрет, вид счёта и привязку к IP-адресу.')
      return explainError(collector.keyError, collector.keyDetail)
    default:
      return t('Сервер ответил ошибкой. Попробуйте ещё раз.')
  }
})
</script>

<template>
  <section v-if="info?.on" class="card col">
    <h3>{{ t('Сбор сделок на сервере') }} <span v-if="info.pay && !collector.free" class="tag paid">{{ priceLine }}</span></h3>

    <!-- не подключено -->
    <template v-if="!collector.telegram">
      <p class="muted lead">
        {{ t('Вместо расширения историю может собирать сервер: круглосуточно, без открытого браузера, и сделки видны сразу на всех ваших устройствах. Вы отдаёте серверу ключ только для чтения — торговать или выводить средства им нельзя.') }}
      </p>
      <p v-if="info.pay" class="muted lead">{{ t('Подписка: {plans}. Оплата криптовалютой в Telegram, счетов — до {slots}.', { plans: plans.map((p) => t('{price} $ за {period}', { price: p.price, period: p.period })).join(t(' или ')), slots: info.slots ?? 5 }) }}</p>
      <p v-if="info.trial && info.pay" class="muted lead">{{ t('Сначала можно попробовать: {days} бесплатно.', { days: period(info.trial) }) }}</p>
      <div v-if="collector.link" class="wait">
        <span class="spinner" />
        <div class="grow">
          <b>{{ t('Нажмите Start в боте') }}</b>
          <div class="muted">{{ t('Бот открылся в Telegram. После Start журнал подключится сам.') }}</div>
        </div>
        <a class="btn bordered" :href="collector.link" target="_blank" rel="noopener">{{ t('Открыть бота ещё раз') }}</a>
        <button class="btn" @click="cancelConnect">{{ t('Отмена') }}</button>
      </div>
      <button v-else class="btn primary" :disabled="collector.busy" @click="connect"><Icon name="cloud" :size="16" /> {{ t('Подключить через Telegram') }}</button>
    </template>

    <!-- подключено -->
    <template v-else>
      <div class="br" :class="{ ok: collector.active }">
        <Icon :name="collector.active ? 'check' : 'lock'" />
        <div class="grow">
          <template v-if="collector.free">
            <b>{{ t('Сбор включён') }}</b>
            <div class="muted">{{ t('На этом сервере он открыт без оплаты.') }}</div>
          </template>
          <template v-else-if="collector.active">
            <b>{{ t('Оплачено до {date}', { date: fmtDate(collector.paidUntil, true) }) }}</b>
            <div class="muted" :class="{ 'exp-warn': daysLeft <= 3 }">{{ t('Осталось: {days}. Продление прибавляется к оставшемуся сроку.', { days: plural(Math.max(daysLeft, 0), ['день', 'дня', 'дней'], ['day', 'days']) }) }}</div>
          </template>
          <template v-else-if="collector.paidUntil">
            <b>{{ t('Подписка закончилась {date}', { date: fmtDate(collector.paidUntil, true) }) }}</b>
            <div class="muted">{{ t('Новые сделки не загружаются. Уже собранное остаётся в журнале; ключи и история на сервере хранятся ещё какое-то время и затем удаляются.') }}</div>
          </template>
          <template v-else>
            <b>{{ t('Telegram подключён') }}</b>
            <div class="muted">{{ collector.trial ? t('Начните с пробного срока или сразу оплатите подписку — криптовалютой, в Crypto Bot прямо в Telegram.') : t('Осталось оплатить подписку — криптовалютой, в Crypto Bot прямо в Telegram.') }}</div>
          </template>
        </div>
      </div>
      <div v-if="collector.trial && !collector.active" class="trial">
        <button class="btn primary" :disabled="collector.busy" @click="startTrial()">{{ t('Попробовать {days} бесплатно', { days: period(collector.trial) }) }}</button>
        <span class="muted">{{ t('Пробный срок доступен раз в полгода. Ничего не спишется само: не оплатите — сбор просто остановится.') }}</span>
      </div>
      <div v-if="!collector.free" class="plans">
        <span class="muted">{{ collector.active ? t('Продлить:') : t('Оплатить:') }}</span>
        <button v-for="(p, i) in plans" :key="p.days" class="btn" :class="!collector.active && !collector.trial && i === 0 ? 'primary' : 'bordered'" :disabled="collector.busy" @click="payNow(p.days)">
          {{ t('{period} за {price} $', { period: p.period, price: p.price }) }}
          <span v-if="p.save" class="save">−{{ p.save }}%</span>
        </button>
      </div>
      <div v-if="collector.invoice" class="wait">
        <span class="spinner" />
        <div class="grow muted">{{ t('Жду оплату счёта в Crypto Bot. Подписка включится сама через несколько секунд после оплаты.') }}</div>
        <a class="btn bordered" :href="collector.invoice" target="_blank" rel="noopener">{{ t('Открыть счёт ещё раз') }}</a>
      </div>

      <template v-if="collector.active">
        <div class="row-btns add-row">
          <button v-if="!form.open" class="btn primary" :disabled="full" @click="form.open = true"><Icon name="plus" :size="16" /> {{ t('Добавить счёт') }}</button>
          <span class="muted">{{ t('Занято счетов: {n} из {m}', { n: collector.used, m: collector.slots }) }}</span>
        </div>
        <form v-if="form.open" class="keyform" @submit.prevent="add">
          <div class="pair">
            <label>
              <span class="muted">{{ t('Биржа') }}</span>
              <select v-model="form.exchange" class="field sel">
                <option v-for="x in EXCHANGES" :key="x.id" :value="x.id">{{ x.name }} · {{ x.markets }}</option>
              </select>
            </label>
            <label>
              <span class="muted">{{ t('Вид счёта') }}</span>
              <select v-model="form.kind" class="field sel">
                <option v-for="k in KINDS" :key="k.id" :value="k.id">{{ k.label() }}</option>
              </select>
            </label>
          </div>
          <p class="note-box">{{ hint }}</p>
          <p v-if="info.ips?.length && form.kind !== 'demo'" class="note-box">
            {{ t('Привяжите ключ к IP-адресу сервера: тогда ключом нельзя воспользоваться ни с какого другого адреса, а на Bybit он ещё и не истекает через три месяца.') }}
            <b class="mono-s ips">{{ info.ips.join(', ') }}</b>
          </p>
          <label>
            <span class="muted">{{ t('Название (необязательно)') }}</span>
            <input v-model="form.label" class="field" maxlength="40" autocomplete="off" />
          </label>
          <label>
            <span class="muted">API Key</span>
            <input v-model="form.apiKey" class="field mono-s" required minlength="8" maxlength="200" autocomplete="off" spellcheck="false" />
          </label>
          <label>
            <span class="muted">Secret Key</span>
            <input v-model="form.secret" class="field mono-s" type="password" required minlength="8" maxlength="400" autocomplete="off" spellcheck="false" />
          </label>
          <div class="row-btns">
            <button class="btn primary" type="submit" :disabled="collector.busy">{{ collector.busy ? t('Проверяю ключ на бирже…') : t('Добавить') }}</button>
            <button class="btn" type="button" @click="form.open = false">{{ t('Отмена') }}</button>
          </div>
          <p class="muted fine">{{ t('Ключ шифруется в браузере и уходит только на сервер сбора. Сервер проверит на бирже, что ключ только для чтения, и сохранит его зашифрованным; обратно ключ не отдаётся никому.') }}</p>
        </form>
      </template>
    </template>
    <p v-if="errorText" class="err">{{ errorText }}</p>
  </section>
</template>

<style>
.col h3 {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.tag.paid {
  font-size: 11px;
  font-weight: 500;
  padding: 3px 7px;
}
.col .trial {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.col .plans {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.col .plans .save {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--up);
}
.col .lead {
  margin: 0 0 12px;
}
.col .wait {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.col .add-row {
  margin-top: 14px;
}
.keyform {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 12px;
  max-width: 560px;
}
.keyform label {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.keyform .pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.keyform .note-box {
  margin: 0;
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--panel-2);
  color: var(--muted);
  line-height: 1.45;
}
.keyform .ips {
  display: block;
  margin-top: 4px;
  color: var(--text);
  user-select: all;
}
.col > .err {
  margin: 10px 0 0;
}
@media (max-width: 719px) {
  .keyform .pair {
    grid-template-columns: 1fr;
  }
}
</style>
