import { Router } from 'express'
import { z } from 'zod'
import type { PrismaClient } from '../../generated/prisma/client.ts'
import { id } from '../users/schemas.ts'
import { nextRenewalEnd } from '../orders/service-period.ts'
import { creationKey } from '../orders/create-schemas.ts'
import {
  renewalQuoteService,
  renewalOrderCreationService,
} from '../orders/create-renewal.ts'
import * as schemas from './schemas.ts'
import { subscriptionService } from './service.ts'
import {
  customerSubscriptionReadService,
  listCustomerSubscriptions,
} from './customer-read.ts'

const emptyQuery = z.strictObject({})

export function customerSubscriptionRoutes(database: PrismaClient) {
  const router = Router()
  const service = customerSubscriptionReadService(database)
  const quote = renewalQuoteService(database)
  const confirm = renewalOrderCreationService(database)
  const confirmation = z.strictObject({
    displayedAmountFen: z.number().int().min(0).max(2147483647),
  })
  router.get('/subscriptions/:id/renewal-quote', async (request, response) => {
    emptyQuery.parse(request.query)
    response
      .set('Cache-Control', 'no-store')
      .json(
        await quote(
          response.locals.principal.user.id,
          id.parse(request.params.id),
        ),
      )
  })
  router.post(
    '/subscriptions/:id/renewal-orders',
    async (request, response) => {
      emptyQuery.parse(request.query)
      const { displayedAmountFen } = confirmation.parse(request.body)
      response
        .set('Cache-Control', 'no-store')
        .json(
          await confirm(
            response.locals.principal.user.id,
            id.parse(request.params.id),
            creationKey(request.get('Idempotency-Key')),
            displayedAmountFen,
          ),
        )
    },
  )
  router.get('/subscriptions', async (request, response) => {
    response.json(
      await service.list(
        response.locals.principal.user.id,
        listCustomerSubscriptions.parse(request.query),
      ),
    )
  })
  router.get('/subscriptions/:id', async (request, response) => {
    emptyQuery.parse(request.query)
    response.json(
      await service.detail(
        response.locals.principal.user.id,
        id.parse(request.params.id),
      ),
    )
  })
  return router
}

export function subscriptionRoutes(
  database: PrismaClient,
  remindersEnabled: boolean,
) {
  const router = Router()
  const service = subscriptionService(database, remindersEnabled)
  router.get(
    '/subscriptions/:id/direct-renewal-preview',
    async (request, response) => {
      emptyQuery.parse(request.query)
      const subscription = await service.detail(id.parse(request.params.id))
      const {
        billingAnchorAt,
        billingTimezone,
        expiresAt,
        servicePeriodUnitSnapshot,
        servicePeriodCountSnapshot,
      } = subscription
      let suggestedExpiresAt: Date | null = null
      if (
        billingAnchorAt &&
        billingTimezone &&
        servicePeriodUnitSnapshot &&
        servicePeriodCountSnapshot
      )
        try {
          suggestedExpiresAt = nextRenewalEnd(
            billingAnchorAt,
            expiresAt,
            billingTimezone,
            servicePeriodUnitSnapshot,
            servicePeriodCountSnapshot,
          )
        } catch {
          // Keep the editable field empty when a stored historical calendar cannot be reproduced.
        }
      response
        .set('Cache-Control', 'no-store')
        .json({ subscription, suggestedExpiresAt })
    },
  )
  router.get('/subscriptions', async (request, response) => {
    response.json(
      await service.list(schemas.listSubscriptions.parse(request.query)),
    )
  })
  router.get('/subscriptions/:id', async (request, response) => {
    response.json({
      subscription: await service.detail(id.parse(request.params.id)),
    })
  })
  router.get('/subscriptions/:id/events', async (request, response) => {
    response.json(
      await service.events(
        id.parse(request.params.id),
        schemas.listEvents.parse(request.query),
      ),
    )
  })
  router.post('/subscriptions', async (request, response) => {
    response
      .status(201)
      .json(
        await service.create(
          schemas.createSubscription.parse(request.body),
          response.locals.principal.user.id,
          response.locals.requestId,
          schemas.idempotencyKey.parse(request.get('Idempotency-Key')),
        ),
      )
  })
  router.patch('/subscriptions/:id', async (request, response) => {
    response.json(
      await service.edit(
        id.parse(request.params.id),
        schemas.editSubscription.parse(request.body),
        response.locals.principal.user.id,
        response.locals.requestId,
        schemas.idempotencyKey.parse(request.get('Idempotency-Key')),
      ),
    )
  })
  router.patch('/subscriptions/:id/follow-up', async (request, response) => {
    emptyQuery.parse(request.query)
    response.json(
      await service.followUp(
        id.parse(request.params.id),
        schemas.followUp.parse(request.body),
        response.locals.principal.user.id,
        response.locals.requestId,
        schemas.idempotencyKey.parse(request.get('Idempotency-Key')),
      ),
    )
  })
  router.post('/subscriptions/:id/renew', async (request, response) => {
    response.json(
      await service.renew(
        id.parse(request.params.id),
        schemas.renewSubscription.parse(request.body),
        response.locals.principal.user.id,
        response.locals.requestId,
        schemas.idempotencyKey.parse(request.get('Idempotency-Key')),
      ),
    )
  })
  router.post('/subscriptions/:id/terminate', async (request, response) => {
    response.json(
      await service.terminate(
        id.parse(request.params.id),
        schemas.terminateSubscription.parse(request.body),
        response.locals.principal.user.id,
        response.locals.requestId,
        schemas.idempotencyKey.parse(request.get('Idempotency-Key')),
      ),
    )
  })
  return router
}
