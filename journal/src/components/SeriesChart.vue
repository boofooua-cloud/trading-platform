<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '../lib/i18n'
import { niceTicks, useWidth } from './useSize'

/** Линия или область по ряду значений: точки идут с равным шагом (дни, недели, часы) */
export interface Point {
  label: string
  /** полная подпись для подсказки */
  full: string
  value: number
}
const props = defineProps<{
  points: Point[]
  height: number
  area?: boolean
  /** окрашивать по знаку последнего значения (прибыль/убыток); иначе — нейтральный цвет */
  signed?: boolean
  fmt: (v: number) => string
  axis: (v: number) => string
  label: string
}>()

const box = ref<HTMLElement | null>(null)
const width = useWidth(box)
const PAD = { top: 10, right: 50, bottom: 20, left: 4 }

const pts = computed(() => props.points.map((p, i) => ({ ...p, i, ok: isFinite(p.value) })))

const scale = computed(() => {
  let lo = Infinity
  let hi = -Infinity
  for (const p of pts.value) {
    if (!p.ok) continue
    if (p.value < lo) lo = p.value
    if (p.value > hi) hi = p.value
  }
  if (!isFinite(lo)) {
    lo = 0
    hi = 1
  }
  // область рисуется от нуля, поэтому ноль должен быть на шкале
  if (props.area) {
    lo = Math.min(lo, 0)
    hi = Math.max(hi, 0)
  }
  if (lo === hi) hi = lo + 1
  const pad = (hi - lo) * 0.08
  const w = Math.max(10, width.value - PAD.left - PAD.right)
  const h = Math.max(10, props.height - PAD.top - PAD.bottom)
  const n = Math.max(1, pts.value.length - 1)
  const lo2 = lo - (lo < 0 || !props.area ? pad : 0)
  const hi2 = hi + pad
  return { x: (i: number) => PAD.left + (i / n) * w, y: (v: number) => PAD.top + (1 - (v - lo2) / (hi2 - lo2)) * h, lo: lo2, hi: hi2, w, n }
})

const path = computed(() => {
  const { x, y } = scale.value
  let line = ''
  let pen = false
  let first = -1
  let last = -1
  for (const p of pts.value) {
    if (!p.ok) {
      pen = false
      continue
    }
    line += `${pen ? 'L' : 'M'}${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`
    pen = true
    if (first < 0) first = p.i
    last = p.i
  }
  const zero = y(Math.max(scale.value.lo, Math.min(scale.value.hi, 0))).toFixed(1)
  return { line, area: first >= 0 ? `${line}L${x(last).toFixed(1)},${zero}L${x(first).toFixed(1)},${zero}Z` : '' }
})

const yTicks = computed(() => niceTicks(scale.value.lo, scale.value.hi, Math.max(2, Math.min(5, Math.floor(props.height / 50)))).map((v) => ({ v, y: scale.value.y(v) })))
const xTicks = computed(() => {
  const n = pts.value.length
  if (n < 2) return []
  const count = Math.max(2, Math.min(7, Math.floor(width.value / 90)))
  const step = Math.max(1, Math.round((n - 1) / (count - 1)))
  const out: { x: number; label: string; anchor: string }[] = []
  for (let i = 0; i < n; i += step) out.push({ x: scale.value.x(i), label: pts.value[i].label, anchor: i === 0 ? 'start' : 'middle' })
  return out
})

const lastValue = computed(() => [...pts.value].reverse().find((p) => p.ok)?.value ?? 0)
const tone = computed(() => (!props.signed ? 'neu' : lastValue.value >= 0 ? 'pos' : 'neg'))

const hover = ref<number | null>(null)
function move(e: PointerEvent) {
  const rect = box.value!.getBoundingClientRect()
  const { w, n } = scale.value
  const i = Math.round(((e.clientX - rect.left - PAD.left) / w) * n)
  hover.value = Math.max(0, Math.min(pts.value.length - 1, i))
}
const tip = computed(() => {
  const p = hover.value == null ? null : pts.value[hover.value]
  if (!p) return null
  const x = scale.value.x(p.i)
  return { p, x, y: p.ok ? scale.value.y(p.value) : PAD.top, flip: x > width.value * 0.6 }
})
</script>

<template>
  <div ref="box" class="sc" :class="tone" :style="{ height: height + 'px' }" @pointermove="move" @pointerleave="hover = null">
    <svg v-if="path.line" :width="width" :height="height" role="img" :aria-label="label">
      <g class="grid">
        <line v-for="k in yTicks" :key="k.v" :x1="PAD.left" :x2="width - PAD.right" :y1="k.y" :y2="k.y" :class="{ zero: k.v === 0 }" />
      </g>
      <path v-if="area" class="fill" :d="path.area" />
      <path class="line" :d="path.line" />
      <g class="axis">
        <text v-for="k in yTicks" :key="k.v" :x="width - PAD.right + 6" :y="k.y + 4">{{ axis(k.v) }}</text>
        <text v-for="(k, i) in xTicks" :key="i" :x="k.x" :y="height - 5" :text-anchor="k.anchor">{{ k.label }}</text>
      </g>
      <g v-if="tip">
        <line class="cross" :x1="tip.x" :x2="tip.x" :y1="PAD.top" :y2="height - PAD.bottom" />
        <circle v-if="tip.p.ok" class="dot" :cx="tip.x" :cy="tip.y" r="4" />
      </g>
    </svg>
    <p v-else class="muted sc-none">{{ t('Нет данных') }}</p>
    <div v-if="tip && path.line" class="tip" :class="{ flip: tip.flip }" :style="{ left: tip.x + 'px', top: Math.max(2, Math.min(height - 54, tip.y - 50)) + 'px' }">
      <b>{{ fmt(tip.p.value) }}</b>
      <span class="muted">{{ tip.p.full }}</span>
    </div>
  </div>
</template>

<style>
.sc {
  position: relative;
  width: 100%;
  touch-action: pan-y;
}
.sc svg {
  display: block;
}
.sc.pos {
  --tone: var(--up);
}
.sc.neg {
  --tone: var(--down);
}
.sc.neu {
  --tone: var(--accent);
}
.sc .line {
  fill: none;
  stroke: var(--tone);
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.sc .fill {
  fill: var(--tone);
  opacity: 0.14;
}
.sc .grid line {
  stroke: var(--border);
  stroke-dasharray: 2 4;
  opacity: 0.7;
}
.sc .grid line.zero {
  stroke-dasharray: none;
  opacity: 1;
}
.sc .axis text {
  fill: var(--muted);
  font-size: 11px;
}
.sc .cross {
  stroke: var(--muted);
  opacity: 0.6;
}
.sc .dot {
  fill: var(--tone);
  stroke: var(--panel);
  stroke-width: 2;
}
.sc-none {
  display: grid;
  place-items: center;
  height: 100%;
  margin: 0;
}
</style>
