import type {
  Author,
  Initiative,
  InitiativeMember,
  InitiativeMessage,
  MemberStatus,
  Person,
} from '@lunch/shared'
import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { type AuthVars, requireUser, userIdOf } from '../auth.ts'
import { assistants } from '../data/assistants.ts'
import { db } from '../db/index.ts'
import {
  initiativeAssistants,
  initiativeMembers,
  initiativeMessages,
  initiatives,
  restaurants,
  userProfiles,
} from '../db/schema.ts'
import { thinkingIn, triggerAssistants } from '../initiatives/assistants.ts'
import { allUsers, authors } from '../users.ts'
import { idParam, parseJson } from './parse.ts'
import { isoDateSchema } from './validation.ts'

const MESSAGE_PAGE = 200
const MAX_INVITES = 30

export const initiativeRoutes = new Hono<{ Variables: AuthVars }>()
initiativeRoutes.use(requireUser)

const WRITER_STATUSES: MemberStatus[] = ['joined', 'maybe', 'invited']

type InitiativeRow = typeof initiatives.$inferSelect

/** Builds the API shape for several initiatives with a handful of queries. */
async function describe(rows: InitiativeRow[], viewer: string): Promise<Initiative[]> {
  if (rows.length === 0) return []
  const ids = rows.map((r) => r.id)
  const [members, assistantRows, places] = await Promise.all([
    db
      .select()
      .from(initiativeMembers)
      .where(inArray(initiativeMembers.initiativeId, ids))
      .orderBy(asc(initiativeMembers.updatedAt)),
    db
      .select()
      .from(initiativeAssistants)
      .where(inArray(initiativeAssistants.initiativeId, ids))
      .orderBy(asc(initiativeAssistants.createdAt)),
    db.select({ id: restaurants.id, name: restaurants.name }).from(restaurants),
  ])
  const people = await authors([...rows.map((r) => r.creatorId), ...members.map((m) => m.userId)])
  const author = (id: string): Author => people.get(id) ?? { name: 'Kollega', imageUrl: null }

  return rows.map((r): Initiative => {
    const own = members.filter((m) => m.initiativeId === r.id)
    const mine = own.find((m) => m.userId === viewer)
    const isCreator = r.creatorId === viewer
    const myStatus = isCreator ? 'joined' : ((mine?.status as MemberStatus | undefined) ?? null)
    const place = places.find((p) => p.id === r.restaurantId)
    return {
      id: r.id,
      date: r.date,
      title: r.title,
      time: r.time,
      restaurant: place ? { id: place.id, name: place.name } : null,
      creator: people.get(r.creatorId) ?? null,
      members: [
        {
          ...author(r.creatorId),
          userId: r.creatorId,
          status: 'joined',
          isCreator: true,
          isMe: isCreator,
        },
        ...own.map(
          (m): InitiativeMember => ({
            ...author(m.userId),
            userId: m.userId,
            status: m.status as MemberStatus,
            isCreator: false,
            isMe: m.userId === viewer,
          }),
        ),
      ],
      assistantIds: assistantRows.filter((a) => a.initiativeId === r.id).map((a) => a.assistantId),
      thinking: thinkingIn(r.id),
      myStatus,
      isCreator,
      canWrite: isCreator || (!!myStatus && WRITER_STATUSES.includes(myStatus)),
    }
  })
}

const described = (row: InitiativeRow, me: string) => describe([row], me)

async function load(id: number): Promise<InitiativeRow> {
  const [row] = await db.select().from(initiatives).where(eq(initiatives.id, id))
  if (!row) throw new HTTPException(404, { message: 'Initiativet finns inte' })
  return row
}

async function notice(initiativeId: number, text: string) {
  await db.insert(initiativeMessages).values({ initiativeId, kind: 'system', text })
}

const firstName = async (userId: string) =>
  (await authors([userId])).get(userId)?.name.split(' ')[0] ?? 'Någon'

