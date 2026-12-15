<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ArrowRight, CalendarDays, ReceiptText, RefreshCw } from '@lucide/vue'
import { api } from '../../api/client'
import type { AdminOrder } from '../../api/orders'
import { formatOrderNumber, money } from '../../stores/format'
import { businessDate, fulfillmentLabels, paymentLabels } from './orders/state'

interface Dashboard {
  asOf: string
  timezone: string
  todayFen: number
  monthFen: number
  totalOrders: number
  activeSubscriptions: number
  expiredSubscriptions: number
  verification: number
  fulfillment: number
  refunds: number
  next24h: number
  next48h: number
  next7d: number
  recentOrders: Array<
    Pick<
      AdminOrder,
      | 'id'
      | 'orderNo'
      | 'productNameSnapshot'
      | 'createdAt'
      | 'paymentStatus'
      | 'fulfillmentStatus'
      | 'amountFen'
    > & { customerName: string }
  >
}
const queues = [
  { label: '待核款', queue: 'PENDING_VERIFICATION', key: 'verification' },
  { label: '待履约', queue: 'PROCESSING', key: 'fulfillment' },
  { label: '待退款', queue: 'REFUND_PENDING', key: 'refunds' },
] as const
const windows = [
  { label: '24 小时内', expiry: 'NEXT_24H', key: 'next24h' },
  { label: '48 小时内', expiry: 'NEXT_48H', key: 'next48h' },
  { label: '7 天内', expiry: 'UPCOMING', key: 'next7d' },
] as const
const stats = ref<Dashboard>()
const loading = ref(false)
const error = ref('')
async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    stats.value = await api<Dashboard>('/admin/dashboard')
  } catch (e) {
    error.value = e instanceof Error ? e.message : '经营概览读取失败'
  } finally {
    loading.value = false
  }
}
onMounted(load)
</script>
<template>
  <section :aria-busy="loading">
    <div class="page-heading">
      <div>
        <span class="eyebrow">OVERVIEW</span>
        <h1>经营概览</h1>
        <p v-if="stats" class="muted">
          更新于 {{ businessDate(stats.asOf, stats.timezone) }} ·
          {{ stats.timezone }}
        </p>
      </div>
      <ElButton :loading="loading" @click="load"
        ><RefreshCw v-if="!loading" :size="14" />{{
          error ? '重试' : '刷新'
        }}</ElButton
      >
    </div>
    <p v-if="error" class="form-error" role="alert">
      {{ error }}<span v-if="stats">，仍显示上次获取的数据。</span>
    </p>
    <p v-if="loading && !stats" role="status">正在读取经营概览…</p>
    <template v-if="stats">
      <div class="tasks">
        <section class="panel">
          <div class="panel-heading">
            <h2><ReceiptText :size="18" />订单待办</h2>
            <RouterLink class="text-link" to="/admin/orders"
              >订单管理 <ArrowRight :size="14"
            /></RouterLink>
          </div>
          <div class="shortcuts">
            <RouterLink
              v-for="item in queues"
              :key="item.key"
              :to="{ path: '/admin/orders', query: { queue: item.queue } }"
            >
              {{ item.label }}<strong>{{ stats[item.key] }}</strong>
            </RouterLink>
          </div>
        </section>
        <section class="panel expiry">
          <div class="panel-heading">
            <h2><CalendarDays :size="18" />订阅即将到期</h2>
            <RouterLink class="text-link" to="/admin/subscriptions"
              >订阅管理 <ArrowRight :size="14"
            /></RouterLink>
          </div>
          <div class="shortcuts">
            <RouterLink
              v-for="item in windows"
              :key="item.key"
              :to="{
                path: '/admin/subscriptions',
                query: { expiry: item.expiry, status: 'ACTIVE' },
              }"
            >
              {{ item.label }}<strong>{{ stats[item.key] }}</strong>
            </RouterLink>
          </div>
        </section>
      </div>
      <p class="note">
        仅统计有效订阅。到期数量从当前时刻起累计，较长时段包含较短时段。
      </p>
      <div class="metric-grid">
        <article class="panel metric-card">
          今日净收款<strong>{{ money(stats.todayFen) }}</strong>
          <small>今日核实收款减退款</small>
        </article>
        <article class="panel metric-card">
          本月净收款<strong>{{ money(stats.monthFen) }}</strong>
          <small>本月核实收款减退款</small>
        </article>
        <article class="panel metric-card">
          累计订单<strong>{{ stats.totalOrders }}</strong>
          <small>全部可见订单</small>
        </article>
        <article class="panel metric-card">
          有效订阅<strong>{{ stats.activeSubscriptions }}</strong>
          <small>另有 {{ stats.expiredSubscriptions }} 条已到期</small>
        </article>
      </div>
      <section class="panel">
        <div class="panel-heading">
          <h2>最近订单</h2>
          <RouterLink class="text-link" to="/admin/orders"
            >全部订单 <ArrowRight :size="14"
          /></RouterLink>
        </div>
        <p v-if="!stats.recentOrders.length" class="empty">暂无订单</p>
        <RouterLink
          v-for="o in stats.recentOrders"
          :key="o.id"
          class="order"
          :to="{ path: '/admin/orders', query: { orderId: o.id } }"
        >
          <span
            ><b>{{ o.productNameSnapshot }}</b
            ><small>{{ formatOrderNumber(o.orderNo) }}</small></span
          >
          <span
            >{{ o.customerName
            }}<small>{{
              businessDate(o.createdAt, stats.timezone)
            }}</small></span
          >
          <span
            >{{ paymentLabels[o.paymentStatus]
            }}<small>{{ fulfillmentLabels[o.fulfillmentStatus] }}</small></span
          >
          <b>{{ money(o.amountFen) }}</b><ArrowRight :size="16" />
        </RouterLink>
      </section>
    </template>
  </section>
