<script setup lang="ts">
import { renewalLabels, type Subscription } from '../api/subscriptions'

defineProps<{ subscription: Subscription }>()
const orderLink = (orderId: string) => ({
  path: '/admin/orders',
  query: { orderId },
})
</script>

<template>
  <div class="order-links">
    <div>
      原单
      <RouterLink
        v-if="subscription.sourceOrder"
        :to="orderLink(subscription.sourceOrder.id)"
        >{{ subscription.sourceOrder.orderNo }}</RouterLink
      >
      <span v-else>{{
        subscription.sourceType === 'ADMIN' ? '手动创建' : '无来源单'
      }}</span>
    </div>
    <div v-if="subscription.renewalOrder">
      续费 · {{ renewalLabels[subscription.renewalOrder.paymentStatus] }}
      <RouterLink :to="orderLink(subscription.renewalOrder.id)">{{
        subscription.renewalOrder.orderNo
      }}</RouterLink>
    </div>
    <div v-else>暂无有效续费单</div>
  </div>
</template>

<style scoped>
.order-links {
  display: grid;
  gap: 6px;
  overflow-wrap: anywhere;
}
.order-links a {
  color: var(--el-color-primary);
  text-decoration: underline;
  text-underline-offset: 3px;
}
</style>
