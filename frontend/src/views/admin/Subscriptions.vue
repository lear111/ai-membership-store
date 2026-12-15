<script setup lang="ts">
import { computed, onMounted, reactive, ref, toRaw, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api, type Customer, type CustomerList } from '../../api/client'
import { readProducts, type Product } from '../../api/products'
import {
  loadSubscription,
  previewDirectRenewal,
  eventLabels,
  followUpLabels,
  reminderLabel,
  remainingTime,
  type Subscription,
  type SubscriptionEvent,
  type PageResult,
  type FormData,
} from '../../api/subscriptions'
import ProductFormInputs from '../../components/ProductFormInputs.vue'
import SubscriptionOrderLinks from '../../components/SubscriptionOrderLinks.vue'
import { adminName } from '../../stores/user-name'
import { money, parsePrice, mask } from '../../stores/format'
import { businessInput, businessUtc } from '../../stores/business-time'
import { settings } from '../../stores/settings'
import { parseSubscriptionId } from '../../router/customer-redirect'

const route = useRoute()
const router = useRouter()
const linkError = ref('')
let openSequence = 0
let listSequence = 0
const sourceLabels = { ADMIN: '管理员', SYSTEM: '系统', ORDER: '订单' }
const expiryLabels = {
  ALL: '全部到期时间',
  NEXT_24H: '24 小时内到期',
  NEXT_48H: '48 小时内到期',
  UPCOMING: '7 天内到期',
  EXPIRED: '已过期',
}

const result = ref<PageResult<Subscription> & { serverNow?: string }>({
  items: [],
  total: 0,
  page: 1,
  pageSize: 20,
})
const filters = reactive({
  search: '',
  userId: '',
  productId: '',
  status: '',
  sourceType: '',
  expiry: 'ALL',
  from: '',
  to: '',
})
const page = ref(1),
  loading = ref(false),
  busy = ref(false),
  error = ref(''),
  formError = ref('')
const users = ref<Customer[]>([]),
  products = ref<Product[]>([]),
  filterUsers = ref<Customer[]>([]),
  filterProducts = ref<Product[]>([]),
  chosenProduct = ref<Product>()
type Action = 'detail' | 'edit' | 'renew' | 'terminate' | 'followUp'
const mode = ref<'' | 'create' | Action>('')
const selected = ref<Subscription>(),
  events = ref<PageResult<SubscriptionEvent>>({
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
  })
const form = reactive({
  userId: '',
  productId: '',
  startedAt: '',
  expiresAt: '',
  price: '',
  note: '',
  adminAlias: '',
  followUpStatus: 'PENDING' as Subscription['followUpStatus'],
  reason: '',
  formData: {} as FormData,
})
const timezone = computed(() => settings.state.value.timezone)
const suggestedExpiry = ref<string | null>(null)
const title = computed(
  () =>
    ({
      create: '新增订阅',
      detail: '订阅详情',
      edit: '编辑订阅',
      renew: '直接续订',
      followUp: '订阅跟进',
      terminate: '立即取消',
      '': '',
    })[mode.value],
)
const schema = computed(() =>
  mode.value === 'create'
    ? chosenProduct.value?.formSchema
    : selected.value?.formSchemaSnapshot,
)
const eligible = (s: Subscription) =>
  s.status === 'ACTIVE' && s.remainingSeconds > 0
const stamp = (iso: string) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone.value,
    dateStyle: 'short',
    timeStyle: 'short',
    hourCycle: 'h23',
  }).format(new Date(iso))
let lastRequest = '',
  lastKey = ''
function changePage(delta: number) {
  page.value += delta
  void load()
}
async function load(reset = false) {
  const sequence = ++listSequence
  if (reset) page.value = 1
  loading.value = true
  error.value = ''
  try {
    const query = new URLSearchParams({
      page: String(page.value),
      pageSize: '20',
      expiry: filters.expiry,
    })
    for (const key of [
      'search',
      'userId',
      'productId',
      'status',
      'sourceType',
    ] as const)
      if (filters[key]) query.set(key, filters[key])
    if (filters.from)
      query.set('from', businessUtc(filters.from, timezone.value))
    if (filters.to) query.set('to', businessUtc(filters.to, timezone.value))
    const data = await api<PageResult<Subscription> & { serverNow: string }>(
      '/admin/subscriptions?' + query,
    )
    if (sequence === listSequence) result.value = data
  } catch (e) {
    if (sequence === listSequence) error.value = (e as Error).message
  } finally {
    if (sequence === listSequence) loading.value = false
  }
}

