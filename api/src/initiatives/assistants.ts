import { FunctionCallingConfigMode } from '@google/genai'
import {
  addDays,
  colleagueScore,
  DEFAULT_PREFERENCES,
  type MealLog,
  type Preferences,
  rankRestaurants,
  type Suggestion,
  type TodayResponse,
  WEIGHT_KEYS,
} from '@lunch/shared'
import { asc, desc, eq, inArray } from 'drizzle-orm'
import { assistants } from '../data/assistants.ts'
import { db } from '../db/index.ts'
import {
  initiativeAssistants,
  initiativeMembers,
  initiativeMessages,
  initiatives,
  mealLogs,
  restaurants,
  userProfiles,
} from '../db/schema.ts'
import { env } from '../env.ts'
import { gemini } from '../menus/extract.ts'
import { buildToday } from '../routes/public.ts'
import { authors } from '../users.ts'

const HISTORY_DAYS = 21
const TRANSCRIPT_MESSAGES = 40
const WALK_METERS_PER_MINUTE = 80

const WEIGHT_NAMES: Record<(typeof WEIGHT_KEYS)[number], string> = {
  distance: 'short walk',
  colleagues: "colleagues' opinions",
  restaurantVariety: 'variety in restaurants',
  dishVariety: 'variety in kinds of dishes',
  taste: 'match with their own description of their taste',
  price: 'low price',
}

interface Person {
  name: string
  maybe: boolean
  prefs: Preferences
  meals: MealLog[]
  ranked: Suggestion[]
}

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
]

async function runTool(
  initiativeId: number,
  name: string,
  args: Record<string, unknown>,
  who: string,
): Promise<string> {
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
    await db
      .insert(initiativeMessages)
      .values({ initiativeId, kind: 'system', text: `${who} valde ${r.name} som ställe` })
    return `The place is now ${r.name}.`
  }
  if (name === 'set_time') {
    const time = String(args.time ?? '')
      .trim()
      .slice(0, 30)
    if (!time) return 'Need a time.'
    await db.update(initiatives).set({ time }).where(eq(initiatives.id, initiativeId))
    await db
      .insert(initiativeMessages)
      .values({ initiativeId, kind: 'system', text: `${who} satte tiden till ${time}` })
    return `The time is now ${time}.`
  }
  return `Unknown tool ${name}.`
}

