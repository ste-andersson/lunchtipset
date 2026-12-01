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
import { buildToday } from '../routes/public.ts'
import { authors } from '../users.ts'

const HISTORY_DAYS = 21
const TRANSCRIPT_MESSAGES = 40

const WEIGHT_NAMES: Record<(typeof WEIGHT_KEYS)[number], string> = {
  distance: 'short walk',
  colleagues: "colleagues' opinions",
  restaurantVariety: 'variety in restaurants',
  dishVariety: 'variety in kinds of dishes',
  taste: 'match with their own description of their taste',
  price: 'low price',
}

export interface Person {
  userId: string
  name: string
  maybe: boolean
  prefs: Preferences
  meals: MealLog[]
  ranked: Suggestion[]
}

/** Everything an assistant needs to know about a lunch initiative and the people in it. */
export interface GroupContext {
  initiative: typeof initiatives.$inferSelect
  today: TodayResponse
  /** Joined and undecided people, the creator first. */
  people: Person[]
  /** Invited, no answer yet. */
  pending: { userId: string; name: string }[]
  assistantIds: string[]
  transcript: (typeof initiativeMessages.$inferSelect)[]
  placeName: string | null
  creatorName: string
  nameOf: (userId: string) => string
  /** Who an assistant may message or call, by user id. */
  reachable: Map<string, string>
}

export async function loadGroupContext(initiativeId: number): Promise<GroupContext | null> {
  const [initiative] = await db.select().from(initiatives).where(eq(initiatives.id, initiativeId))
  if (!initiative) return null

  const [members, present, recent] = await Promise.all([
    db.select().from(initiativeMembers).where(eq(initiativeMembers.initiativeId, initiativeId)),
    db
      .select()
      .from(initiativeAssistants)
      .where(eq(initiativeAssistants.initiativeId, initiativeId))
      .orderBy(asc(initiativeAssistants.createdAt)),
    db
      .select()
      .from(initiativeMessages)
      .where(eq(initiativeMessages.initiativeId, initiativeId))
      .orderBy(desc(initiativeMessages.id))
      .limit(TRANSCRIPT_MESSAGES),
  ])
  const transcript = recent.reverse()

  // Everyone taking part, the creator (who has no member row) first.
  const participants = [
    initiative.creatorId,
    ...members.filter((m) => m.status === 'joined' || m.status === 'maybe').map((m) => m.userId),
  ]
  const maybe = new Set(members.filter((m) => m.status === 'maybe').map((m) => m.userId))
  const pendingIds = members.filter((m) => m.status === 'invited').map((m) => m.userId)
  const names = await authors([
    ...participants,
    ...pendingIds,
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
      userId: id,
      name: nameOf(id),
      maybe: maybe.has(id),
      prefs,
      meals: own,
      ranked: rankRestaurants(today.restaurants, prefs, own, today.date),
    }
  })

  return {
    initiative,
    today,
    people,
    pending: pendingIds.map((userId) => ({ userId, name: nameOf(userId) })),
    assistantIds: present.map((p) => p.assistantId),
    transcript,
    placeName: place?.name ?? null,
    creatorName: nameOf(initiative.creatorId),
    nameOf,
    reachable: new Map([
      ...people.map((p): [string, string] => [p.userId, p.name]),
      ...pendingIds.map((id): [string, string] => [id, nameOf(id)]),
    ]),
  }
}

/** The chat as lines of text; `me` marks the reading assistant's own lines. */
export function transcriptLines(ctx: GroupContext, me?: string): string[] {
  return ctx.transcript.map((m) => {
    if (m.kind === 'system') return `[${m.text}]`
    if (m.kind === 'assistant') {
      const a = assistants.find((x) => x.id === m.assistantId)
      return `${a?.name ?? 'Assistant'}${m.assistantId === me ? ' (you)' : ' (assistant)'}: ${m.text}`
    }
    return `${m.userId ? ctx.nameOf(m.userId) : 'Someone'}: ${m.text}`
  })
}

/** Participants with their data, the restaurants and menus, and where people are going. */
export function dataSections(ctx: GroupContext): string[] {
  const { today, people } = ctx
  const lines: string[] = []
  const add = (...l: string[]) => lines.push(...l)

  add('# Participants (their data is shared with you for this chat)')
  for (const p of people) {
    add(
      `## ${p.name}${p.maybe ? ' (maybe coming)' : ''} (user id ${p.userId}, for tools only)`,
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
  if (ctx.pending.length) {
    add(
      `Invited but not answered yet: ${ctx.pending.map((p) => `${p.name} (user id ${p.userId}, for tools only)`).join(', ')}. You know nothing about their taste.`,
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
    'Restaurant ids and user ids are for tools only, never write or say them.',
  )
  return lines
}

/**
 * Everything an assistant brings to a phone call it places: why it calls, the
 * lunch initiative and its chat, and the same data it has in the group chat.
 */
export function callBriefing(ctx: GroupContext, mission: string, calleeName: string): string {
  const i = ctx.initiative
  return [
    '# Your errand: you are the one calling',
    `You have just phoned ${calleeName}, on behalf of the lunch initiative "${i.title}" (started by ${ctx.creatorName}${i.time ? `, planned for ${i.time}` : ''}${ctx.placeName ? `, suggested place: ${ctx.placeName}` : ''}), because someone in its group chat asked you to.`,
    `Your errand: ${mission}`,
    '',
    '# The group chat so far (oldest first; [brackets] are notices from the app)',
    ...transcriptLines(ctx),
    '',
    ...dataSections(ctx),
  ]
    .filter((l, idx, a) => !(l === '' && a[idx - 1] === ''))
    .join('\n')
}
