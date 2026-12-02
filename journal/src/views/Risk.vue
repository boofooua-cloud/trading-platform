<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import AccountChips from '../components/AccountChips.vue'
import PeriodPicker from '../components/PeriodPicker.vue'
import { matchTrades } from '../core/filters'
import { SWEEP, backtest, balanceBack, sweep, todayStatus, violations, type RiskRules, type RuleId } from '../core/risk'
import { netOf } from '../core/types'
import { fmtDate, fmtMoney, fmtTime } from '../lib/format'
import { plural, t } from '../lib/i18n'
import { settings } from '../store/extras'
import { marks, tzMin } from '../store/journal'
import { allTrades, equityOf, listPeriod, listRange, shownAccounts, ui } from '../store/view'

/**
 * Риск-менеджмент: личные лимиты, их состояние на сегодня, нарушения в истории и бэктест —
 * каким был бы результат, если бы лимиты соблюдались.
 */
const RULES: { id: RuleId; label: () => string; hint: () => string; unit: '%' | '$' | '' }[] = [
  { id: 'dayLossPct', label: () => t('Убыток за день, % депозита'), hint: () => t('После такого убытка за день новые сделки — нарушение.'), unit: '%' },
  { id: 'dayLossUsd', label: () => t('Убыток за день, $'), hint: () => t('То же в долларах — работает и без сведений о депозите.'), unit: '$' },
  { id: 'tradeLossPct', label: () => t('Убыток на сделку, % депозита'), hint: () => t('Сделка с убытком больше этого — нарушение.'), unit: '%' },
  { id: 'tradeLossUsd', label: () => t('Убыток на сделку, $'), hint: () => t('То же в долларах.'), unit: '$' },
  { id: 'maxTrades', label: () => t('Сделок в день, не больше'), hint: () => t('Каждая сделка сверх этого числа — нарушение.'), unit: '' },
  { id: 'maxLossStreak', label: () => t('Убыточных подряд, не больше'), hint: () => t('После стольких убытков подряд за день — остановиться.'), unit: '' },
]
const ruleLabel = (id: RuleId) => RULES.find((r) => r.id === id)!.label()
const unitOf = (id: RuleId) => RULES.find((r) => r.id === id)!.unit

function setRule(id: RuleId, raw: string) {
  const v = Number(raw.replace(',', '.'))
  const next: RiskRules = { ...settings.rules }
  if (isFinite(v) && v > 0) next[id] = v
  else delete next[id]
  settings.rules = next
}
const hasRules = computed(() => Object.keys(settings.rules).length > 0)

const balanceAt = computed(() => balanceBack(allTrades.value, equityOf(shownAccounts.value)))
const opts = computed(() => ({ tzMin, balanceAt: balanceAt.value }))
const knowsBalance = computed(() => equityOf(shownAccounts.value) > 0)
const period = computed(() => matchTrades(allTrades.value, listRange.value, marks, tzMin))

const today = computed(() => todayStatus(allTrades.value, settings.rules, ui.now, opts.value))
const found = computed(() => violations(period.value, settings.rules, opts.value))
const result = computed(() => backtest(period.value, settings.rules, opts.value))
const shown = ref(20)

const byRule = computed(() => {
  const map = new Map<RuleId, number>()
  for (const v of found.value) map.set(v.rule, (map.get(v.rule) ?? 0) + 1)
  return [...map].sort((a, b) => b[1] - a[1])
})

// ---------- подбор лимита ----------

const sweepRule = ref<RuleId>('dayLossPct')
const table = computed(() => sweep(period.value, sweepRule.value, SWEEP[sweepRule.value], opts.value))
const bestRow = computed(() => table.value.reduce((b, x) => (x.result.limited > b.result.limited ? x : b), table.value[0]))

const fmtRule = (id: RuleId, v: number) => (unitOf(id) === '%' ? v.toFixed(2) + '%' : unitOf(id) === '$' ? fmtMoney(v, { sign: false }) : String(Math.round(v)))
const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
const diff = computed(() => result.value.limited - result.value.actual)
</script>

