import { randomUUID } from 'node:crypto'
import type { CallBrief, CallLine, Inbox } from '@lunch/shared'
import { and, eq, gt, inArray, lt } from 'drizzle-orm'
import { assistants } from './data/assistants.ts'
import { db } from './db/index.ts'
import { inboxItems, initiativeMessages, initiatives, userProfiles } from './db/schema.ts'
import { env } from './env.ts'
import { callBriefing, loadGroupContext } from './initiatives/context.ts'
import { gemini } from './menus/extract.ts'
import { notify } from './push.ts'
import { allUsers, authors } from './users.ts'

/** How long a phone rings before it counts as missed. */
export const RING_MS = 90_000
const CALL_COOLDOWN_MS = 5 * 60_000
/**
 * Messages stay available this long, for every device. The chat lives on the device, so
 * the phone and the laptop each need to be able to fetch it; they ignore ones they have.
 */
const MESSAGE_KEEP_MS = 3 * 24 * 3600_000
const MESSAGE_WINDOW_MS = 10 * 60_000
const MESSAGES_PER_WINDOW = 3

type Result = { ok: true } | { ok: false; reason: string }
type InboxRow = typeof inboxItems.$inferSelect

const preview = (text: string) => (text.length > 140 ? `${text.slice(0, 137)}…` : text)

/** A short note from an assistant, in its own voice; the fallback if the model is unavailable. */
async function inCharacter(assistantId: string, instruction: string, fallback: string) {
  const a = assistants.find((x) => x.id === assistantId)
  if (!a || !env.GEMINI_API_KEY) return fallback
  try {
    const language = a.language === 'sv' ? 'Swedish' : 'English'
    const res = await gemini().models.generateContent({
      model: env.GEMINI_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `${instruction}\n\nWrite it in ${language}, as plain text without markdown, in one to three short sentences.`,
            },
          ],
        },
      ],
      config: { systemInstruction: `You are ${a.name}. ${a.prompt}`, temperature: 1 },
    })
    return res.text?.trim() || fallback
  } catch (err) {
    console.error('Could not write an assistant note', err)
    return fallback
  }
}

const say = (assistantId: string, sv: string, en: string) =>
  assistants.find((a) => a.id === assistantId)?.language === 'sv' ? sv : en

/**
 * Tells whoever asked an assistant to phone someone (outside a lunch initiative) how it went,
 * as a text message from the assistant in their chat with it.
 */
