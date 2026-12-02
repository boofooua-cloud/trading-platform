<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import Icon from '../../src/components/Icon.vue'
import ProductSwitch from '../../src/components/ProductSwitch.vue'
import Popover from './components/Popover.vue'
import { load, save } from '../../src/lib/storage'
import { onWake } from '../../src/lib/wake'
import SyncDialog from './components/SyncDialog.vue'
import TipCard from './components/TipCard.vue'
import AccountChips from './components/AccountChips.vue'
import { tests as books } from '../../src/stores/tests'
import ChartModal from './components/ChartModal.vue'
import TradeDrawer from './components/TradeDrawer.vue'
import { i18n, t } from './lib/i18n'
import { boards, initBoards } from './store/boards'
import { startBridgeConfig } from './store/bridgeConfig'
import { initExtras } from './store/extras'
import { initTests } from './store/tests'
import { startTests } from './store/testbooks'
import { pollCollector, refreshServer, startCollector } from './store/collector'
import { init, pollNow, prefs, setDemo, refresh, state } from './store/journal'
import { cloud, startSync } from './store/sync'
import { startTips, tips, toggleTips } from './store/tips'
import { shownBooks, tvxHome, ui, type Tab } from './store/view'
import Accounts from './views/Accounts.vue'
import Board from './views/Board.vue'
import Journal from './views/Journal.vue'
import Notes from './views/Notes.vue'
import Risk from './views/Risk.vue'
import Tests from './views/Tests.vue'
import Trades from './views/Trades.vue'

const TABS: { id: Tab; label: () => string; icon: string }[] = [
  { id: 'board', label: () => t('Сводка'), icon: 'dashboard' },
  { id: 'trades', label: () => t('Сделки'), icon: 'list' },
  { id: 'journal', label: () => t('Журнал'), icon: 'columns' },
  { id: 'risk', label: () => t('Риск'), icon: 'gauge' },
  { id: 'notes', label: () => t('Заметки'), icon: 'note' },
  { id: 'tests', label: () => t('Тесты'), icon: 'flask' },
  { id: 'accounts', label: () => t('Счета'), icon: 'lock' },
]
/** в нижней панели телефона — шесть разделов; «Счета» там — в меню «Ещё» в шапке */
const PHONE_TABS = TABS.filter((x) => x.id !== 'accounts')

// ---------- тема: по умолчанию как в tvx, переключается отдельно ----------

type Theme = 'dark' | 'light'
const systemTheme = (): Theme => (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
const savedTheme = load<string>('j:theme', '') || load<{ themePref?: string }>('app', {}).themePref
const theme = ref<Theme>(savedTheme === 'dark' || savedTheme === 'light' ? savedTheme : systemTheme())
watch(
  theme,
  (v) => {
    document.documentElement.dataset.theme = v
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', v === 'dark' ? '#0f1217' : '#ffffff')
  },
  { immediate: true },
)
const toggleLang = () => (i18n.lang = i18n.lang === 'ru' ? 'en' : 'ru')
function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  save('j:theme', theme.value)
}

// ---------- раздел в адресе ----------