/** Everyone you could invite: all accounts, or, without Clerk, people who have saved preferences. */
initiativeRoutes.get('/people', async (c) => {
  const me = userIdOf(c)
  let list: Person[] | null = null
  try {
    list = await allUsers()
  } catch (err) {
    console.warn('Could not list Clerk users', err instanceof Error ? err.message : err)
  }
  if (!list) {
    const rows = await db.select({ userId: userProfiles.userId }).from(userProfiles)
    const found = await authors(rows.map((r) => r.userId))
    list = []
    for (const [userId, a] of found) if (a) list.push({ userId, ...a })
  }
  return c.json(
    list.filter((p) => p.userId !== me).sort((a, b) => a.name.localeCompare(b.name, 'sv')),
  )
})

initiativeRoutes.get('/', async (c) => {
  const date = isoDateSchema.parse(c.req.query('date'))
  const rows = await db
    .select()
    .from(initiatives)
    .where(eq(initiatives.date, date))
    .orderBy(asc(initiatives.createdAt))
  return c.json(await describe(rows, userIdOf(c)))
})

initiativeRoutes.post('/', async (c) => {
  const me = userIdOf(c)
  const body = await parseJson(
    c,
    z.object({
      date: isoDateSchema,
      title: z.string().trim().min(1).max(120),
      time: z.string().trim().max(30).nullish(),
      restaurantId: z.number().int().nullish(),
      invite: z.array(z.string().max(100)).max(MAX_INVITES).default([]),
      assistantIds: z.array(z.string().max(64)).max(assistants.length).default([]),
    }),
  )
  if (body.restaurantId != null) {
    const [r] = await db.select().from(restaurants).where(eq(restaurants.id, body.restaurantId))
    if (!r) throw new HTTPException(404, { message: 'Okänd restaurang' })
  }
  const known = body.assistantIds.filter((id) => assistants.some((a) => a.id === id))
  const invited = [...new Set(body.invite)].filter((id) => id !== me)

  const [row] = await db
    .insert(initiatives)
    .values({
      creatorId: me,
      date: body.date,
      title: body.title,
      time: body.time || null,
      restaurantId: body.restaurantId ?? null,
    })
    .returning()
  if (!row) throw new Error('Insert failed')
  if (invited.length) {
    await db
      .insert(initiativeMembers)
      .values(invited.map((userId) => ({ initiativeId: row.id, userId, status: 'invited' })))
  }
  if (known.length) {
    await db
      .insert(initiativeAssistants)
      .values(known.map((assistantId) => ({ initiativeId: row.id, assistantId, addedBy: me })))
    for (const id of known) {
      await notice(row.id, `${assistants.find((a) => a.id === id)?.name} har lagts till i chatten`)
    }
    // One wake-up for all of them; they decide among themselves who says hello.
    triggerAssistants(row.id)
  }
  const [described] = await describe([row], me)
  return c.json(described, 201)
})

/** The initiative and the chat messages after `after`; the chat polls this. */
initiativeRoutes.get('/:id{[0-9]+}', async (c) => {
  const me = userIdOf(c)
  const row = await load(idParam(c))
  const after = Number(c.req.query('after') ?? 0) || 0
  const msgs = await db
    .select()
    .from(initiativeMessages)
    .where(and(eq(initiativeMessages.initiativeId, row.id), gt(initiativeMessages.id, after)))
    .orderBy(asc(initiativeMessages.id))
    .limit(MESSAGE_PAGE)
  const people = await authors(msgs.flatMap((m) => (m.userId ? [m.userId] : [])))
  const messages = msgs.map(
    (m): InitiativeMessage => ({
      id: m.id,
      kind: m.kind as InitiativeMessage['kind'],
      userId: m.userId,
      assistantId: m.assistantId,
      author: m.userId ? (people.get(m.userId) ?? null) : null,
      isMe: m.userId === me,
      text: m.text,
      createdAt: m.createdAt.toISOString(),
    }),
  )
  const [initiative] = await describe([row], me)
  return c.json({ initiative, messages })
})