// 链接只保留公开筛选枚举，客户搜索词和订阅别名不写入浏览器地址。
function applyFilters() {
  const expiry = filters.expiry === 'ALL' ? undefined : filters.expiry
  const status = filters.status || undefined
  if (route.query.expiry === expiry && route.query.status === status)
    return load(true)
  return router.replace({
    path: route.path,
    query: { ...route.query, expiry, status },
  })
}

watch(
  [() => route.query.expiry, () => route.query.status],
  ([expiry, status]) => {
    filters.expiry =
      typeof expiry === 'string' && Object.hasOwn(expiryLabels, expiry)
        ? expiry
        : 'ALL'
    filters.status =
      status === 'ACTIVE' || status === 'TERMINATED' ? status : ''
    void load(true)
  },
  { immediate: true },
)
async function searchUsers(search = '', forCreation = true) {
  try {
    const items = (
      await api<CustomerList>(
        '/admin/users?' + new URLSearchParams({ search, pageSize: '100' }),
      )
    ).items
    if (forCreation) users.value = items.filter((u) => u.status !== 'DISABLED')
    else filterUsers.value = items
  } catch (e) {
    error.value = (e as Error).message
  }
}
async function searchProducts(search = '', forCreation = true) {
  try {
    const items = (
      await readProducts(
        new URLSearchParams({
          search,
          ...(forCreation ? { type: 'SUBSCRIPTION' } : {}),
          archived: forCreation ? 'ACTIVE' : 'ALL',
          pageSize: '100',
        }),
      )
    ).items
    if (forCreation) products.value = items
    else filterProducts.value = items
  } catch (e) {
    error.value = (e as Error).message
  }
}
async function choices() {
  try {
    await Promise.all([searchUsers(), searchProducts()])
  } catch (e) {
    error.value = (e as Error).message
  }
}
async function chooseProduct(id: string) {
  try {
    chosenProduct.value = (
      await api<{ product: Product }>('/admin/products/' + id)
    ).product
    form.price = String(chosenProduct.value.renewalPriceFen! / 100)
    form.formData = Object.fromEntries(
      chosenProduct.value.formSchema.fields
        .filter(
          (f) =>
            f.defaultValue !== undefined &&
            f.defaultValue !== '' &&
            (!Array.isArray(f.defaultValue) || f.defaultValue.length > 0),
        )
        .map((f) => [f.id, structuredClone(toRaw(f.defaultValue!))]),
    )
  } catch (e) {
    formError.value = (e as Error).message
  }
}
async function openCreate() {
  chosenProduct.value = undefined
  selected.value = undefined
  Object.assign(form, {
    userId: '',
    productId: '',
    startedAt: businessInput(new Date().toISOString(), timezone.value),
    expiresAt: '',
    price: '',
    note: '',
    reason: '',
    formData: {},
  })
  formError.value = ''
  lastRequest = ''
  mode.value = 'create'
  await choices()
}
async function history(eventPage = 1) {
  const id = selected.value?.id
  if (!id) return
  const sequence = openSequence
  try {
    const result = await api<PageResult<SubscriptionEvent>>(
      '/admin/subscriptions/' + id + '/events?page=' + eventPage,
    )
    if (sequence === openSequence) events.value = result
  } catch (e) {
    if (sequence === openSequence) formError.value = (e as Error).message
  }
}
async function open(id: string, action: Action, fromLink = false) {
  const sequence = ++openSequence
  formError.value = ''
  busy.value = true
  try {
    const preview = action === 'renew' ? await previewDirectRenewal(id) : null
    const subscription = preview?.subscription ?? (await loadSubscription(id))
    if (sequence !== openSequence) return
    selected.value = subscription
    suggestedExpiry.value = preview?.suggestedExpiresAt ?? null
    const current = selected.value
    Object.assign(form, {
      userId: current.userId,
      productId: current.productId,
      startedAt: businessInput(current.startedAt, timezone.value),
      expiresAt: preview
        ? preview.suggestedExpiresAt
          ? businessInput(preview.suggestedExpiresAt, timezone.value)
          : ''
        : businessInput(current.expiresAt, timezone.value),
      price: String(current.renewalPriceFen / 100),
      note: current.note ?? '',
      adminAlias: current.adminAlias ?? '',
      followUpStatus: current.followUpStatus,
      reason: '',
      formData: structuredClone(toRaw(current.formData)),
    })
    lastRequest = ''
    mode.value = action
    if (action === 'detail') {
      events.value = { items: [], total: 0, page: 1, pageSize: 20 }
      await history()
    }
  } catch (e) {
    if (sequence === openSequence) {
      const targetError = fromLink ? linkError : error
      targetError.value = (e as Error).message
    }
  } finally {
    if (sequence === openSequence) busy.value = false
  }
}

