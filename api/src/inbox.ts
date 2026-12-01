import { randomUUID } from 'node:crypto'
import type { CallBrief, CallLine, Inbox } from '@lunch/shared'
import { and, eq, gt, inArray, lt } from 'drizzle-orm'
import { assistants } from './data/assistants.ts'
import { db } from './db/index.ts'
import { inboxItems, initiativeMessages, initiatives } from './db/schema.ts'
import { env } from './env.ts'
import { callBriefing, loadGroupContext } from './initiatives/context.ts'
import { gemini } from './menus/extract.ts'
import { notify } from './push.ts'
import { authors } from './users.ts'

/** How long a phone rings before it counts as missed. */
export const RING_MS = 90_000
const CALL_COOLDOWN_MS = 5 * 60_000
const MESSAGE_WINDOW_MS = 10 * 60_000
const MESSAGES_PER_WINDOW = 3

type Result = { ok: true } | { ok: false; reason: string }

const firstName = async (userId: string) =>
  (await authors([userId])).get(userId)?.name.split(' ')[0] ?? 'Någon'

const assistantName = (id: string) => assistants.find((a) => a.id === id)?.name ?? 'Assistenten'

async function notice(initiativeId: number | null, text: string) {
  if (initiativeId == null) return
  await db.insert(initiativeMessages).values({ initiativeId, kind: 'system', text })
}

/** A text message from an assistant to a person; they get a notification and it lands in their chat with the assistant. */
export async function sendMessage(input: {
  userId: string
  assistantId: string
  initiativeId: number
  text: string
  reason: string | null
}): Promise<Result> {
  const since = new Date(Date.now() - MESSAGE_WINDOW_MS)
  const recent = await db
    .select({ id: inboxItems.id })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.userId, input.userId),
        eq(inboxItems.kind, 'message'),
        eq(inboxItems.initiativeId, input.initiativeId),
        gt(inboxItems.createdAt, since),
      ),
    )
  if (recent.length >= MESSAGES_PER_WINDOW) {
    return { ok: false, reason: 'They have just had several messages. Wait a while.' }
  }
  const id = randomUUID()
  await db.insert(inboxItems).values({
    id,
    userId: input.userId,
    assistantId: input.assistantId,
    initiativeId: input.initiativeId,
    kind: 'message',
    text: input.text,
    mission: input.reason,
    status: 'pending',
  })
  void notify([input.userId], {
    title: assistantName(input.assistantId),
    body: input.text.length > 140 ? `${input.text.slice(0, 137)}…` : input.text,
    url: `/ring/${input.assistantId}/sms`,
    tag: `msg-${id}`,
    kind: 'message',
  })
  return { ok: true }
}

/** Starts ringing someone. They get a notification and, when the app is open, the phone view. */
export async function placeCall(input: {
  userId: string
  assistantId: string
  initiativeId: number
  mission: string
  opening: string
}): Promise<Result> {
  const recent = await db
    .select({ id: inboxItems.id })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.userId, input.userId),
        eq(inboxItems.kind, 'call'),
        gt(inboxItems.createdAt, new Date(Date.now() - CALL_COOLDOWN_MS)),
      ),
    )
  if (recent.length > 0) {
    return { ok: false, reason: 'They were called a moment ago. Do not call again right away.' }
  }
  const id = randomUUID()
  await db.insert(inboxItems).values({
    id,
    userId: input.userId,
    assistantId: input.assistantId,
    initiativeId: input.initiativeId,
    kind: 'call',
    text: input.opening,
    mission: input.mission,
    status: 'ringing',
  })
  void notify([input.userId], {
    title: `${assistantName(input.assistantId)} ringer`,
    body: `${assistantName(input.assistantId)} försöker ringa dig. Öppna Lunchlinjen för att svara.`,
    url: '/',
    tag: `call-${id}`,
    kind: 'call',
  })
  return { ok: true }
}

/**
 * Calls nobody picked up in time become missed, and the chat they came from is told.
 * Returns the initiatives that changed, so their assistants can react.
 */
export async function sweepMissedCalls(): Promise<number[]> {
  const missed = await db
    .update(inboxItems)
    .set({ status: 'missed' })
    .where(
      and(
        eq(inboxItems.kind, 'call'),
        eq(inboxItems.status, 'ringing'),
        lt(inboxItems.createdAt, new Date(Date.now() - RING_MS)),
      ),
    )
    .returning()
  const touched = new Set<number>()
  for (const m of missed) {
    if (m.initiativeId == null) continue
    touched.add(m.initiativeId)
    await notice(
      m.initiativeId,
      `${await firstName(m.userId)} svarade inte när ${assistantName(m.assistantId)} ringde`,
    )
  }
  return [...touched]
}