function fromHash() {
  const h = location.hash
  if (h.startsWith('#sync=')) {
    ui.syncCode = h.slice(6)
    ui.syncOpen = true
    history.replaceState(null, '', location.pathname)
    return
  }
  const id = h.replace(/^#\/?/, '')
  if (TABS.some((x) => x.id === id)) ui.tab = id as Tab
}
watch(
  () => ui.tab,
  (tab) => {
    const want = tab === 'board' ? location.pathname : '#/' + tab
    if ((location.hash || location.pathname) !== want) history.replaceState(null, '', want)
    document.querySelector('.main')?.scrollTo({ top: 0 })
  },
)

// ---------- обновление ----------

const busy = computed(() => Object.values(state.jobs).some((j) => j.busy))
const canRefresh = computed(() => (state.bridge === 'ready' && state.accounts.some((a) => a.local)) || state.accounts.some((a) => a.server))
/** Догрузить сейчас у обоих источников: у моста и у сборщика на сервере */
const refreshAll = () => {
  void refresh()
  void refreshServer()
}
const failed = computed(() => state.accounts.some((a) => state.jobs[a.id]?.error))

onMounted(async () => {
  fromHash()
  window.addEventListener('hashchange', fromHash)
  // доски и настройки поднимаются до синхронизации: она сразу сверяет их с другими устройствами
  await Promise.all([init(), initBoards(), initExtras(), initTests()])
  startTests()
  startSync()
  startBridgeConfig()
  void startCollector()
  startTips()
  // историю догружает мост, по своему расписанию; журнал лишь чаще спрашивает его, когда на него смотрят
  onWake(() => {
    ui.now = Date.now()
    pollNow()
    pollCollector()
  })
  setInterval(() => (ui.now = Date.now()), 60_000)
})

// в журнале тестов счета не нужны: сделки берутся из сохранённых графиков
const empty = computed(() => state.ready && !state.accounts.length && !prefs.tests)
/** разделы, которым нужны сделки: без счетов вместо них — приветствие */
/** сколько источников в нынешнем режиме и что из них выбрано — подпись кнопки «С чем работаем» */
const sourceCount = computed(() => (prefs.tests ? books.books.length : state.accounts.length))
const sourceLabel = computed(() => {
  const all = prefs.tests ? books.books.map((b) => ({ id: b.id, name: b.name })) : state.accounts.map((a) => ({ id: a.id, name: a.label }))
  const picked = prefs.tests ? shownBooks() : prefs.accounts
  const on = all.filter((x) => !picked.length || picked.includes(x.id))
  if (on.length === all.length) return prefs.tests ? t('Все журналы') : t('Все счета')
  return on.length === 1 ? on[0].name : t('{n} из {m}', { n: on.length, m: all.length })
})
const dataTab = computed(() => ui.tab !== 'accounts' && ui.tab !== 'notes' && ui.tab !== 'tests')
const loaded = computed(() => state.ready && boards.loaded)
</script>

<template>
  <div class="app">
    <header class="top">
      <!-- графики и журнал — две части tvx; переключатель стоит первым, как и в верхней панели терминала -->
      <ProductSwitch
        class="products"
        current="journal"
        :href="tvxHome()"
        :labels="{ charts: t('Графики'), journal: t('Журнал') }"
        :hint="t('Открыть терминал tvx')"
        :label="t('Части tvx')"
        :compact-below="1280"
      />
      <nav class="tabs" :aria-label="t('Разделы')">
        <button v-for="x in TABS" :key="x.id" class="tab" :class="{ on: ui.tab === x.id }" :title="x.label()" @click="ui.tab = x.id">
          <Icon :name="x.icon" :size="18" /><span>{{ x.label() }}</span>
          <i v-if="x.id === 'accounts' && failed" class="dot-warn" />
        </button>
      </nav>
      <div class="mode" role="radiogroup" :aria-label="t('Какой журнал открыт')">
        <button role="radio" :aria-checked="!prefs.tests" :class="{ on: !prefs.tests }" :title="t('Сделки с биржи, результат в долларах')" @click="prefs.tests = false">{{ t('Биржа') }}</button>
        <button role="radio" :aria-checked="prefs.tests" :class="{ on: prefs.tests }" :title="t('Журналы тестов: сделки «на бумаге», результат в R')" @click="prefs.tests = true"><Icon name="flask" :size="14" />{{ t('Тесты') }}<span class="mode-r"> · R</span></button>
      </div>
      <span class="grow" />
      <Popover v-if="dataTab && sourceCount > 1" class="src" align="right">
        <template #button="{ toggle }">
          <button class="btn src-btn" data-test="sources" :title="t('С чем работаем: счета или журналы тестов')" @click="toggle">
            <Icon :name="prefs.tests ? 'flask' : 'layers'" :size="16" /><span>{{ sourceLabel }}</span><Icon name="chevron" :size="14" />
          </button>
        </template>
        <div class="src-pop">
          <div class="cap">{{ t('С чем работаем') }}</div>
          <AccountChips />
          <p class="muted">{{ t('Выбор действует на сводку, сделки, журнал и риск. Счета и журналы тестов не смешиваются: их разделяет переключатель «Биржа · Тесты».') }}</p>
        </div>
      </Popover>
      <button v-if="canRefresh" class="btn" :disabled="busy" :title="t('Обновить с бирж')" :aria-label="t('Обновить с бирж')" @click="refreshAll()">
        <Icon name="refresh" :size="18" :class="{ spin: busy }" />
      </button>
      <!-- компьютер: всё кнопками; телефон: то же одним меню «Ещё» — в шапке места только на переключатели -->
      <button class="btn no-phone" :title="t('Синхронизация устройств')" :aria-label="t('Синхронизация устройств')" @click="ui.syncOpen = true">
        <Icon :name="cloud.code && cloud.online ? 'cloud' : 'cloudOff'" :size="18" :class="{ faint: !cloud.code }" />
      </button>
      <button class="btn no-phone" :class="{ on: tips.current }" :title="t('Подсказка дня: приёмы работы с журналом')" :aria-label="t('Подсказка дня: приёмы работы с журналом')" @click="toggleTips"><Icon name="bulb" :size="18" /></button>
      <button class="btn no-phone" :title="t('Тёмная или светлая тема')" :aria-label="t('Тёмная или светлая тема')" @click="toggleTheme"><Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="18" /></button>
      <button class="btn lang no-phone" :aria-label="t('Язык')" @click="toggleLang">{{ i18n.lang === 'ru' ? 'EN' : 'RU' }}</button>
      <Popover class="only-phone" align="right">
        <template #button="{ open, toggle }">
          <button class="btn more" :class="{ on: open || ui.tab === 'accounts' }" :title="t('Ещё: счета и настройки')" :aria-label="t('Ещё: счета и настройки')" @click="toggle">
            <Icon name="more" :size="18" /><i v-if="failed" class="dot-warn" />
          </button>
        </template>
        <template #default="{ close }">
          <button class="menu-item" :class="{ on: ui.tab === 'accounts' }" @click="(ui.tab = 'accounts'), close()">
            <Icon name="lock" :size="16" />{{ t('Счета') }}<i v-if="failed" class="dot-warn in-menu" />
          </button>
          <button class="menu-item" @click="(ui.syncOpen = true), close()"><Icon :name="cloud.code && cloud.online ? 'cloud' : 'cloudOff'" :size="16" />{{ t('Синхронизация устройств') }}</button>
          <button class="menu-item" @click="toggleTips(), close()"><Icon name="bulb" :size="16" />{{ t('Подсказка дня') }}</button>
          <button class="menu-item" @click="toggleTheme(), close()"><Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="16" />{{ theme === 'dark' ? t('Светлая тема') : t('Тёмная тема') }}</button>
          <button class="menu-item" @click="toggleLang(), close()"><Icon name="text" :size="16" />{{ i18n.lang === 'ru' ? 'English' : 'Русский' }}</button>
        </template>
      </Popover>
    </header>

    <div v-if="prefs.tests && dataTab" class="demo-bar">
      <Icon name="flask" :size="16" />
      <span>{{ t('Журналы тестов: сделки — их записи, результат в рисках (R).') }}</span>
      <button class="linkish" @click="ui.tab = 'tests'">{{ t('Журналы и записи') }}</button>
      <button class="linkish" @click="prefs.tests = false">{{ t('К сделкам с биржи') }}</button>
    </div>
    <div v-else-if="prefs.demo && dataTab" class="demo-bar">
      <Icon name="info" :size="16" />
      <span>{{ t('Это демо-данные, а не ваши сделки.') }}</span>
      <button class="linkish" @click="ui.tab = 'accounts'">{{ t('Подключить свою биржу') }}</button>
      <button class="linkish" @click="setDemo(false)">{{ t('Убрать демо') }}</button>
    </div>

    <main class="main scroll">
      <div class="wrap">
        <div v-if="!loaded" class="loading"><span class="spinner" /></div>
        <section v-else-if="empty && dataTab" class="welcome card">
          <img src="/icon.svg" width="56" height="56" alt="" />
          <h1>{{ t('Журнал сделок без сервера и регистрации') }}</h1>
          <p class="muted">
            {{ t('Подключите Binance или Bybit ключом «только чтение» — журнал сам соберёт сделки и покажет результат, просадку, комиссии, лучшие монеты и часы. Ключи остаются на вашем компьютере.') }}
          </p>
          <div class="welcome-btns">
            <button class="btn primary big" @click="ui.tab = 'accounts'"><Icon name="lock" :size="18" /> {{ t('Подключить биржу') }}</button>
            <button class="btn bordered big" @click="setDemo(true)"><Icon name="play" :size="18" /> {{ t('Посмотреть на демо-данных') }}</button>
          </div>
          <button class="linkish muted" @click="ui.syncOpen = true">{{ t('Уже пользуетесь на другом устройстве? Подключите синхронизацию') }}</button>
        </section>
        <template v-else>
          <Board v-if="ui.tab === 'board'" />
          <Trades v-else-if="ui.tab === 'trades'" />
          <Journal v-else-if="ui.tab === 'journal'" />
          <Risk v-else-if="ui.tab === 'risk'" />
          <Notes v-else-if="ui.tab === 'notes'" />
          <Tests v-else-if="ui.tab === 'tests'" />
          <Accounts v-else />
        </template>
      </div>
    </main>

    <nav class="bottom" :aria-label="t('Разделы')">
      <button v-for="x in PHONE_TABS" :key="x.id" class="btab" :class="{ on: ui.tab === x.id }" @click="ui.tab = x.id">
        <Icon :name="x.icon" :size="22" /><span>{{ x.label() }}</span>
      </button>
    </nav>

    <Transition name="tip">
      <TipCard v-if="tips.current" />
    </Transition>
    <TradeDrawer />
    <ChartModal />
    <SyncDialog v-if="ui.syncOpen" />
  </div>
</template>

<style>
.app {
  height: 100%;
  display: flex;
  flex-direction: column;
}
.top {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 50px;
  padding: 0 10px;
  padding-top: env(safe-area-inset-top);
  box-sizing: content-box;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}
.tabs {
  display: flex;
  gap: 2px;
}
.tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 11px;
  border-radius: 7px;
  color: var(--muted);
  white-space: nowrap;
}
.tab:hover {
  color: var(--text);
  background: var(--hover);
}
.tab.on {
  color: var(--sel);
  background: var(--sel-bg);
}
.dot-warn {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--warn);
}
.only-phone {
  display: none;
  position: relative;
}
.more {
  position: relative;
}
.dot-warn.in-menu {
  position: static;
  margin-left: auto;
}
.lang {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.products {
  margin-right: 10px;
}
/* черта между частями tvx и разделами журнала: иначе они читаются одним рядом вкладок */
.tabs {
  padding-left: 10px;
  border-left: 1px solid var(--border);
}
.faint {
  opacity: 0.5;
}
.demo-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  font-size: 12.5px;
  background: color-mix(in srgb, var(--warn) 13%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--warn) 35%, transparent);
  flex-wrap: wrap;
}
.demo-bar .icon {
  color: var(--warn);
}
.demo-bar .linkish {
  text-decoration: underline;
}
.main {
  flex: 1;
  min-height: 0;
}
.wrap {
  max-width: 1320px;
  margin: 0 auto;
  padding: 12px;
}
.mode {
  display: flex;
  gap: 2px;
  padding: 2px;
  margin-left: 6px;
  border-radius: 9px;
  background: var(--panel-2);
  flex: none;
}
.mode button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  color: var(--muted);
  font-size: 12.5px;
  white-space: nowrap;
}
.mode button.on {
  background: var(--panel);
  color: var(--text);
  box-shadow: 0 0 0 1px var(--border);
}
.loading {
  display: grid;
  place-items: center;
  padding: 80px 0;
}
.welcome {
  max-width: 620px;
  margin: 6vh auto 0;
  padding: 32px 28px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  text-align: center;
}
.welcome img {
  border-radius: 13px;
}
.welcome h1 {
  margin: 0;
  font-size: 22px;
  letter-spacing: -0.01em;
  text-wrap: balance;
}
.welcome p {
  margin: 0;
  line-height: 1.5;
  font-size: 14px;
}
.welcome-btns {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: center;
  margin-top: 6px;
}
.big {
  height: 42px;
  padding: 0 16px;
}
.bottom {
  display: none;
}
/* тесно: подпись остаётся только у открытого раздела, остальные — значками с подсказкой */
@media (max-width: 1299px) {
  .tab:not(.on) span {
    display: none;
  }
  .tab {
    padding: 0 9px;
  }
}
@media (max-width: 899px) {
  .tabs,
  .no-phone {
    display: none;
  }
  .mode {
    margin-left: 2px;
  }
  .products {
    margin-right: 0;
  }
  .only-phone {
    display: inline-flex;
  }
  .wrap {
    padding: 8px;
  }
  .bottom {
    flex: none;
    display: grid;
    grid-template-columns: repeat(6, 1fr);
    border-top: 1px solid var(--border);
    background: var(--panel);
    padding-bottom: env(safe-area-inset-bottom);
  }
  .btab {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 7px 0 6px;
    color: var(--muted);
    font-size: 11px;
  }
  .btab.on {
    color: var(--sel);
  }
  .btab .dot-warn {
    right: calc(50% - 16px);
  }
  .welcome {
    margin-top: 2vh;
    padding: 24px 18px;
  }
}
/* узкий телефон: «· R» уступает место переключателям */
@media (max-width: 399px) {
  .mode-r {
    display: none;
  }
}
@media (max-width: 339px) {
  .mode .icon {
    display: none;
  }
}
.src-btn {
  gap: 6px;
  font-size: 12.5px;
}
.src-pop {
  width: min(360px, 86vw);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.src-pop .acct-chips {
  flex-wrap: wrap;
}
.src-pop p {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
}
@media (max-width: 899px) {
  .src {
    display: none;
  }
}
</style>
