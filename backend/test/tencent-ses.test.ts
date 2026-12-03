import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  tencentSesSender,
  type NotificationMessage,
} from '../src/modules/notifications/tencent-ses.ts'

const message: NotificationMessage = {
  kind: 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER',
  address: 'fixture@example.test',
  subject: '【验收店】订阅续费提醒',
  fields: {
    subscription_id: 'fixture-id',
    product_name: '订阅',
    renewal_period: '每月',
    renewal_amount: '15.00',
  },
}
test('SES sends only the approved template variables and distinguishes acceptance from delivery', async () => {
  const mock: typeof fetch = async (target, init) => {
    assert.equal(target, 'https://ses.tencentcloudapi.com/')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('X-TC-Region'), 'ap-hongkong')
    assert.equal(headers.get('X-TC-Action'), 'SendEmail')
    assert.equal(headers.get('X-TC-Version'), '2020-10-02')
    assert.match(
      headers.get('authorization') ?? '',
      /^TC3-HMAC-SHA256 Credential=fixture-id\/2026-12-02\/ses\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/,
    )
    assert.deepEqual(JSON.parse(String(init?.body)), {
      FromEmailAddress: '大肥鱼的小店 <notify@notice.treenewbee.cloud>',
      Destination: [message.address],
      Subject: message.subject,
      Template: {
        TemplateID: 239375,
        TemplateData: JSON.stringify(message.fields),
      },
      TriggerType: 1,
    })
    return Response.json({
      Response: { RequestId: 'request', MessageId: 'accepted' },
    })
  }
  const send = tencentSesSender('fixture-id', 'fixture-key', mock, () =>
    Date.parse('2026-12-02T01:00:00Z'),
  )
  assert.deepEqual(await send(message), {
    status: 'ACCEPTED',
    providerMessageId: 'accepted',
  })
})

test('only a definite provider rejection qualifies for an automatic retry', async () => {
  const rejected = tencentSesSender('fixture-id', 'fixture-key', async () =>
    Response.json({
      Response: { RequestId: 'request', Error: { Code: 'LimitExceeded' } },
    }),
  )
  const timeout = tencentSesSender('fixture-id', 'fixture-key', async () => {
    throw new Error('simulated network failure')
  })
  const optimistic = tencentSesSender('fixture-id', 'fixture-key', async () =>
    Response.json({}),
  )
  assert.deepEqual(await rejected(message), { status: 'REJECTED' })
  assert.deepEqual(await timeout(message), { status: 'UNKNOWN' })
  assert.deepEqual(await optimistic(message), { status: 'UNKNOWN' })
})