export async function listInbox(userId: string): Promise<Inbox> {
  const [calls, messages] = await Promise.all([
    db
      .select()
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.userId, userId),
          eq(inboxItems.kind, 'call'),
          eq(inboxItems.status, 'ringing'),
          gt(inboxItems.createdAt, new Date(Date.now() - RING_MS)),
        ),
      ),
    db
      .select()
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.userId, userId),
          eq(inboxItems.kind, 'message'),
          eq(inboxItems.status, 'pending'),
        ),
      )
      .orderBy(inboxItems.createdAt),
  ])
  const ids = [...new Set(messages.flatMap((m) => (m.initiativeId ? [m.initiativeId] : [])))]
  const titles = ids.length
    ? await db
        .select({ id: initiatives.id, title: initiatives.title })
        .from(initiatives)
        .where(inArray(initiatives.id, ids))
    : []
  return {
    calls: calls.map((c) => ({
      id: c.id,
      assistantId: c.assistantId,
      createdAt: c.createdAt.toISOString(),
      expiresAt: new Date(c.createdAt.getTime() + RING_MS).toISOString(),
    })),
    messages: messages.map((m) => {
      const title = titles.find((t) => t.id === m.initiativeId)?.title
      return {
        id: m.id,
        assistantId: m.assistantId,
        text: m.text,
        context:
          [title && `lunchinitiativet "${title}"`, m.mission].filter(Boolean).join(': ') || null,
        createdAt: m.createdAt.toISOString(),
      }
    }),
  }
}

export async function ackMessages(userId: string, ids: string[]) {
  if (ids.length === 0) return
  await db
    .update(inboxItems)
    .set({ status: 'delivered' })
    .where(
      and(
        eq(inboxItems.userId, userId),
        eq(inboxItems.kind, 'message'),
        inArray(inboxItems.id, ids),
      ),
    )
}

/** Picks up: marks the call answered and hands over the errand and everything the assistant knows. */
export async function answerCall(userId: string, id: string): Promise<CallBrief | null> {
  const [call] = await db
    .update(inboxItems)
    .set({ status: 'answered' })
    .where(
      and(
        eq(inboxItems.id, id),
        eq(inboxItems.userId, userId),
        eq(inboxItems.kind, 'call'),
        eq(inboxItems.status, 'ringing'),
        gt(inboxItems.createdAt, new Date(Date.now() - RING_MS)),
      ),
    )
    .returning()
  if (!call) return null
  const mission = call.mission ?? 'Have a chat about lunch.'
  const me = await firstName(userId)
  await notice(call.initiativeId, `${me} svarade när ${assistantName(call.assistantId)} ringde`)
  const ctx = call.initiativeId ? await loadGroupContext(call.initiativeId) : null
  return {
    assistantId: call.assistantId,
    opening: call.text,
    mission,
    briefing: ctx
      ? callBriefing(ctx, mission, me)
      : `# Your errand: you are the one calling\n${mission}`,
  }
}

/** Declines. Returns the initiative so its assistants can react. */
export async function declineCall(userId: string, id: string): Promise<number | null> {
  const [call] = await db
    .update(inboxItems)
    .set({ status: 'declined' })
    .where(
      and(
        eq(inboxItems.id, id),
        eq(inboxItems.userId, userId),
        eq(inboxItems.kind, 'call'),
        eq(inboxItems.status, 'ringing'),
      ),
    )
    .returning()
  if (!call) return null
  await notice(
    call.initiativeId,
    `${await firstName(userId)} avvisade samtalet från ${assistantName(call.assistantId)}`,
  )
  return call.initiativeId
}

/** After the call: the assistant reports back in the chat, in its own words. */
export async function finishCall(userId: string, id: string, transcript: CallLine[]) {
  const [call] = await db
    .update(inboxItems)
    .set({ status: 'done' })
    .where(
      and(
        eq(inboxItems.id, id),
        eq(inboxItems.userId, userId),
        eq(inboxItems.kind, 'call'),
        eq(inboxItems.status, 'answered'),
      ),
    )
    .returning()
  if (!call || call.initiativeId == null) return
  const assistant = assistants.find((a) => a.id === call.assistantId)
  const callee = await firstName(userId)
  const said = transcript.filter((l) => l.role === 'user').length
  if (!assistant || said === 0 || !env.GEMINI_API_KEY) {
    await notice(call.initiativeId, `Samtalet med ${callee} avslutades utan att något avgjordes`)
    return
  }
  try {
    const language = assistant.language === 'sv' ? 'Swedish' : 'English'
    const lines = transcript
      .map((l) => `${l.role === 'user' ? callee : assistant.name}: ${l.text}`)
      .join('\n')
    const res = await gemini().models.generateContent({
      model: env.GEMINI_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `You just phoned ${callee} on behalf of a lunch initiative group chat. Your errand was: ${call.mission}\n\nThe call:\n${lines}\n\nWrite the message you now post in the group chat, reporting back: what ${callee} said or decided that matters for the group and your errand, in one to three short sentences, in your own voice, in ${language}. Plain text, no markdown. If nothing useful came out of it, say so briefly. Do not repeat private details that do not bear on the errand.`,
            },
          ],
        },
      ],
      config: {
        systemInstruction: `You are ${assistant.name}. ${assistant.prompt}`,
        temperature: 1,
      },
    })
    const text = res.text?.trim()
    if (text) {
      await db.insert(initiativeMessages).values({
        initiativeId: call.initiativeId,
        kind: 'assistant',
        assistantId: assistant.id,
        text,
      })
    }
  } catch (err) {
    console.error('Could not summarise the call', err)
    await notice(call.initiativeId, `${assistant.name} pratade med ${callee}`)
  }
}
