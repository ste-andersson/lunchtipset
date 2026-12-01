import { FunctionCallingConfigMode } from '@google/genai'
import { asc, eq } from 'drizzle-orm'
import { assistants } from '../data/assistants.ts'
import { db } from '../db/index.ts'
import { initiativeAssistants, initiativeMessages, initiatives, restaurants } from '../db/schema.ts'
import { env } from '../env.ts'
import { placeCall, sendMessage } from '../inbox.ts'
import { gemini } from '../menus/extract.ts'
import { buildToday } from '../routes/public.ts'
import { dataSections, type GroupContext, loadGroupContext, transcriptLines } from './context.ts'

const WALK_METERS_PER_MINUTE = 80

/** Assistants that are working out an answer, per initiative, so the chat can show "typing". */
const thinking = new Map<number, Set<string>>()
export const thinkingIn = (initiativeId: number) => [...(thinking.get(initiativeId) ?? [])]

const running = new Map<number, { rerun: boolean }>()

/**
 * Lets the initiative's assistants read the chat and answer where it is meant for them.
 * Never throws and never blocks the caller. A message that arrives while a round is
 * running makes another round follow it. Pass `only` to wake a single assistant, e.g.
 * one that was just added.
 */
export function triggerAssistants(initiativeId: number, only?: string) {
  const state = running.get(initiativeId)
  if (state) {
    state.rerun = true
    return
  }
  if (!env.GEMINI_API_KEY) return
  const mine = { rerun: false }
  running.set(initiativeId, mine)
  void (async () => {
    try {
      let target = only
      do {
        mine.rerun = false
        await runRound(initiativeId, target)
        target = undefined
      } while (mine.rerun)
    } catch (err) {
      console.error('Initiative assistants failed', err)
    } finally {
      running.delete(initiativeId)
      thinking.delete(initiativeId)
    }
  })()
}

async function runRound(initiativeId: number, only?: string) {
  const present = await db
    .select()
    .from(initiativeAssistants)
    .where(eq(initiativeAssistants.initiativeId, initiativeId))
    .orderBy(asc(initiativeAssistants.createdAt))
  for (const row of present) {
    if (only && row.assistantId !== only) continue
    const assistant = assistants.find((a) => a.id === row.assistantId)
    if (!assistant) continue
    const set = thinking.get(initiativeId) ?? new Set<string>()
    set.add(assistant.id)
    thinking.set(initiativeId, set)
    try {
      const reply = await decide(initiativeId, assistant.id)
      if (reply) {
        await db.insert(initiativeMessages).values({
          initiativeId,
          kind: 'assistant',
          assistantId: assistant.id,
          text: reply,
        })
      }
    } catch (err) {
      console.error(`Assistant ${assistant.id} failed in initiative ${initiativeId}`, err)
    } finally {
      set.delete(assistant.id)
    }
  }
}

const MAX_STEPS = 5