<template>
  <div class="rk">
    <div class="bar">
      <PeriodPicker v-model="listPeriod" />
      <AccountChips />
    </div>

    <section class="rk-top">
      <div class="card">
        <h3>{{ t('Мои правила') }}</h3>
        <p class="muted rk-lead">{{ t('Задайте лимиты под свой стиль — журнал покажет, где они нарушались и во что это обошлось. Пустое поле — правило выключено. Торговлю журнал не останавливает.') }}</p>
        <div class="rk-rules">
          <label v-for="r in RULES" :key="r.id" class="rk-rule" :title="r.hint()">
            <span>{{ r.label() }}</span>
            <input class="field" inputmode="decimal" :value="settings.rules[r.id] ?? ''" placeholder="—" @change="setRule(r.id, ($event.target as HTMLInputElement).value)" />
          </label>
        </div>
        <p v-if="!knowsBalance" class="muted rk-warn"><Icon name="info" :size="15" /> {{ t('Размер депозита неизвестен (нет снимка счёта) — правила в процентах пока не работают, используйте долларовые.') }}</p>
      </div>

      <div class="card">
        <h3>{{ t('Сегодня') }}</h3>
        <template v-if="hasRules">
          <div class="rk-state" :class="today.hit.length ? 'stop' : 'ok'">
            <Icon :name="today.hit.length ? 'lock' : 'check'" :size="20" />
            <div>
              <b>{{ today.hit.length ? t('На сегодня стоп') : t('Можно торговать') }}</b>
              <div v-if="today.hit.length" class="rk-hit">{{ today.hit.map(ruleLabel).join(' · ') }}</div>
            </div>
          </div>
          <dl class="rk-today">
            <div><dt>{{ t('Результат дня') }}</dt><dd :class="tone(today.net)">{{ fmtMoney(today.net) }}</dd></div>
            <div><dt>{{ t('Убыток дня, % депозита') }}</dt><dd>{{ isFinite(today.lossPct) ? Math.max(0, today.lossPct).toFixed(2) + '%' : '—' }}</dd></div>
            <div><dt>{{ t('Сделок сегодня') }}</dt><dd>{{ today.count }}</dd></div>
            <div><dt>{{ t('Убыточных подряд') }}</dt><dd>{{ today.streak }}</dd></div>
          </dl>
        </template>
        <p v-else class="muted">{{ t('Задайте хотя бы одно правило слева — здесь появится состояние лимитов на сегодня.') }}</p>
      </div>
    </section>

    <section v-if="hasRules" class="card">
      <h3>{{ t('Бэктест: если бы правила соблюдались') }}</h3>
      <div class="tiles">
        <div class="tile rk-tile">
          <div class="cap">{{ t('Как было') }}</div>
          <div class="tile-num" :class="tone(result.actual)">{{ fmtMoney(result.actual) }}</div>
          <div class="tile-sub">{{ plural(result.trades, ['сделка', 'сделки', 'сделок'], ['trade', 'trades']) }}</div>
        </div>
        <div class="tile rk-tile">
          <div class="cap">{{ t('Было бы по правилам') }}</div>
          <div class="tile-num" :class="tone(result.limited)">{{ fmtMoney(result.limited) }}</div>
          <div class="tile-sub">{{ t('пропущено {n}, убыток ограничен у {m}', { n: result.skipped, m: result.capped }) }}</div>
        </div>
        <div class="tile rk-tile">
          <div class="cap">{{ t('Разница') }}</div>
          <div class="tile-num" :class="tone(diff)">{{ fmtMoney(diff) }}</div>
          <div class="tile-sub">{{ diff > 0 ? t('столько стоили нарушения') : diff < 0 ? t('правила срезали бы прибыль') : t('правила ничего не изменили бы') }}</div>
        </div>
        <div class="tile rk-tile">
          <div class="cap">{{ t('Дней с нарушениями') }}</div>
          <div class="tile-num">{{ result.days }}</div>
          <div class="tile-sub">{{ t('нарушений всего: {n}', { n: found.length }) }}</div>
        </div>
      </div>
      <p class="muted rk-note">{{ t('Допущения: сделка, открытая после срабатывания дневного правила, не совершается; убыток сделки сверх лимита обрезается до лимита, как если бы стоял стоп.') }}</p>
    </section>

    <section class="card">
      <h3>{{ t('Подбор лимита') }}</h3>
      <div class="bar rk-sweep">
        <span class="muted">{{ t('Что было бы при разных значениях правила') }}</span>
        <select v-model="sweepRule" class="field">
          <option v-for="r in RULES" :key="r.id" :value="r.id">{{ r.label() }}</option>
        </select>
      </div>
      <div class="rk-scroll">
        <table class="rk-table">
          <thead>
            <tr>
              <th class="l">{{ t('Лимит') }}</th>
              <th>{{ t('Итог по правилу') }}</th>
              <th>{{ t('К факту') }}</th>
              <th>{{ t('Пропущено сделок') }}</th>
              <th>{{ t('Дней с остановкой') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="x in table" :key="x.value" :class="{ best: x === bestRow && x.result.limited > x.result.actual }">
              <td class="l">
                <b>{{ fmtRule(sweepRule, x.value) }}</b>
                <span v-if="x === bestRow && x.result.limited > x.result.actual" class="rk-best">{{ t('лучший итог') }}</span>
              </td>
              <td :class="tone(x.result.limited)">{{ fmtMoney(x.result.limited) }}</td>
              <td :class="tone(x.result.limited - x.result.actual)">{{ fmtMoney(x.result.limited - x.result.actual) }}</td>
              <td>{{ x.result.skipped + x.result.capped }}</td>
              <td>{{ x.result.days }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="muted rk-note">{{ t('Факт за период: {v}. Остальные ваши правила при подборе не учитываются — меняется только выбранное.', { v: fmtMoney(result.actual) }) }}</p>
    </section>

    <section v-if="hasRules" class="card">
      <h3>
        {{ t('Нарушения') }} <span class="muted rk-count">{{ found.length }}</span>
      </h3>
      <div v-if="byRule.length" class="rk-chips">
        <span v-for="[id, n] in byRule" :key="id" class="tagchip on">{{ ruleLabel(id) }} · {{ n }}</span>
      </div>
      <div v-if="found.length" class="rk-scroll">
        <table class="rk-table">
          <thead>
            <tr>
              <th class="l">{{ t('Дата') }}</th>
              <th class="l">{{ t('Сделка') }}</th>
              <th class="l">{{ t('Правило') }}</th>
              <th>{{ t('Значение') }}</th>
              <th>{{ t('Лимит') }}</th>
              <th>{{ t('Итог сделки') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(v, i) in found.slice(0, shown)" :key="i" class="click" tabindex="0" @click="ui.open = v.trade.id" @keydown.enter="ui.open = v.trade.id">
              <td class="l">{{ fmtDate(v.trade.open, true) }} <span class="muted">{{ fmtTime(v.trade.open) }}</span></td>
              <td class="l">
                <span class="pill" :class="v.trade.side > 0 ? 'long' : 'short'">{{ v.trade.side > 0 ? 'Long' : 'Short' }}</span> <b>{{ v.trade.sym }}</b>
              </td>
              <td class="l">{{ ruleLabel(v.rule) }}</td>
              <td class="down">{{ fmtRule(v.rule, v.value) }}</td>
              <td>{{ fmtRule(v.rule, v.limit) }}</td>
              <td :class="tone(netOf(v.trade))">{{ fmtMoney(netOf(v.trade)) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="muted none">{{ t('За этот период правила не нарушались') }}</p>
      <button v-if="found.length > shown" class="btn bordered rk-more" @click="shown += 50">{{ t('Показать ещё {n}', { n: Math.min(50, found.length - shown) }) }}</button>
    </section>
  </div>
</template>

<style>
.rk {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.rk-top {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 12px;
}
.rk-lead {
  margin: 0 0 12px;
  line-height: 1.45;
  font-size: 12.5px;
}
.rk-rules {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px 16px;
}
.rk-rule {
  display: grid;
  grid-template-columns: 1fr 90px;
  align-items: center;
  gap: 8px;
}
.rk-warn {
  display: flex;
  gap: 6px;
  margin: 12px 0 0;
  font-size: 12.5px;
  line-height: 1.4;
}
.rk-warn .icon {
  flex: none;
  color: var(--warn);
}
.rk-state {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  margin-bottom: 12px;
}
.rk-state.ok {
  background: color-mix(in srgb, var(--up) 14%, transparent);
}
.rk-state.ok .icon {
  color: var(--up);
}
.rk-state.stop {
  background: color-mix(in srgb, var(--down) 16%, transparent);
}
.rk-state.stop .icon {
  color: var(--down);
}
.rk-hit {
  font-size: 12px;
  color: var(--muted);
}
.rk-today {
  margin: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 16px;
}
.rk-today dt {
  color: var(--muted);
  font-size: 12px;
}
.rk-today dd {
  margin: 1px 0 0;
  font-weight: 600;
}
.rk-tile {
  border-radius: 10px;
  background: var(--panel-2);
}
.rk-note {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.4;
}
.rk-sweep {
  margin-bottom: 10px;
}
.rk-scroll {
  overflow-x: auto;
}
.rk-table {
  width: 100%;
  border-collapse: collapse;
}
.rk-table th,
.rk-table td {
  text-align: right;
  padding: 7px 10px;
  white-space: nowrap;
}
.rk-table th {
  font-weight: 500;
  font-size: 12px;
  color: var(--muted);
  border-bottom: 1px solid var(--border);
}
.rk-table .l {
  text-align: left;
}
.rk-table tbody tr {
  border-top: 1px solid color-mix(in srgb, var(--border) 55%, transparent);
}
.rk-table tr.click {
  cursor: pointer;
}
.rk-table tr.click:hover {
  background: var(--hover);
}
.rk-table tr.best {
  background: color-mix(in srgb, var(--up) 9%, transparent);
}
.rk-best {
  margin-left: 8px;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--up) 20%, transparent);
}
.rk-count {
  font-weight: 400;
  margin-left: 4px;
}
.rk-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}
.rk-more {
  margin-top: 10px;
}
@media (max-width: 899px) {
  .rk-top {
    grid-template-columns: minmax(0, 1fr);
  }
  .rk-rules {
    grid-template-columns: 1fr;
  }
}
</style>
