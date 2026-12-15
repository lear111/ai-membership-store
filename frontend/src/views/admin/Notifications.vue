<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ArrowRight, Mail, RefreshCw } from '@lucide/vue'
import { api } from '../../api/client'
import type { PageResult } from '../../api/subscriptions'
import { settings } from '../../stores/settings'

const kinds = {
  ADMIN_ORDER_PAYMENT_CLAIMED: '普通订单待核款',
  ADMIN_RENEWAL_PAYMENT_CLAIMED: '续费订单待核款',
  ADMIN_SUBSCRIPTION_EXPIRY_REMINDER: '订阅即将到期',
  ADMIN_SUBSCRIPTION_EXPIRY_URGENT: '6 小时紧急提醒',
  CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER: '客户续费提醒',
}
const statuses = {
  PENDING: { text: '待发送', color: 'amber' },
  SENDING: { text: '发送中', color: 'blue' },
  ACCEPTED: { text: '已受理', color: 'green' },
  FAILED: { text: '发送失败', color: 'red' },
  UNKNOWN: { text: '结果未知', color: 'amber' },
  SKIPPED: { text: '已跳过', color: 'gray' },
}
type OrderLink = { id: string; orderNo: string }
interface RecordRow {
  id: string
  kind: keyof typeof kinds
  status: keyof typeof statuses
  customerName: string | null
  recipient: string | null
  subscription: { id: string; name: string } | null
  order: OrderLink | null
  renewal: OrderLink | null
  attempts: number
  createdAt: string
  startedAt: string | null
  acceptedAt: string | null
  nextAttemptAt: string | null
  reason: string | null
}

const kind = ref('')
const status = ref('')
const orderNo = ref('')
const data = ref<PageResult<RecordRow>>()
const loading = ref(false)
const error = ref('')
const timezone = computed(() => settings.state.value.timezone)
const clock = computed(
  () =>
    new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'short',
      timeStyle: 'medium',
      hourCycle: 'h23',
      timeZone: timezone.value,
    }),
)
const stamp = (iso: string) => clock.value.format(new Date(iso))
let appliedOrder = ''
async function load(page = 1) {
  if (loading.value) return
  loading.value = true
  error.value = ''
  if (page === 1) appliedOrder = orderNo.value.trim()
  const query = new URLSearchParams({ page: String(page) })
  if (kind.value) query.set('kind', kind.value)
  if (status.value) query.set('status', status.value)
  if (appliedOrder) query.set('orderNo', appliedOrder)
  try {
    data.value = await api<PageResult<RecordRow>>(
      '/admin/notifications?' + query,
    )
  } catch (e) {
    data.value = undefined
    error.value = (e as Error).message
  } finally {
    loading.value = false
  }
}

onMounted(() => load())
</script>