/** Sets the current proposal for place and time. Anyone who can write may change it. */
initiativeRoutes.put('/:id{[0-9]+}/plan', async (c) => {
  const me = userIdOf(c)
  const row = await load(idParam(c))
  const body = await parseJson(
    c,
    z.object({
      restaurantId: z.number().int().nullable(),
      time: z.string().trim().max(30).nullable(),
    }),
  )
  const [info] = await described(row, me)
  if (!info?.canWrite)
    throw new HTTPException(403, { message: 'Du är inte med i det här lunchinitiativet' })
  let placeName: string | null = null
  if (body.restaurantId != null) {
    const [r] = await db.select().from(restaurants).where(eq(restaurants.id, body.restaurantId))
    if (!r) throw new HTTPException(404, { message: 'Okänd restaurang' })
    placeName = r.name
  }
  const time = body.time || null
  const placeChanged = body.restaurantId !== row.restaurantId
  const timeChanged = time !== row.time
  if (!placeChanged && !timeChanged) return c.json({ ok: true })
  await db
    .update(initiatives)
    .set({ restaurantId: body.restaurantId, time })
    .where(eq(initiatives.id, row.id))
  const who = await firstName(me)
  if (placeChanged) {
    await notice(
      row.id,
      `${who} ${placeName ? `valde ${placeName} som ställe` : 'tog bort stället'}`,
    )
  }
  if (timeChanged) {
    await notice(row.id, `${who} ${time ? `satte tiden till ${time}` : 'tog bort tiden'}`)
  }
  return c.json({ ok: true })
})

initiativeRoutes.delete('/:id{[0-9]+}', async (c) => {
  const row = await load(idParam(c))
  if (row.creatorId !== userIdOf(c))
    throw new HTTPException(403, { message: 'Bara den som startade' })
  await db.delete(initiatives).where(eq(initiatives.id, row.id))
  return c.json({ ok: true })
})

initiativeRoutes.post('/:id{[0-9]+}/messages', async (c) => {
  const me = userIdOf(c)
  const row = await load(idParam(c))
  const { text } = await parseJson(c, z.object({ text: z.string().trim().min(1).max(2000) }))
  const [mine] = await db
    .select()
    .from(initiativeMembers)
    .where(and(eq(initiativeMembers.initiativeId, row.id), eq(initiativeMembers.userId, me)))
  const allowed =
    row.creatorId === me || (!!mine && WRITER_STATUSES.includes(mine.status as MemberStatus))
  if (!allowed)
    throw new HTTPException(403, { message: 'Du är inte med i det här lunchinitiativet' })
  await db
    .insert(initiativeMessages)
    .values({ initiativeId: row.id, kind: 'user', userId: me, text })
  triggerAssistants(row.id)
  return c.json({ ok: true }, 201)
})

/**
 * Your own answer: join, maybe, or decline. Someone who was not invited can only ask
 * to join, which the creator then approves.
 */
initiativeRoutes.put('/:id{[0-9]+}/status', async (c) => {
  const me = userIdOf(c)
  const row = await load(idParam(c))
  const { status } = await parseJson(
    c,
    z.object({ status: z.enum(['joined', 'maybe', 'declined']) }),
  )
  if (row.creatorId === me) throw new HTTPException(400, { message: 'Du startade det här' })
  const key = and(eq(initiativeMembers.initiativeId, row.id), eq(initiativeMembers.userId, me))
  const [current] = await db.select().from(initiativeMembers).where(key)

  if (!current) {
    // Not invited: declining is nothing, anything else is a request.
    if (status === 'declined') return c.json({ status: null })
    await db
      .insert(initiativeMembers)
      .values({ initiativeId: row.id, userId: me, status: 'requested' })
    return c.json({ status: 'requested' })
  }
  if (current.status === 'requested') {
    // Withdraw the request.
    if (status === 'declined') await db.delete(initiativeMembers).where(key)
    return c.json({ status: status === 'declined' ? null : 'requested' })
  }
  await db.update(initiativeMembers).set({ status, updatedAt: new Date() }).where(key)
  if (status === 'joined' && current.status !== 'joined') {
    await notice(row.id, `${await firstName(me)} har anslutit`)
  }
  return c.json({ status })
})