function closeDialog(visible: boolean) {
  if (visible) return
  mode.value = ''
  if ('subscriptionId' in route.query) {
    const query = { ...route.query }
    delete query.subscriptionId
    void router.replace({ path: route.path, query })
  }
}

watch(
  () => route.query.subscriptionId,
  (value, previous) => {
    linkError.value = ''
    if (previous !== undefined) {
      openSequence++
      mode.value = ''
      busy.value = false
    }
    if (value === undefined) return
    const id = parseSubscriptionId(value)
    if (id) void open(id, 'detail', true)
    else linkError.value = '订阅链接无效'
  },
  { immediate: true },
)

async function submit() {
  if (busy.value) return
  busy.value = true
  formError.value = ''
  try {
    let path = '/admin/subscriptions',
      method = 'POST',
      body: Record<string, unknown>
    if (mode.value === 'create')
      body = {
        userId: form.userId,
        productId: form.productId,
        startedAt: businessUtc(form.startedAt, timezone.value),
        expiresAt: businessUtc(form.expiresAt, timezone.value),
        renewalPriceFen: parsePrice(form.price),
        formData: form.formData,
        note: form.note || null,
      }
    else {
      if (!selected.value) throw new Error('请重新加载订阅')
      path += '/' + selected.value.id
      const common = { version: selected.value.version, reason: form.reason }
      if (mode.value === 'followUp') {
        method = 'PATCH'
        path += '/follow-up'
        if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(form.adminAlias))
          throw new Error('订阅别名不能包含控制字符或换行')
        const alias = form.adminAlias.trim() || null
        const current = selected.value
        body = {
          version: current.version,
          ...(alias !== current.adminAlias ? { adminAlias: alias } : {}),
          ...(form.followUpStatus !== current.followUpStatus
            ? { followUpStatus: form.followUpStatus }
            : {}),
        }
        if (Object.keys(body).length === 1)
          throw new Error('请修改订阅别名或跟进状态')
      } else if (mode.value === 'terminate') {
        path += '/terminate'
        body = common
      } else if (mode.value === 'renew') {
        path += '/renew'
        body = {
          ...common,
          newExpiresAt:
            suggestedExpiry.value &&
            form.expiresAt ===
              businessInput(suggestedExpiry.value, timezone.value)
              ? suggestedExpiry.value
              : businessUtc(form.expiresAt, timezone.value),
          renewalPriceFen: parsePrice(form.price),
        }
      } else {
        method = 'PATCH'
        const current = selected.value
        body = {
          ...common,
          ...(form.startedAt !==
          businessInput(current.startedAt, timezone.value)
            ? { startedAt: businessUtc(form.startedAt, timezone.value) }
            : {}),
          ...(form.expiresAt !==
          businessInput(current.expiresAt, timezone.value)
            ? { expiresAt: businessUtc(form.expiresAt, timezone.value) }
            : {}),
          ...(parsePrice(form.price) !== current.renewalPriceFen
            ? { renewalPriceFen: parsePrice(form.price) }
            : {}),
          ...(JSON.stringify(form.formData) !== JSON.stringify(current.formData)
            ? { formData: form.formData }
            : {}),
          ...((form.note || null) !== current.note
            ? { note: form.note || null }
            : {}),
        }
        if (Object.keys(body).length === 2)
          throw new Error('请至少修改一项订阅信息')
      }
    }
    const fingerprint = JSON.stringify({ path, method, body })
    if (lastRequest !== fingerprint) {
      lastRequest = fingerprint
      lastKey = crypto.randomUUID()
    }
    await api(path, method, body, lastKey)
    closeDialog(false)
    await load()
  } catch (e) {
    formError.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
onMounted(async () => {
  await settings.load().catch(() => {})
  await Promise.all([searchUsers('', false), searchProducts('', false)])
})
</script>
<template>
  <section>
    <div class="page-heading">
      <div>
        <span class="eyebrow">SUBSCRIPTIONS</span>
        <h1>订阅管理</h1>
      </div>
      <ElButton type="primary" :disabled="busy" @click="openCreate"
        >新增订阅</ElButton
      >
    </div>
    <p class="inline-note">
      24 小时、48 小时和 7 天内到期仅列有效订阅，最近到期的排在前面。时间按
      {{ timezone }} 显示。
      <span v-if="result.serverNow"
        >查询于 {{ stamp(result.serverNow) }}。</span
      >
    </p>
    <p v-if="linkError" class="form-error" role="alert">{{ linkError }}</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <div class="panel">
      <form class="toolbar subscription-filters" @submit.prevent="applyFilters">
        <ElInput
          v-model="filters.search"
          aria-label="搜索订阅"
          placeholder="订阅别名、客户备注、用户名、邮箱或商品"
          clearable
        />
        <ElSelect
          v-model="filters.userId"
          aria-label="筛选客户"
          placeholder="全部客户"
          clearable
          filterable
          remote
          :remote-method="(search: string) => searchUsers(search, false)"
          ><ElOption
            v-for="u in filterUsers"
            :key="u.id"
            :value="u.id"
            :label="adminName(u) + ' · ' + mask(u.loginEmail)"
        /></ElSelect>
        <ElSelect
          v-model="filters.productId"
          aria-label="筛选订阅商品"
          placeholder="全部商品"
          clearable
          filterable
          remote
          :remote-method="(search: string) => searchProducts(search, false)"
          ><ElOption
            v-for="p in filterProducts"
            :key="p.id"
            :value="p.id"
            :label="p.name"
        /></ElSelect>
        <ElSelect
          v-model="filters.status"
          aria-label="订阅状态"
          clearable
          placeholder="全部状态"
          ><ElOption label="有效状态" value="ACTIVE" /><ElOption
            label="已终止"
            value="TERMINATED"
        /></ElSelect>
        <ElSelect
          v-model="filters.sourceType"
          aria-label="订阅来源"
          clearable
          placeholder="全部来源"
        >
          <ElOption
            v-for="(label, key) in sourceLabels"
            :key="key"
            :label="label"
            :value="key"
          />
        </ElSelect>
        <ElSelect v-model="filters.expiry" aria-label="到期筛选">
          <ElOption
            v-for="(label, key) in expiryLabels"
            :key="key"
            :label="label"
            :value="key"
          />
        </ElSelect>
        <ElInput
          v-model="filters.from"
          type="datetime-local"
          aria-label="到期范围开始"
        /><ElInput
          v-model="filters.to"
          type="datetime-local"
          aria-label="到期范围结束"
        />
        <ElButton native-type="submit" :loading="loading">查询</ElButton>
      </form>
      <div class="table-scroll" :aria-busy="loading">
        <table class="operations-table">
          <thead>
            <tr>
              <th>客户 / 订阅别名</th>
              <th>商品 / 续订价</th>
              <th>到期时间 / 状态</th>
              <th>原始订单 / 续费订单</th>
              <th>人工跟进 / 客户提醒</th>
              <th class="align-right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="s in result.items"
              :key="s.id"
              :data-subscription-id="s.id"
            >
              <td class="identity">
                <strong>{{ adminName(s.user) }}</strong>
                <small v-if="s.adminAlias" class="alias"
                  >别名 · {{ s.adminAlias }}</small
                >
                <small>{{ mask(s.user.loginEmail) }}</small>
                <small>{{ s.id }}</small>
              </td>
              <td>
                <strong>{{ s.productNameSnapshot }}</strong><small
                  >{{ s.termSnapshot
                  }}<span v-if="s.product.archivedAt">
                    · 商品已归档</span
                  ></small
                >
                <small
                  >续订 {{ money(s.renewalPriceFen) }} ·
                  {{ sourceLabels[s.sourceType] }}</small
                >
              </td>
              <td>
                {{ stamp(s.expiresAt) }}
                <small
                  :class="{
                    urgent: eligible(s) && s.remainingSeconds <= 86400,
                  }"
                >
                  {{
                    s.status === 'TERMINATED'
                      ? '已终止'
                      : remainingTime(s.remainingSeconds)
                  }}
                </small>
                <span v-if="eligible(s)" class="badge green">有效</span>
              </td>
              <td><SubscriptionOrderLinks :subscription="s" /></td>
              <td>
                <strong>{{ followUpLabels[s.followUpStatus] }}</strong>
                <small
                  >客户提醒 · {{ reminderLabel(s.customerReminder) }}</small
                >
              </td>
              <td class="align-right">
                <div class="row-actions">
                  <ElButton link type="primary" @click="open(s.id, 'detail')"
                    >详情</ElButton
                  ><ElButton
                    v-if="eligible(s)"
                    link
                    type="primary"
                    @click="open(s.id, 'followUp')"
                    >跟进</ElButton
                  ><ElButton
                    v-if="eligible(s)"
                    link
                    type="primary"
                    @click="open(s.id, 'edit')"
                    >编辑</ElButton
                  ><ElButton
                    v-if="eligible(s) && !s.product.archivedAt"
                    link
                    type="primary"
                    @click="open(s.id, 'renew')"
                    >直接续订</ElButton
                  ><ElButton
                    v-if="s.status === 'ACTIVE'"
                    link
                    type="danger"
                    @click="open(s.id, 'terminate')"
                    >立即取消</ElButton
                  >
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="!result.items.length && !loading" class="empty-state">
        未找到订阅
      </div>
      <div class="table-footer pagination">
        <span>共 {{ result.total }} 条</span>
        <div>
          <ElButton :disabled="page <= 1 || loading" @click="changePage(-1)"
            >上一页</ElButton
          ><ElButton
            :disabled="page * 20 >= result.total || loading"
            @click="changePage(1)"
            >下一页</ElButton
          >
        </div>
      </div>
    </div>
    <ElDialog
      :model-value="Boolean(mode)"
      :title="title"
      width="760px"
      class="responsive-dialog"
      :close-on-click-modal="!busy"
      :show-close="!busy"
      @update:model-value="closeDialog"
    >
      <p v-if="formError" role="alert" class="form-error">{{ formError }}</p>
      <template v-if="mode === 'detail' && selected">
        <h3>{{ selected.productNameSnapshot }}</h3>
        <p class="muted">
          {{ selected.productDescriptionSnapshot || '暂无商品介绍' }}
        </p>
        <dl class="detail-grid">
          <div>
            <dt>客户</dt>
            <dd>{{ adminName(selected.user) }}</dd>
          </div>
          <div>
            <dt>订阅别名</dt>
            <dd>{{ selected.adminAlias || '未设置' }}</dd>
          </div>
          <div>
            <dt>人工跟进</dt>
            <dd>
              {{ followUpLabels[selected.followUpStatus] }}
              <ElButton
                v-if="eligible(selected)"
                :disabled="busy"
                link
                type="primary"
                @click="open(selected.id, 'followUp')"
                >跟进</ElButton
              >
            </dd>
          </div>
          <div>
            <dt>当期客户提醒</dt>
            <dd>
              {{ reminderLabel(selected.customerReminder) }}
              <span v-if="selected.customerReminder.acceptedAt">
                · {{ stamp(selected.customerReminder.acceptedAt) }}</span
              >
            </dd>
          </div>
          <div>
            <dt>关联订单</dt>
            <dd><SubscriptionOrderLinks :subscription="selected" /></dd>
          </div>
          <div>
            <dt>开始时间</dt>
            <dd>{{ stamp(selected.startedAt) }}</dd>
          </div>
          <div>
            <dt>到期时间</dt>
            <dd>
              {{ stamp(selected.expiresAt) }}
              <span v-if="eligible(selected)"
                >· {{ remainingTime(selected.remainingSeconds) }}</span
              >
            </dd>
          </div>
          <div>
            <dt>续订价格</dt>
            <dd>{{ money(selected.renewalPriceFen) }}</dd>
          </div>
          <div>
            <dt>创建时商品标价</dt>
            <dd>{{ money(selected.priceSnapshotFen) }}（非实付金额）</dd>
          </div>
          <div>
            <dt>商品类型 / 周期</dt>
            <dd>
              {{
                selected.productTypeSnapshot === 'SUBSCRIPTION'
                  ? '订阅服务'
                  : '一次性服务'
              }}
              · {{ selected.termSnapshot }}
            </dd>
          </div>
          <div>
            <dt>版本</dt>
            <dd>{{ selected.version }}</dd>
          </div>
          <div>
            <dt>来源</dt>
            <dd>{{ sourceLabels[selected.sourceType] }}</dd>
          </div>
        </dl>
        <p v-if="selected.product.archivedAt" class="inline-note">
          商品已归档，现有有效订阅可维护，但不可续订。
        </p>
        <p v-if="selected.status === 'TERMINATED'" class="inline-note">
          已终止 ·
          {{
            selected.terminatedAt
              ? stamp(selected.terminatedAt)
              : '历史终止记录'
          }}
          · {{ selected.terminationReason || '历史原因未记录' }}。不能恢复。
        </p>
        <ElForm label-position="top"
          ><ProductFormInputs
            :schema="selected.formSchemaSnapshot"
            :model-value="selected.formData"
            disabled
        /></ElForm>
        <p>内部备注：{{ selected.note || '无' }}</p>
        <h3>操作历史</h3>
        <p class="muted">
          历史保留时间、原因、版本和金额；服务信息与备注内容脱敏。
        </p>
        <ol class="subscription-history">
          <li v-for="event in events.items" :key="event.id">
            <strong>{{
              eventLabels[event.eventType] || event.eventType
            }}</strong>
            ·
            {{
              event.actorType === 'SYSTEM'
                ? '系统'
                : event.actorAdmin
                  ? adminName(event.actorAdmin)
                  : '管理员'
            }}<small
              >{{ stamp(event.createdAt) }} ·
              {{ event.reason || '创建订阅' }}</small
            ><small v-if="event.beforeJson"
              >版本 {{ event.beforeJson.version }} →
              {{ event.afterJson?.version }} · 续订价格
              {{ money(Number(event.beforeJson.renewalPriceFen)) }} →
              {{ money(Number(event.afterJson?.renewalPriceFen)) }}<br />到期
              {{
                event.beforeJson.expiresAt
                  ? stamp(String(event.beforeJson.expiresAt))
                  : '—'
              }}
              →
              {{
                event.afterJson?.expiresAt
                  ? stamp(String(event.afterJson.expiresAt))
                  : '—'
              }}</small
            >
          </li>
        </ol>
        <ElButton :disabled="events.page <= 1" @click="history(events.page - 1)"
          >上一页历史</ElButton
        ><ElButton
          :disabled="events.page * 20 >= events.total"
          @click="history(events.page + 1)"
          >下一页历史</ElButton
        >
      </template>
      <ElForm
        v-else
        label-position="top"
        :disabled="busy"
        @submit.prevent="submit"
      >
        <template v-if="mode === 'create'">
          <ElFormItem label="客户"
            ><ElSelect
              v-model="form.userId"
              aria-label="订阅客户"
              filterable
              remote
              :remote-method="searchUsers"
              placeholder="选择客户，支持待激活账户"
              ><ElOption
                v-for="u in users"
                :key="u.id"
                :value="u.id"
                :label="
                  adminName(u) +
                  (u.status === 'PENDING_ACTIVATION' ? ' · 待激活' : '')
                " /></ElSelect
          ></ElFormItem>
          <ElFormItem label="订阅商品"
            ><ElSelect
              v-model="form.productId"
              aria-label="订阅商品"
              filterable
              remote
              :remote-method="searchProducts"
              placeholder="选择未归档订阅商品"
              @change="chooseProduct"
              ><ElOption
                v-for="p in products"
                :key="p.id"
                :value="p.id"
                :label="
                  p.name + (p.listed ? ' · 已上架' : ' · 未上架')
                " /></ElSelect
          ></ElFormItem>
          <p class="muted">
            每次新增独立记录，不自动合并相同客户与商品的订阅。
          </p>
        </template>
        <p v-else-if="selected">
          <strong>{{ selected.productNameSnapshot }}</strong> ·
          {{ adminName(selected.user) }} · 版本 {{ selected.version }}
        </p>
        <p v-if="mode === 'terminate'" class="inline-note">
          立即终止当前订阅，不可恢复，也不会退款或创建付款记录。
        </p>
        <template v-else-if="mode === 'followUp'">
          <p class="muted">仅管理员可见。续订成功后恢复为待联系，保留别名。</p>
          <ElFormItem label="订阅别名">
            <ElInput
              v-model="form.adminAlias"
              aria-label="订阅别名"
              maxlength="80"
              show-word-limit
              clearable
              placeholder="用于区分同一客户的不同订阅"
            />
          </ElFormItem>
          <ElFormItem label="人工跟进">
            <ElRadioGroup v-model="form.followUpStatus" aria-label="人工跟进">
              <ElRadio
                v-for="(label, key) in followUpLabels"
                :key="key"
                :value="key"
                >{{ label }}</ElRadio
              >
            </ElRadioGroup>
          </ElFormItem>
        </template>
        <template v-else>
          <div class="form-grid">
            <ElFormItem
              v-if="mode !== 'renew'"
              :label="'开始时间（' + timezone + '）'"
              ><ElInput
                v-model="form.startedAt"
                type="datetime-local"
                aria-label="订阅开始时间"
                required /></ElFormItem
            ><ElFormItem :label="mode === 'renew' ? '新的到期时间' : '到期时间'"
              ><ElInput
                v-model="form.expiresAt"
                type="datetime-local"
                aria-label="订阅到期时间"
                required /></ElFormItem
            ><ElFormItem label="续订价格（元）"
              ><ElInput
                v-model="form.price"
                aria-label="订阅续订价格"
                inputmode="decimal"
                required
            /></ElFormItem>
          </div>
          <p v-if="mode === 'renew'" class="muted">
            <template v-if="suggestedExpiry">
              系统已按订阅账期预填建议到期时间，可修改，确认后保存。
            </template>
            <template v-else>请手动填写新的到期时间，确认后保存。</template>
          </p>
          <template v-if="mode !== 'renew'"
            ><h3>服务信息</h3>
            <p class="muted">按商品表单填写服务信息。</p>
            <ProductFormInputs
              v-if="schema"
              v-model="form.formData"
              :schema="schema" /><ElFormItem label="内部备注"
              ><ElInput
                v-model="form.note"
                type="textarea"
                maxlength="2000"
                aria-label="订阅备注" /></ElFormItem
          ></template>
        </template>
        <ElFormItem
          v-if="mode !== 'create' && mode !== 'followUp'"
          label="操作原因"
          ><ElInput
            v-model="form.reason"
            aria-label="订阅操作原因"
            maxlength="500"
            placeholder="请勿填写敏感内容"
            required
        /></ElFormItem>
        <ElButton
          native-type="submit"
          :type="mode === 'terminate' ? 'danger' : 'primary'"
          :loading="busy"
          >{{
            mode === 'terminate'
              ? '确认立即取消'
              : mode === 'renew'
                ? '确认直接续订'
                : mode === 'followUp'
                  ? '保存跟进'
                  : '保存订阅'
          }}</ElButton
        >
      </ElForm>
    </ElDialog>
  </section>
</template>

<style scoped>
.operations-table {
  table-layout: fixed;
  white-space: normal;
  line-height: 1.55;
}
.operations-table th,
.operations-table td {
  padding: 14px 12px;
  overflow-wrap: anywhere;
}
.operations-table th:first-child {
  width: 19%;
}
.operations-table th:last-child {
  width: 150px;
}
.operations-table small {
  color: #64748b;
  font-size: 12px;
}
.operations-table .alias {
  color: #40567a;
  font-weight: 600;
}
.operations-table .urgent {
  color: #b54708;
  font-weight: 600;
}
.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 10px;
  justify-content: flex-end;
}
.row-actions .el-button {
  margin: 0;
}
@media (max-width: 1100px) {
  .operations-table,
  .operations-table tbody {
    display: block;
  }
  .operations-table thead {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .operations-table tr {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
    padding: 18px;
    border-top: 1px solid var(--border);
  }
  .operations-table td {
    padding: 0;
    border: none;
  }
  .operations-table .identity,
  .operations-table td:last-child {
    grid-column: 1 / -1;
  }
  .row-actions {
    justify-content: flex-start;
  }
  .row-actions .el-button {
    min-height: 36px;
  }
}
</style>