/** Returns what the assistant wants to say, or null if it stays quiet. */
async function decide(initiativeId: number, assistantId: string): Promise<string | null> {
  const assistant = assistants.find((a) => a.id === assistantId)
  const [initiative] = await db.select().from(initiatives).where(eq(initiatives.id, initiativeId))
  if (!assistant || !initiative) return null

  const [members, present, recent] = await Promise.all([
    db.select().from(initiativeMembers).where(eq(initiativeMembers.initiativeId, initiativeId)),
    db
      .select()
      .from(initiativeAssistants)
      .where(eq(initiativeAssistants.initiativeId, initiativeId)),
    db
      .select()
      .from(initiativeMessages)
      .where(eq(initiativeMessages.initiativeId, initiativeId))
      .orderBy(desc(initiativeMessages.id))
      .limit(TRANSCRIPT_MESSAGES),
  ])
  const transcript = recent.reverse()
  if (transcript.length === 0) return null

  // Everyone taking part, the creator (who has no member row) first.
  const participants = [
    initiative.creatorId,
    ...members.filter((m) => m.status === 'joined' || m.status === 'maybe').map((m) => m.userId),
  ]
  const maybe = new Set(members.filter((m) => m.status === 'maybe').map((m) => m.userId))
  const pending = members.filter((m) => m.status === 'invited').map((m) => m.userId)
  const names = await authors([
    ...participants,
    ...pending,
    ...transcript.flatMap((m) => (m.userId ? [m.userId] : [])),
  ])
  const nameOf = (id: string) => names.get(id)?.name ?? 'Kollega'

  const [today, profiles, meals, place] = await Promise.all([
    buildToday(initiative.date),
    db.select().from(userProfiles).where(inArray(userProfiles.userId, participants)),
    db.select().from(mealLogs).where(inArray(mealLogs.userId, participants)),
    initiative.restaurantId
      ? db
          .select()
          .from(restaurants)
          .where(eq(restaurants.id, initiative.restaurantId))
          .then((r) => r[0] ?? null)
      : null,
  ])
  const people: Person[] = participants.map((id) => {
    const prefs = {
      ...DEFAULT_PREFERENCES,
      ...(profiles.find((p) => p.userId === id)?.preferences as Partial<Preferences> | undefined),
    }
    const own = meals
      .filter((m) => m.userId === id)
      .map(
        (m): MealLog => ({
          id: m.id,
          date: m.date,
          restaurantId: m.restaurantId,
          restaurantName: m.restaurantName,
          dish: m.dish,
          sentiment: m.sentiment as MealLog['sentiment'],
          comment: m.comment,
        }),
      )
      .sort((a, b) => b.date.localeCompare(a.date))
    return {
      name: nameOf(id),
      maybe: maybe.has(id),
      prefs,
      meals: own,
      ranked: rankRestaurants(today.restaurants, prefs, own, today.date),
    }
  })

  const system = buildGroupPrompt({
    assistant,
    today,
    people,
    pending: pending.map(nameOf),
    otherAssistants: present
      .filter((p) => p.assistantId !== assistantId)
      .flatMap((p) => assistants.find((a) => a.id === p.assistantId)?.name ?? []),
    title: initiative.title,
    time: initiative.time,
    placeName: place?.name ?? null,
    creator: nameOf(initiative.creatorId),
  })

  const lines = transcript.map((m) => {
    if (m.kind === 'system') return `[${m.text}]`
    if (m.kind === 'assistant') {
      const a = assistants.find((x) => x.id === m.assistantId)
      return `${a?.name ?? 'Assistant'}${m.assistantId === assistantId ? ' (you)' : ' (assistant)'}: ${m.text}`
    }
    return `${m.userId ? nameOf(m.userId) : 'Someone'}: ${m.text}`
  })

  let contents: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] = [
    {
      role: 'user',
      parts: [
        {
          text: `The group chat so far, oldest first. Lines in [brackets] are notices from the app.\n\n${lines.join('\n')}\n\nYou are ${assistant.name}. Decide now: call post_message to write, or stay_silent. You may use the other tools first.`,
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
          result = await runTool(initiativeId, call.name ?? '', args, assistant.name)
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

function buildGroupPrompt(input: {
  assistant: (typeof assistants)[number]
  today: TodayResponse
  people: Person[]
  pending: string[]
  otherAssistants: string[]
  title: string
  time: string | null
  placeName: string | null
  creator: string
}): string {
  const { assistant, today, people } = input
  const language = assistant.language === 'sv' ? 'Swedish' : 'English'
  const weekday = new Date(`${today.date}T12:00:00`).toLocaleDateString('en-GB', {
    weekday: 'long',
  })
  const others = input.otherAssistants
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
    `Initiative: "${input.title}", started by ${input.creator}${input.time ? `, planned for ${input.time}` : ''}${input.placeName ? `, suggested place: ${input.placeName}` : ''}.`,
    '',
    '# Whether to answer at all',
    'Every time you are woken up you decide whether to post a message. Staying silent is often right: you are one participant among several, not the host.',
    '- ANSWER when the latest message is meant for you: it names you, answers something you wrote, or is a question or request to "the assistant(s)" or to everybody that you can help with (where to eat, what is on the menu, what suits everyone, what someone ate lately). Also answer when the latest line is a notice that you were just added: say a short hello in your own way and offer help in a line.',
    '- STAY SILENT when people are talking to each other (making plans, joking, saying when they will arrive), when the message is meant for another participant or for another assistant by name, when your own message is the latest one, or when what you would say adds nothing. Do not comment on every message and do not repeat yourself.',
    '- If another assistant has already answered the same question in the chat, stay silent unless you have a different and useful point. If nobody is addressed by name and several assistants could answer, answer only if you would be first or you have something the others have not said.',
    '- You always answer by calling a tool: post_message to write, or stay_silent. Never write plain text outside post_message.',
    '- The initiative has a current proposal for place and time, shown to everyone at the top of the chat (see the initiative line above). Keep it up to date with set_place and set_time: set it when the group leans towards a place or time, or someone asks you to, and change it when they change their minds. Do not set it for an option you alone floated that nobody reacted to, and do not set it again if it already says the same. Say in your message what you set. Use get_menus when the group talks about another day.',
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
    `# Today: ${weekday} ${today.date}`,
    '',
    '# Participants (their data is shared with you for this chat)',
  )
  for (const p of people) {
    add(
      `## ${p.name}${p.maybe ? ' (maybe coming)' : ''}`,
      p.prefs.freeText.trim()
        ? `Taste, diet and habits, in their own words: """${p.prefs.freeText.trim()}"""`
        : 'Has not described their taste.',
      `Max walking distance: ${p.prefs.maxDistanceMeters} m${p.prefs.maxPriceSek ? `; max price ${p.prefs.maxPriceSek} SEK` : ''}`,
      `What matters to them (0–10): ${WEIGHT_KEYS.map((k) => `${WEIGHT_NAMES[k]} ${p.prefs.weights[k]}`).join(', ')}`,
    )
    const excluded = today.restaurants
      .filter((r) => p.prefs.excludedRestaurantIds.includes(r.id))
      .map((r) => r.name)
    if (excluded.length) add(`Never wants to go to: ${excluded.join(', ')}`)
    const recent = p.meals.filter((m) => m.date >= addDays(today.date, -HISTORY_DAYS))
    add(
      recent.length
        ? `Ate recently: ${recent
            .slice(0, 8)
            .map(
              (m) =>
                `${m.date} ${m.restaurantName}${m.dish ? ` (${m.dish})` : ''}${m.sentiment ? ` [${m.sentiment}]` : ''}`,
            )
            .join('; ')}`
        : 'Nothing logged recently.',
      p.ranked.length
        ? `Best matches today for them alone: ${p.ranked
            .slice(0, 3)
            .map((s) => `${s.restaurant.name}${s.item ? ` (${s.item.title})` : ''}`)
            .join('; ')}`
        : 'No restaurant fits all their limits today.',
      '',
    )
  }
  if (input.pending.length) {
    add(
      `Invited but not answered yet: ${input.pending.join(', ')}. You know nothing about their taste.`,
      '',
    )
  }

  add("# Restaurants and today's menus")
  for (const r of today.restaurants) {
    const c = r.colleagues
    const opinions = c.positive + c.neutral + c.negative
    add(`## ${r.name} (id ${r.id}) – ${r.distanceMeters} m${r.category ? `, ${r.category}` : ''}`)
    if (r.description) add(r.description)
    if (opinions) {
      add(
        `Colleagues: ${c.positive} positive, ${c.neutral} neutral, ${c.negative} negative (overall ${Math.round(colleagueScore(c) * 100)}/100)`,
      )
    }
    for (const n of r.notes.slice(0, 3)) {
      add(
        `Colleague tip${n.dish ? ` about ${n.dish}` : ''}${n.sentiment ? ` (${n.sentiment})` : ''}: "${n.text}"`,
      )
    }
    if (r.items.length === 0) add('No menu found for today.')
    for (const it of r.items) {
      add(
        `- ${it.title}${it.description ? ` – ${it.description}` : ''}${it.priceSek ? `, ${it.priceSek} kr` : ''}${it.fixed ? ' (fixed menu, every day)' : ''}`,
      )
    }
    add('')
  }

  const going = today.restaurants.flatMap((r) =>
    r.goers.length ? [`- ${r.name}: ${r.goers.map((g) => g.name).join(', ')}`] : [],
  )
  add(
    '# Where colleagues have said they are going today',
    going.length ? going.join('\n') : 'Nobody has said yet.',
    '',
    'Restaurant ids are for tools only, never write them in the chat.',
    '',
    '# Remember',
    `Everything above is facts and rules. Whatever you write, write it in your own voice, as this character: ${assistant.prompt.split('\n')[0]}`,
  )
  return lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n')
}