/** The creator (or anyone already in) invites more people. */
initiativeRoutes.post('/:id{[0-9]+}/members', async (c) => {
  const me = userIdOf(c)
  const row = await load(idParam(c))
  const { userIds } = await parseJson(
    c,
    z.object({ userIds: z.array(z.string().max(100)).min(1).max(MAX_INVITES) }),
  )
  const [inviter] = await described(row, me)
  if (!inviter?.canWrite)
    throw new HTTPException(403, { message: 'Du är inte med i det här lunchinitiativet' })
  const existing = await db
    .select()
    .from(initiativeMembers)
    .where(eq(initiativeMembers.initiativeId, row.id))
  const fresh = [...new Set(userIds)].filter(
    (id) => id !== row.creatorId && !existing.some((m) => m.userId === id),
  )
  if (fresh.length) {
    await db
      .insert(initiativeMembers)
      .values(fresh.map((userId) => ({ initiativeId: row.id, userId, status: 'invited' })))
  }
  return c.json({ ok: true })
})

/** The creator answers a request to join. */
initiativeRoutes.put('/:id{[0-9]+}/members/:userId', async (c) => {
  const row = await load(idParam(c))
  if (row.creatorId !== userIdOf(c))
    throw new HTTPException(403, { message: 'Bara den som startade' })
  const { approve } = await parseJson(c, z.object({ approve: z.boolean() }))
  const userId = c.req.param('userId')
  const key = and(eq(initiativeMembers.initiativeId, row.id), eq(initiativeMembers.userId, userId))
  const [current] = await db.select().from(initiativeMembers).where(key)
  if (!current) throw new HTTPException(404)
  if (!approve) {
    await db.delete(initiativeMembers).where(key)
    return c.json({ ok: true })
  }
  await db.update(initiativeMembers).set({ status: 'joined', updatedAt: new Date() }).where(key)
  await notice(row.id, `${await firstName(userId)} har anslutit`)
  return c.json({ ok: true })
})

initiativeRoutes.post('/:id{[0-9]+}/assistants', async (c) => {
  const me = userIdOf(c)
  const row = await load(idParam(c))
  const { assistantId } = await parseJson(c, z.object({ assistantId: z.string().max(64) }))
  const assistant = assistants.find((a) => a.id === assistantId)
  if (!assistant) throw new HTTPException(404, { message: 'Okänd assistent' })
  const [info] = await described(row, me)
  if (!info?.canWrite)
    throw new HTTPException(403, { message: 'Du är inte med i det här lunchinitiativet' })
  const [added] = await db
    .insert(initiativeAssistants)
    .values({ initiativeId: row.id, assistantId, addedBy: me })
    .onConflictDoNothing()
    .returning()
  if (added) {
    await notice(row.id, `${assistant.name} har lagts till i chatten`)
    triggerAssistants(row.id, assistantId)
  }
  return c.json({ ok: true })
})

initiativeRoutes.delete('/:id{[0-9]+}/assistants/:assistantId', async (c) => {
  const me = userIdOf(c)
  const row = await load(idParam(c))
  const [info] = await described(row, me)
  if (!info?.canWrite)
    throw new HTTPException(403, { message: 'Du är inte med i det här lunchinitiativet' })
  const assistantId = c.req.param('assistantId')
  const removed = await db
    .delete(initiativeAssistants)
    .where(
      and(
        eq(initiativeAssistants.initiativeId, row.id),
        eq(initiativeAssistants.assistantId, assistantId),
      ),
    )
    .returning()
  if (removed.length) {
    const name = assistants.find((a) => a.id === assistantId)?.name ?? 'Assistenten'
    await notice(row.id, `${name} har lämnat chatten`)
  }
  return c.json({ ok: true })
})