<template>
  <section>
    <div class="page-heading">
      <div>
        <span class="eyebrow">EMAIL</span>
        <h1>邮件记录</h1>
      </div>
      <ElButton :disabled="loading" @click="load(data?.page)"
        ><RefreshCw :size="14" /> 刷新</ElButton
      >
    </div>
    <p class="muted hint">
      仅显示已创建的邮件任务。已受理表示邮件服务商已接收请求，实际送达以收件方为准。
    </p>
    <p class="hint">
      <RouterLink
        class="text-link"
        :to="{
          path: '/admin/subscriptions',
          query: { expiry: 'UPCOMING', status: 'ACTIVE' },
        }"
      >
        查看临期订阅，跟进未激活或无邮箱的客户 <ArrowRight :size="14" />
      </RouterLink>
    </p>
    <div class="panel">
      <form class="toolbar" @submit.prevent="load()">
        <ElSelect
          v-model="kind"
          aria-label="通知类型"
          :disabled="loading"
          @change="load()"
        >
          <ElOption value="" label="全部通知类型" />
          <ElOption
            v-for="(label, key) in kinds"
            :key="key"
            :value="key"
            :label="label"
          />
        </ElSelect>
        <ElSelect
          v-model="status"
          aria-label="发送状态"
          :disabled="loading"
          @change="load()"
        >
          <ElOption value="" label="全部状态" />
          <ElOption
            v-for="(item, key) in statuses"
            :key="key"
            :value="key"
            :label="item.text"
          />
        </ElSelect>
        <ElInput
          v-model="orderNo"
          aria-label="关联订单号"
          placeholder="输入完整订单号"
          maxlength="40"
          clearable
          :disabled="loading"
          @clear="load()"
        />
        <ElButton type="primary" native-type="submit" :disabled="loading"
          >查询</ElButton
        >
      </form>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div v-else-if="loading" class="empty-state" role="status">读取中…</div>
      <div v-else-if="!data?.items.length" class="empty-state">
        <Mail :size="24" />
        <p>暂无符合条件的邮件记录</p>
      </div>
      <div v-else class="table-scroll">
        <table aria-label="邮件任务">
          <thead>
            <tr>
              <th>通知类型 / 收件人</th>
              <th>客户 / 关联记录</th>
              <th>发送状态 / 尝试次数</th>
              <th>时间 · {{ timezone }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in data.items" :key="row.id">
              <td>
                <strong
                  :class="{
                    urgent: row.kind === 'ADMIN_SUBSCRIPTION_EXPIRY_URGENT',
                  }"
                  >{{ kinds[row.kind] }}</strong
                >
                <small
                  >{{
                    row.kind === 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER'
                      ? '客户'
                      : '管理员'
                  }}
                  · {{ row.recipient ?? '未知收件人' }}</small
                >
              </td>
              <td>
                <strong>{{ row.customerName ?? '未找到客户' }}</strong>
                <RouterLink
                  v-if="row.subscription"
                  :to="{
                    path: '/admin/subscriptions',
                    query: { subscriptionId: row.subscription.id },
                  }"
                >
                  订阅 · {{ row.subscription.name }}
                </RouterLink>
                <RouterLink
                  v-if="row.order"
                  :to="{
                    path: '/admin/orders',
                    query: { orderId: row.order.id },
                  }"
                >
                  {{ row.subscription ? '原始订单' : '订单' }} ·
                  {{ row.order.orderNo }}
                </RouterLink>
                <RouterLink
                  v-if="row.renewal"
                  :to="{
                    path: '/admin/orders',
                    query: { orderId: row.renewal.id },
                  }"
                >
                  续费单 · {{ row.renewal.orderNo }}
                </RouterLink>
              </td>
              <td>
                <span :class="['badge', statuses[row.status].color]">{{
                  statuses[row.status].text
                }}</span>
                <span class="attempts">尝试 {{ row.attempts }} 次</span>
                <small v-if="row.reason">{{ row.reason }}</small>
              </td>
              <td>
                <span>创建 {{ stamp(row.createdAt) }}</span>
                <small v-if="row.startedAt"
                  >最近尝试 {{ stamp(row.startedAt) }}</small
                >
                <small v-if="row.acceptedAt"
                  >受理 {{ stamp(row.acceptedAt) }}</small
                >
                <small v-if="row.nextAttemptAt"
                  >下次检查 {{ stamp(row.nextAttemptAt) }}</small
                >
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="data" class="table-footer pagination">
        <span>共 {{ data.total }} 封 · 第 {{ data.page }} 页</span>
        <div>
          <ElButton
            :disabled="data.page <= 1 || loading"
            @click="load(data.page - 1)"
            >上一页</ElButton
          >
          <ElButton
            :disabled="data.page * data.pageSize >= data.total || loading"
            @click="load(data.page + 1)"
            >下一页</ElButton
          >
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hint {
  margin: 0 0 12px;
  line-height: 1.6;
}
.text-link,
td a {
  color: #345ec1;
}
.text-link:hover,
td a:hover {
  text-decoration: underline;
}
.toolbar {
  display: grid;
  grid-template-columns: 1.2fr 1fr 1.4fr auto;
  gap: 10px;
}
table {
  table-layout: fixed;
  white-space: normal;
}
th,
td {
  padding: 15px 18px;
  overflow-wrap: anywhere;
  line-height: 1.5;
}
td {
  vertical-align: top;
}
td a,
td small {
  display: block;
  margin-top: 4px;
  font-size: 12px;
}
td small,
.attempts {
  color: #65758d;
}
.attempts {
  font-size: 12px;
  margin-left: 8px;
}
.urgent,
.red {
  color: #b12d39;
}
.red {
  background: #fff0f1;
}
.form-error {
  padding: 16px;
}
@media (max-width: 840px) {
  .toolbar {
    grid-template-columns: 1fr 1fr;
  }
  table,
  tbody,
  td {
    display: block;
  }
  thead {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  tr {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px;
    border-top: 1px solid #e5e9f1;
    padding: 16px;
  }
  td {
    padding: 0;
    border: none;
    min-width: 0;
  }
  td:last-child {
    grid-column: span 2;
  }
  td:last-child span {
    font-size: 12px;
  }
}
</style>
