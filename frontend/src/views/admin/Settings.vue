<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { settings } from '../../stores/settings'
import WechatPaymentSettings from './WechatPaymentSettings.vue'
const form = reactive({
  storeName: '',
  ownerEmail: '',
  timezone: 'Asia/Shanghai',
  paymentInstructions: '',
})
const loading = ref(true),
  busy = ref(false),
  error = ref('')
async function load() {
  loading.value = true
  error.value = ''
  try {
    const value = await settings.load(true)
    Object.assign(form, {
      storeName: value.storeName,
      ownerEmail: value.ownerEmail,
      timezone: value.timezone,
      paymentInstructions: value.paymentInstructions ?? '',
    })
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    loading.value = false
  }
}
async function save() {
  busy.value = true
  error.value = ''
  try {
    const saved = await settings.save({ ...form })
    form.paymentInstructions = saved.paymentInstructions
    ElMessage.success('设置已保存至数据库')
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
onMounted(load)
</script>
<template>
  <section>
    <div class="page-heading">
      <div>
        <span class="eyebrow">SETTINGS</span>
        <h1>系统设置</h1>
      </div>
    </div>
    <p v-if="error" class="form-error" role="alert">
      {{ error }} <ElButton link @click="load">重新加载</ElButton>
    </p>
    <ElForm
      class="settings-form"
      label-position="top"
      :disabled="loading || busy"
      @submit.prevent="save"
      ><div class="panel settings-panel">
        <h2>基本设置</h2>
        <div class="form-grid">
          <ElFormItem label="店铺名称"
            ><ElInput
              v-model="form.storeName"
              maxlength="80"
              aria-label="店铺名称" /></ElFormItem
          ><ElFormItem label="店铺联系邮箱"
            ><ElInput
              v-model="form.ownerEmail"
              type="email"
              maxlength="254"
              aria-label="店铺联系邮箱"
          /></ElFormItem>
        </div>
        <ElFormItem label="业务时区"
          ><ElInput
            v-model="form.timezone"
            maxlength="64"
            aria-label="业务时区"
            placeholder="Asia/Shanghai"
        /></ElFormItem>
        <p class="muted">
          使用 IANA 时区名称，例如
          Asia/Shanghai、UTC、America/Los_Angeles。时间戳以 UTC
          保存，页面日期按此设置展示。
        </p>
        <p class="inline-note">
          邮件启用后，待核款和到期提醒发送到各管理员账号的通知邮箱，留空时使用该账号的注册邮箱。
        </p>
        <ElFormItem label="商家备注">
          <ElInput
            v-model="form.paymentInstructions"
            type="textarea"
            :rows="5"
            maxlength="4000"
            show-word-limit
            aria-label="商家备注"
          />
          <small class="muted"
            >全店统一纯文本，可填写客服联系方式、付款注意事项或售后说明。留空表示无备注。</small
          >
        </ElFormItem>
      </div>
      <ElButton type="primary" native-type="submit" :loading="busy"
        >保存设置</ElButton
      >
    </ElForm>
    <WechatPaymentSettings />
  </section>
</template>