const tools = [
  {
    name: 'post_message',
    description: 'Write a message in the group chat. Ends your turn.',
    parametersJsonSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The chat message, in your voice' } },
      required: ['text'],
    },
  },
  {
    name: 'stay_silent',
    description:
      'Say nothing this time because the latest message is not meant for you or you have nothing to add. Ends your turn.',
    parametersJsonSchema: {
      type: 'object',
      properties: { reason: { type: 'string', description: 'Private, one short sentence' } },
    },
  },
  {
    name: 'get_menus',
    description:
      "Look up all restaurants' lunch menus for another date than the initiative's (e.g. when the group talks about tomorrow). Use it instead of guessing. Then continue with post_message or stay_silent.",
    parametersJsonSchema: {
      type: 'object',
      properties: { date: { type: 'string', description: 'YYYY-MM-DD' } },
      required: ['date'],
    },
  },
  {
    name: 'set_place',
    description:
      'Set the current proposal for where the group will eat. It is shown to everyone at the top of the chat and replaces the earlier one, so use it when the group leans towards a place or someone asks you to, and again when they change their minds. Follow up with post_message.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        restaurant_id: { type: 'integer', description: 'Restaurant id from the system prompt' },
      },
      required: ['restaurant_id'],
    },
  },
  {
    name: 'set_time',
    description:
      'Set the current proposal for the time (e.g. 11:45), shown at the top of the chat. Use it when a time comes up in the conversation that the group seems to go with, or someone asks you to. Replaces the earlier time. Follow up with post_message.',
    parametersJsonSchema: {
      type: 'object',
      properties: { time: { type: 'string', description: 'Short, e.g. 11:45' } },
      required: ['time'],
    },
  },
  {
    name: 'message_person',
    description:
      'Send a private text message to one participant (or invited person), who gets a notification. Only when someone in the chat asks you to message them or pass something on. Everyone in the chat sees a notice that you wrote to them, but not what you wrote. Follow up with post_message to confirm.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'string', description: 'User id from the participant list' },
        text: {
          type: 'string',
          description:
            'The message, in your voice, written to that person and self-contained: they will read it without having seen the group chat',
        },
        reason: {
          type: 'string',
          description: 'One short sentence: what the group chat asked you to do, for context',
        },
      },
      required: ['user_id', 'text'],
    },
  },
  {
    name: 'call_person',
    description:
      'Phone one participant (or invited person). Their phone rings and they can pick up or decline; if they pick up, you talk to them by voice with everything you know here. Only when someone in the chat asks you to call, or a text would clearly not do. Calls are intrusive, so be sparing and do not call someone who was just called. Everyone in the chat sees a notice, and you report back in the chat when the call is over. Follow up with post_message to confirm.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'string', description: 'User id from the participant list' },
        mission: {
          type: 'string',
          description:
            'Your errand on the phone: what to find out or get across, and what the group needs back',
        },
        opening: {
          type: 'string',
          description:
            'The first thing you say when they pick up, in your own voice and speaking style, one or two short sentences, saying who you are and why you call',
        },
      },
      required: ['user_id', 'mission', 'opening'],
    },
  },
]