async function reportToRequester(call: InboxRow, instruction: string, fallback: string) {
  if (!call.requesterId) return
  const text = await inCharacter(call.assistantId, instruction, fallback)
  const id = randomUUID()
  await db.insert(inboxItems).values({
    id,
    userId: call.requesterId,
    assistantId: call.assistantId,
    kind: 'message',
    text,
    mission: 'its report on the phone call you asked it to make',
    status: 'sent',
  })
  void notify([call.requesterId], {
    title: assistantName(call.assistantId),
    body: preview(text),
    url: `/ring/${call.assistantId}/sms`,
    tag: `msg-${id}`,
    kind: 'message',
  })
}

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
  initiativeId: number | null
  requesterId?: string | null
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
    requesterId: input.requesterId ?? null,
    kind: 'message',
    text: input.text,
    mission: input.reason,
    status: 'sent',
  })
  void notify([input.userId], {
    title: assistantName(input.assistantId),
    body: preview(input.text),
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
  initiativeId: number | null
  requesterId?: string | null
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
    requesterId: input.requesterId ?? null,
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
    if (m.initiativeId == null) {
      const callee = await firstName(m.userId)
      await reportToRequester(
        m,
        `You phoned ${callee} on an errand for someone who asked you to, but ${callee} did not pick up. Tell the person who asked, briefly, that ${callee} did not answer, and offer to send a text instead.`,
        say(
          m.assistantId,
          `${callee} svarade inte när jag ringde. Ska jag skicka ett meddelande i stället?`,
          `${callee} did not pick up. Shall I send a text instead?`,
        ),
      )
      continue
    }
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
          gt(inboxItems.createdAt, new Date(Date.now() - MESSAGE_KEEP_MS)),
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
  const requester = call.requesterId ? await firstName(call.requesterId) : null
  return {
    assistantId: call.assistantId,
    opening: call.text,
    mission,
    briefing: ctx
      ? callBriefing(ctx, mission, me)
      : `# Your errand: you are the one calling\nYou have just phoned ${me}${requester ? `, because ${requester} asked you to` : ''}.\nYour errand: ${mission}\n\nYou will tell ${requester ?? 'whoever asked'} how it went afterwards, so get a clear answer to what they need.`,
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
  const callee = await firstName(userId)
  await notice(
    call.initiativeId,
    `${callee} avvisade samtalet från ${assistantName(call.assistantId)}`,
  )
  if (call.initiativeId == null) {
    await reportToRequester(
      call,
      `You phoned ${callee} on an errand for someone who asked you to, but ${callee} declined the call. Tell the person who asked, briefly, and offer to send a text instead.`,
      say(
        call.assistantId,
        `${callee} avvisade samtalet. Ska jag skicka ett meddelande i stället?`,
        `${callee} declined the call. Shall I send a text instead?`,
      ),
    )
  }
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
  if (!call) return
  const assistant = assistants.find((a) => a.id === call.assistantId)
  const callee = await firstName(userId)
  const said = transcript.filter((l) => l.role === 'user').length
  const lines = transcript
    .map((l) => `${l.role === 'user' ? callee : (assistant?.name ?? 'You')}: ${l.text}`)
    .join('\n')

  if (call.initiativeId == null) {
    // Not from a lunch initiative: report to whoever asked, as a text from the assistant.
    await reportToRequester(
      call,
      said === 0
        ? `You phoned ${callee} on an errand, but the call ended without ${callee} saying anything. Tell the person who asked, briefly.`
        : `You just phoned ${callee} on an errand for someone who asked you to. Your errand was: ${call.mission}\n\nThe call:\n${lines}\n\nWrite the message you now send to the person who asked, reporting back what ${callee} said or decided that matters for the errand. If nothing useful came out of it, say so briefly. Do not repeat private details that do not bear on the errand.`,
      said === 0
        ? say(
            call.assistantId,
            `Samtalet med ${callee} blev inget.`,
            `The call with ${callee} came to nothing.`,
          )
        : say(call.assistantId, `Jag pratade med ${callee}.`, `I spoke with ${callee}.`),
    )
    return
  }
  if (!assistant || said === 0 || !env.GEMINI_API_KEY) {
    await notice(call.initiativeId, `Samtalet med ${callee} avslutades utan att något avgjordes`)
    return
  }
  try {
    const language = assistant.language === 'sv' ? 'Swedish' : 'English'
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

const plain = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

type Colleague = { userId: string; name: string }

/** Everyone a person could ask an assistant to reach, without themselves. */
async function colleaguesOf(requesterId: string): Promise<Colleague[]> {
  let list: Colleague[] | null = null
  try {
    list = await allUsers()
  } catch (err) {
    console.warn('Could not list Clerk users', err instanceof Error ? err.message : err)
  }
  if (!list) {
    const rows = await db.select({ userId: userProfiles.userId }).from(userProfiles)
    const found = await authors(rows.map((r) => r.userId))
    list = []
    for (const [userId, a] of found) if (a) list.push({ userId, name: a.name })
  }
  return list.filter((p) => p.userId !== requesterId)
}

/** Matches a spoken or typed name: the full name first, then the first name, then any part of it. */
export async function findColleague(
  requesterId: string,
  name: string,
): Promise<{ one: Colleague } | { many: string[] } | { none: true }> {
  const q = plain(name)
  if (!q) return { none: true }
  const pool = await colleaguesOf(requesterId)
  const tiers = [
    pool.filter((p) => plain(p.name) === q),
    pool.filter((p) => plain(p.name).split(/\s+/)[0] === q),
    pool.filter((p) => plain(p.name).includes(q)),
  ]
  for (const tier of tiers) {
    if (tier.length === 1 && tier[0]) return { one: tier[0] }
    if (tier.length > 1) return { many: tier.slice(0, 6).map((p) => p.name) }
  }
  return { none: true }
}

const REACH_WINDOW_MS = 10 * 60_000
const REACH_PER_WINDOW = 6

/**
 * An assistant, in a private chat or call, texts or phones a colleague because its user
 * asked it to. The answer is plain text for the assistant to act on.
 */
export async function reach(input: {
  requesterId: string
  assistantId: string
  kind: 'message' | 'call'
  personName: string
  text?: string
  reason?: string
  mission?: string
  opening?: string
}): Promise<{ ok: boolean; result: string }> {
  if (!assistants.some((a) => a.id === input.assistantId)) {
    return { ok: false, result: 'Unknown assistant.' }
  }
  const recent = await db
    .select({ id: inboxItems.id })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.requesterId, input.requesterId),
        gt(inboxItems.createdAt, new Date(Date.now() - REACH_WINDOW_MS)),
      ),
    )
  if (recent.length >= REACH_PER_WINDOW) {
    return { ok: false, result: 'You have reached out to several people just now. Wait a while.' }
  }

  const found = await findColleague(input.requesterId, input.personName)
  if ('none' in found) {
    return {
      ok: false,
      result: `There is no colleague called "${input.personName}" in the app. Ask the caller for the full name, or tell them you cannot reach that person.`,
    }
  }
  if ('many' in found) {
    return {
      ok: false,
      result: `Several colleagues match "${input.personName}": ${found.many.join(', ')}. Ask the caller which one, then try again with the full name.`,
    }
  }
  const { userId, name } = found.one
  const requester = await firstName(input.requesterId)

  if (input.kind === 'message') {
    const text = (input.text ?? '').trim().slice(0, 600)
    if (!text) return { ok: false, result: 'Need text.' }
    const reason = `a request from ${requester}${input.reason ? `: ${input.reason}` : ''}`
    const sent = await sendMessage({
      userId,
      assistantId: input.assistantId,
      initiativeId: null,
      requesterId: input.requesterId,
      text,
      reason,
    })
    return sent.ok
      ? { ok: true, result: `Message sent to ${name}.` }
      : { ok: false, result: sent.reason }
  }

  const mission = (input.mission ?? '').trim().slice(0, 600)
  const opening = (input.opening ?? '').trim().slice(0, 300)
  if (!mission || !opening) return { ok: false, result: 'Need mission and opening.' }
  const placed = await placeCall({
    userId,
    assistantId: input.assistantId,
    initiativeId: null,
    requesterId: input.requesterId,
    mission,
    opening,
  })
  return placed.ok
    ? {
        ok: true,
        result: `Calling ${name} now. Their phone rings for about a minute. You will send the caller a text about how it went afterwards, so do not promise anything about the outcome.`,
      }
    : { ok: false, result: placed.reason }
}