</template>
<style scoped>
.tasks,
.shortcuts,
.order {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px;
}
h2,
.text-link {
  display: flex;
  align-items: center;
  gap: 7px;
}
h2 svg,
.order svg,
.text-link {
  color: #305fbf;
}
.shortcuts {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding: 0 20px 20px;
}
.shortcuts a {
  overflow-wrap: anywhere;
  text-align: center;
  background: #f1f6ff;
  color: #44597c;
  padding: 14px 0;
  border-radius: 8px;
  font-size: 13px;
}
.shortcuts strong {
  display: block;
  margin-top: 6px;
  font-size: 28px;
  color: #2456b8;
}
.expiry .shortcuts a {
  background: #fff6e9;
  color: #805421;
}
.expiry .shortcuts strong,
.expiry h2 svg {
  color: #a5520c;
}
.shortcuts a:hover,
.shortcuts a:focus-visible {
  box-shadow: inset 0 0 0 1px currentColor;
}
.note,
.metric-card small,
.order small,
.empty {
  color: #66738a;
  font-size: 12px;
  line-height: 1.6;
}
.note {
  margin: 10px 2px 22px;
}
.metric-card,
.order {
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.metric-card strong {
  font-size: clamp(18px, 2vw, 26px);
}
.order {
  grid-template-columns: 2fr 1.4fr 1fr 1fr auto;
  align-items: center;
  padding: 16px 24px;
  border-top: 1px solid #edf0f6;
}
.order:hover,
.order:focus-visible {
  background: #f4f8ff;
}
.order small {
  display: block;
  margin-top: 4px;
}
.order > b {
  text-align: right;
}
.empty {
  padding: 0 24px 20px;
}
@media (max-width: 1100px) {
  .tasks {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }
}
@media (max-width: 680px) {
  .shortcuts {
    padding: 0 12px 12px;
    gap: 6px;
  }
  .shortcuts a {
    font-size: 12px;
  }
  .order {
    grid-template-columns: minmax(0, 1fr) minmax(0, 42%);
    gap: 12px;
    padding: 14px 18px;
  }
  .order > span:nth-child(2) {
    grid-column: 1;
    grid-row: 2;
  }
  .order > span:nth-child(3) {
    text-align: right;
  }
  .order > svg {
    display: none;
  }
}
</style>
