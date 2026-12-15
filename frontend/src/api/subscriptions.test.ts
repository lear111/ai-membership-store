import { expect, test } from 'vitest'
import { remainingTime, reminderLabel } from './subscriptions'

test('remaining time uses the database result and marks a sub-minute expiry precisely', () => {
  expect(remainingTime(0)).toBe('已过期')
  expect(remainingTime(1)).toBe('剩余不足 1 分钟')
  expect(remainingTime(60)).toBe('剩余 1 分钟')
  expect(remainingTime(3600)).toBe('剩余 1 小时')
  expect(remainingTime(86400)).toBe('剩余 1 天')
  expect(remainingTime(90000)).toBe('剩余 1 天 1 小时')
})

test('reminder labels distinguish unsendable, unqueued, queued, provider acceptance and uncertainty', () => {
  const job = { status: null, blockedBy: null, acceptedAt: null }
  expect(reminderLabel(job)).toBe('待扫描')
  expect(reminderLabel({ ...job, blockedBy: 'NOT_ACTIVATED' })).toBe(
    '客户未激活',
  )
  expect(reminderLabel({ ...job, blockedBy: 'NO_EMAIL' })).toBe('无有效邮箱')
  expect(reminderLabel({ ...job, status: 'PENDING' })).toBe('待处理')
  expect(
    reminderLabel({ ...job, status: 'PENDING', blockedBy: 'VERIFYING' }),
  ).toContain('暂缓')
  expect(reminderLabel({ ...job, status: 'ACCEPTED' })).toBe(
    '已提交发送（非送达）',
  )
  expect(reminderLabel({ ...job, status: 'UNKNOWN' })).toBe('提交结果未知')
})