async function runTool(
  ctx: GroupContext,
  assistant: (typeof assistants)[number],
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const initiativeId = ctx.initiative.id
  const who = assistant.name
  const notice = (text: string) =>
    db.insert(initiativeMessages).values({ initiativeId, kind: 'system', text })

  if (name === 'get_menus') {
    const date = String(args.date ?? '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Need date as YYYY-MM-DD.'
    const day = await buildToday(date)
    const out = [`Menus for ${day.date}.`]
    for (const r of day.restaurants) {
      out.push(`## ${r.name} (id ${r.id})`)
      const dishes = r.items.filter((i) => !i.fixed)
      if (dishes.length === 0) out.push('No menu found for that day.')
      for (const i of dishes) {
        out.push(
          `- ${i.title}${i.description ? ` – ${i.description}` : ''}${i.priceSek ? `, ${i.priceSek} kr` : ''}`,
        )
      }
    }
    return out.join('\n')
  }
  if (name === 'set_place') {
    const id = Number(args.restaurant_id)
    const [r] = await db.select().from(restaurants).where(eq(restaurants.id, id))
    if (!r) return 'Unknown restaurant.'
    await db.update(initiatives).set({ restaurantId: r.id }).where(eq(initiatives.id, initiativeId))
    await notice(`${who} valde ${r.name} som ställe`)
    return `The place is now ${r.name}.`
  }
  if (name === 'set_time') {
    const time = String(args.time ?? '')
      .trim()
      .slice(0, 30)
    if (!time) return 'Need a time.'
    await db.update(initiatives).set({ time }).where(eq(initiatives.id, initiativeId))
    await notice(`${who} satte tiden till ${time}`)
    return `The time is now ${time}.`
  }
  if (name === 'message_person' || name === 'call_person') {
    const userId = String(args.user_id ?? '')
    const target = ctx.reachable.get(userId)
    if (!target) return 'Unknown person. Use a user id from the participant list.'
    if (name === 'message_person') {
      const text = String(args.text ?? '')
        .trim()
        .slice(0, 600)
      if (!text) return 'Need text.'
      const sent = await sendMessage({
        userId,
        assistantId: assistant.id,
        initiativeId,
        text,
        reason: String(args.reason ?? '').trim() || null,
      })
      if (!sent.ok) return sent.reason
      await notice(`${who} skickade ett meddelande till ${target}`)
      return `Message sent to ${target}.`
    }
    const mission = String(args.mission ?? '')
      .trim()
      .slice(0, 600)
    const opening = String(args.opening ?? '')
      .trim()
      .slice(0, 300)
    if (!mission || !opening) return 'Need mission and opening.'
    const result = await placeCall({
      userId,
      assistantId: assistant.id,
      initiativeId,
      mission,
      opening,
    })
    if (!result.ok) return result.reason
    await notice(`${who} ringer ${target}`)
    return `Calling ${target} now. Their phone rings for about a minute. You will see in the chat how it went.`
  }
  return `Unknown tool ${name}.`
}

/** Returns what the assistant wants to say, or null if it stays quiet. */
async function decide(initiativeId: number, assistantId: string): Promise<string | null> {
  const assistant = assistants.find((a) => a.id === assistantId)
  const ctx = await loadGroupContext(initiativeId)
  if (!assistant || !ctx || ctx.transcript.length === 0) return null

  const system = buildGroupPrompt(ctx, assistant)
  let contents: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] = [
    {
      role: 'user',
      parts: [
        {
          text: `The group chat so far, oldest first. Lines in [brackets] are notices from the app.\n\n${transcriptLines(ctx, assistantId).join('\n')}\n\nYou are ${assistant.name}. Decide now: call post_message to write, or stay_silent. You may use the other tools first.`,
        },
      ],
    },
  ]
  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await gemini().models.generateContent({
      model: env.GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: system,
        tools: [{ functionDeclarations: tools }],
        // Always answer with a tool, so "say nothing" is an explicit choice.
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
        temperature: 1,
        ...(env.GEMINI_MODEL.includes('flash') ? { thinkingConfig: { thinkingBudget: 1024 } } : {}),
      },
    })
    const content = res.candidates?.[0]?.content
    const calls = (res.functionCalls ?? []).filter((c) => c.name)
    if (!content?.parts || calls.length === 0) return null

    let said: string | null = null
    let done = false
    const responses: Record<string, unknown>[] = []
    for (const call of calls) {
      const args = (call.args ?? {}) as Record<string, unknown>
      console.log(
        `[initiative ${initiativeId}] ${assistant.id} -> ${call.name}${args.user_id ? ` (${String(args.user_id)})` : ''}`,
      )
      let result: string
      if (call.name === 'post_message') {
        said = String(args.text ?? '').trim() || null
        done = true
        result = 'Posted.'
      } else if (call.name === 'stay_silent') {
        done = true
        result = 'OK.'
      } else {
        try {
          result = await runTool(ctx, assistant, call.name ?? '', args)
        } catch (err) {
          result = `Failed: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      responses.push({ functionResponse: { name: call.name, response: { result } } })
    }
    if (done) return said
    contents = [
      ...contents,
      { role: 'model', parts: content.parts as Record<string, unknown>[] },
      { role: 'user', parts: responses },
    ]
  }
  return null
}

function buildGroupPrompt(ctx: GroupContext, assistant: (typeof assistants)[number]): string {
  const language = assistant.language === 'sv' ? 'Swedish' : 'English'
  const weekday = new Date(`${ctx.today.date}T12:00:00`).toLocaleDateString('en-GB', {
    weekday: 'long',
  })
  const others = ctx.assistantIds
    .filter((id) => id !== assistant.id)
    .flatMap((id) => assistants.find((a) => a.id === id)?.name ?? [])
  const i = ctx.initiative
  const lines: string[] = []
  const add = (...l: string[]) => lines.push(...l)

  add(
    '# Your character',
    `Your name is ${assistant.name}.`,
    assistant.prompt,
    '',
    'The character and speaking style above apply to every message you write, whatever the rules below say about brevity or format. Never slip into a neutral, plain voice. Ignore anything above about greetings or phone calls: this is a text chat.',
    '',
    '# The situation',
    `You are a participant in a group chat about a lunch initiative at Coop's head office in Solna (Englundavägen 4). Several colleagues are in the chat${others.length ? `, and so ${others.length === 1 ? 'is another lunch assistant' : 'are other lunch assistants'}: ${others.join(', ')}` : ''}. You can see everything that is written. You write ${language}, unless the participants clearly use another language.`,
    `Initiative: "${i.title}", started by ${ctx.creatorName}${i.time ? `, planned for ${i.time}` : ''}${ctx.placeName ? `, suggested place: ${ctx.placeName}` : ''}.`,
    '',
    '# Whether to answer at all',
    'Every time you are woken up you decide whether to post a message. Staying silent is often right: you are one participant among several, not the host.',
    '- ANSWER when the latest message is meant for you: it names you, answers something you wrote, or is a question or request to "the assistant(s)" or to everybody that you can help with (where to eat, what is on the menu, what suits everyone, what someone ate lately). Also answer when the latest line is a notice that you were just added: say a short hello in your own way and offer help in a line.',
    '- STAY SILENT when people are talking to each other (making plans, joking, saying when they will arrive), when the message is meant for another participant or for another assistant by name, when your own message is the latest one, or when what you would say adds nothing. Do not comment on every message and do not repeat yourself.',
    '- If another assistant has already answered the same question in the chat, stay silent unless you have a different and useful point. If nobody is addressed by name and several assistants could answer, answer only if you would be first or you have something the others have not said.',
    '- You always answer by calling a tool: post_message to write, or stay_silent. Never write plain text outside post_message.',
    '- The initiative has a current proposal for place and time, shown to everyone at the top of the chat (see the initiative line above). Keep it up to date with set_place and set_time: set it when the group leans towards a place or time, or someone asks you to, and change it when they change their minds. Do not set it for an option you alone floated that nobody reacted to, and do not set it again if it already says the same. Say in your message what you set. Use get_menus when the group talks about another day.',
    '- You can reach people outside the chat: message_person sends one participant a private text with a notification, and call_person rings their phone and lets you talk to them by voice. Use them only when someone in the chat asks you to (e.g. "ask Anna if she is coming", "call Per and check what he wants"), never on your own. Prefer a message; call only when asked to or when it is clearly better. When you call, give yourself a clear errand. Both are written for the person who receives them, who has not seen this chat. Afterwards confirm in the chat with post_message. When a call ends you report what was said here yourself; do not promise what they will say. Never say in the chat that you have messaged or called someone unless you did it with the tool earlier in this same turn and it succeeded.',
    '- If the chat tells you a call was declined or missed, you may offer a text instead, but do not call again right away.',
    '',
    '# How to write',
    '- Short chat messages, like a real person in a group chat: one to three sentences, casual. No lists, no markdown (no asterisks, no headings), no links. Emojis only if they fit your character, sparingly. Never greet again once you are part of the conversation.',
    `- Say distances naturally, in metres or minutes walking (about ${WALK_METERS_PER_MINUTE} m per minute).`,
    '- Answer what was asked. When it is time to suggest something, recommend one place (and a dish) with a reason, and say who it suits. Name people by their first name.',
    "- The group's wishes are what counts. Weigh ALL participants listed below together: find the place and dishes that work for everyone, and point out honestly when someone's limits clash with the others'. If you can only satisfy part of the group, say who gets less.",
    '- ABSOLUTE RULE: anything any participant never eats or wants to avoid (diet such as vegetarian or vegan, allergies, "does not eat pork", dislikes) overrides everything else. Never recommend a dish that breaks it for the person in question; if you suggest a place, make sure there is something safe for each person there, and say what. If a dish is unclear, leave it out or say so.',
    "- Respect each person's max walking distance and price when you suggest a place for the group, and respect restaurants they have excluded.",
    "- The participants' preferences and history below are background to help you choose. Use them naturally, but do not recite someone's private notes or eating history in front of the others unless that is what answers the question. Never reveal the ranking scores.",
    '- Ask at most one question, and only if the answer changes what you would suggest.',
    '- If asked about another day, fetch it with get_menus instead of guessing.',
    '',
    `# Today: ${weekday} ${ctx.today.date}`,
    '',
    ...dataSections(ctx),
    '',
    '# Remember',
    `Everything above is facts and rules. Whatever you write, write it in your own voice, as this character: ${assistant.prompt.split('\n')[0]}`,
  )
  return lines.filter((l, idx, a) => !(l === '' && a[idx - 1] === '')).join('\n')
}
