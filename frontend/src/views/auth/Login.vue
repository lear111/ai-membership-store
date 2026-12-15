<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Brand from '../../components/Brand.vue'
import { auth } from '../../stores/auth'
import { customerRedirect } from '../../router/customer-redirect'
const props = defineProps<{ admin?: boolean }>()
const route = useRoute()
const router = useRouter()
const registerRoute = computed(() => {
  const redirect = customerRedirect(route.query.redirect)
  return {
    path: '/register',
    query: redirect ? { redirect } : {},
  }
})
const email = ref('')
const password = ref('')
const busy = ref(false)
const error = ref('')
async function submit() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const user = await auth.login(email.value, password.value)
    if (props.admin && user.role !== 'ADMIN') {
      await auth.logout()
      error.value = '该账户不是管理员，请使用客户登录入口'
      return
    }
    const target =
      typeof route.query.redirect === 'string' ? route.query.redirect : ''
    const allowed =
      customerRedirect(target) !== undefined ||
      (user.role === 'ADMIN' &&
        target.startsWith('/admin') &&
        !target.startsWith('/admin/login'))
    const fallback = props.admin
      ? '/admin'
      : user.role === 'ADMIN'
        ? '/admin/users'
        : '/profile'
    await router.replace(allowed ? target : fallback)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '登录失败'
  } finally {
    password.value = ''
    busy.value = false
  }
}
</script>
<template>
  <main class="auth-shell">
    <div class="panel auth-panel">
      <Brand />
      <h1>{{ admin ? '管理员登录' : '客户登录' }}</h1>
      <p v-if="!admin" class="muted">
        登录后可继续购买商品、查看自己的订单和订阅。
      </p>
      <p v-if="error || auth.state.error" class="form-error" role="alert">
        {{ error || auth.state.error }}
      </p>
      <ElForm label-position="top" @submit.prevent="submit">
        <ElFormItem label="登录邮箱"
          ><ElInput
            v-model="email"
            type="email"
            autocomplete="username"
            maxlength="254"
            aria-label="登录邮箱"
            required
        /></ElFormItem>
        <ElFormItem label="密码"
          ><ElInput
            v-model="password"
            type="password"
            autocomplete="current-password"
            maxlength="128"
            aria-label="密码"
            show-password
            required
        /></ElFormItem>
        <ElButton type="primary" native-type="submit" :loading="busy"
          >登录</ElButton
        >
      </ElForm>
      <div class="auth-links">
        <RouterLink v-if="admin" to="/login">客户登录</RouterLink>
        <RouterLink to="/">返回商店</RouterLink>
      </div>
      <p v-if="!admin" class="muted">
        还没有账号？<RouterLink :to="registerRoute">立即注册</RouterLink>
      </p>
    </div>
  </main>
</template>
