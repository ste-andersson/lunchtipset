import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { type AuthVars, requireUser, userIdOf } from '../auth.ts'
import { db } from '../db/index.ts'
import { pushSubscriptions } from '../db/schema.ts'
import {
  answerCall,
  declineCall,
  finishCall,
  listInbox,
  reach,
  sweepMissedCalls,
} from '../inbox.ts'
import { triggerAssistants } from '../initiatives/assistants.ts'
import { parseJson } from './parse.ts'

/** What assistants have sent you (messages, ringing calls), and your notification settings. */
export const inboxRoutes = new Hono<{ Variables: AuthVars }>()
inboxRoutes.use(requireUser)

/** Lets the assistants of each touched initiative react to what just happened in their chat. */
const react = (initiativeIds: (number | null)[]) => {
  for (const id of new Set(initiativeIds)) if (id != null) triggerAssistants(id)
}

inboxRoutes.get('/inbox', async (c) => {
  // Anything that rang out is settled before we answer.
  react(await sweepMissedCalls())
  return c.json(await listInbox(userIdOf(c)))
})

/** Someone asks an assistant, in a private chat or call, to text or phone a colleague. */
inboxRoutes.post('/reach', async (c) => {
  const body = await parseJson(
    c,
    z.object({
      assistantId: z.string().max(64),
      kind: z.enum(['message', 'call']),
      personName: z.string().trim().min(1).max(100),
      text: z.string().max(1000).optional(),
      reason: z.string().max(500).optional(),
      mission: z.string().max(1000).optional(),
      opening: z.string().max(500).optional(),
    }),
  )
  return c.json(await reach({ ...body, requesterId: userIdOf(c) }))
})

inboxRoutes.post('/incoming/:id/answer', async (c) => {
  const brief = await answerCall(userIdOf(c), c.req.param('id'))
  if (!brief) throw new HTTPException(410, { message: 'Samtalet är redan över' })
  return c.json(brief)
})

inboxRoutes.post('/incoming/:id/decline', async (c) => {
  react([await declineCall(userIdOf(c), c.req.param('id'))])
  return c.json({ ok: true })
})

inboxRoutes.post('/incoming/:id/finish', async (c) => {
  const { transcript } = await parseJson(
    c,
    z.object({
      transcript: z
        .array(
          z.object({
            role: z.enum(['user', 'agent']),
            text: z.string().max(4000),
            t: z.number(),
          }),
        )
        .max(400),
    }),
  )
  await finishCall(userIdOf(c), c.req.param('id'), transcript)
  return c.json({ ok: true })
})

const subscriptionSchema = z.object({
  endpoint: z.url().max(2000),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
})

inboxRoutes.post('/push', async (c) => {
  const sub = await parseJson(c, subscriptionSchema)
  const values = {
    endpoint: sub.endpoint,
    userId: userIdOf(c),
    p256dh: sub.keys.p256dh,
    auth: sub.keys.auth,
  }
  // The same browser may have belonged to someone else before: it is theirs now.
  await db
    .insert(pushSubscriptions)
    .values(values)
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: values })
  return c.json({ ok: true })
})

inboxRoutes.delete('/push', async (c) => {
  const { endpoint } = await parseJson(c, z.object({ endpoint: z.string().max(2000) }))
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint))
  return c.json({ ok: true })
})
