import { createHash, createHmac } from 'node:crypto'
import type { EmailNotificationKind } from '../../generated/prisma/enums.ts'

import {
  legacyTemplateIds,
  type AdminTemplateKind,
} from '../../config/email-templates.ts'

const host = 'ses.tencentcloudapi.com'
const from = '大肥鱼的小店 <notify@notice.treenewbee.cloud>'
const contentType = 'application/json; charset=utf-8'
type TemplateContent = {
  subject: string
  fields: Record<string, string>
}

export type NotificationMessage = TemplateContent & {
  kind: EmailNotificationKind
  address: string
  adminV13?: TemplateContent
}

export type SendResult =
  | { status: 'ACCEPTED'; providerMessageId: string }
  | { status: 'REJECTED' | 'UNKNOWN' }
export type SendNotification = (
  message: NotificationMessage,
) => Promise<SendResult>

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const hmac = (key: string | Buffer, text: string) =>
  createHmac('sha256', key).update(text).digest()

export function tencentSesSender(
  secretId: string,
  secretKey: string,
  {
    request = fetch,
    clock = Date.now,
    adminTemplates = {},
  }: {
    request?: typeof fetch
    clock?: () => number
    adminTemplates?: Partial<Record<AdminTemplateKind, number>>
  } = {},
): SendNotification {
  return async (message) => {
    // 紧急提醒有独立的去重类型，正文沿用同一版本的管理员到期模板。
    const templateKind =
      message.kind === 'ADMIN_SUBSCRIPTION_EXPIRY_URGENT'
        ? 'ADMIN_SUBSCRIPTION_EXPIRY_REMINDER'
        : message.kind
    const adminId =
      templateKind === 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER'
        ? undefined
        : adminTemplates[templateKind]
    const content = adminId === undefined ? message : message.adminV13
    if (!content) return { status: 'REJECTED' }
    const body = JSON.stringify({
      FromEmailAddress: from,
      Destination: [message.address],
      Subject: content.subject,
      Template: {
        TemplateID: adminId ?? legacyTemplateIds[message.kind],
        TemplateData: JSON.stringify(content.fields),
      },
      TriggerType: 1,
    })
    const timestamp = Math.floor(clock() / 1000)
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
    const scope = date + '/ses/tc3_request'
    const headers = 'content-type;host;x-tc-action'
    const canonical = [
      'POST',
      '/',
      '',
      `content-type:${contentType}\nhost:${host}\nx-tc-action:sendemail\n`,
      headers,
      sha256(body),
    ].join('\n')
    const signingKey = hmac(
      hmac(hmac('TC3' + secretKey, date), 'ses'),
      'tc3_request',
    )
    const signature = hmac(
      signingKey,
      ['TC3-HMAC-SHA256', timestamp, scope, sha256(canonical)].join('\n'),
    ).toString('hex')
    try {
      const response = await request('https://' + host + '/', {
        method: 'POST',
        body,
        headers: {
          'Content-Type': contentType,
          'X-TC-Action': 'SendEmail',
          'X-TC-Timestamp': String(timestamp),
          'X-TC-Version': '2020-10-02',
          'X-TC-Region': 'ap-hongkong',
          Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=${headers}, Signature=${signature}`,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      const payload = (await response.json())?.Response
      if (
        response.ok &&
        typeof payload?.MessageId === 'string' &&
        /^[\x21-\x7e]{1,128}$/.test(payload.MessageId)
      )
        return { status: 'ACCEPTED', providerMessageId: payload.MessageId }
      if (
        typeof payload?.RequestId === 'string' &&
        typeof payload?.Error?.Code === 'string'
      )
        return { status: 'REJECTED' }
    } catch {
      // An interrupted response can mean SES already accepted the message.
    }
    return { status: 'UNKNOWN' }
  }
}
