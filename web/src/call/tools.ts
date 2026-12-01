import {
  isoDate,
  type MealLog,
  type MenuItem,
  type Preferences,
  SENTIMENTS,
  type Sentiment,
  type TodayResponse,
  type TodayRestaurant,
  WEIGHT_KEYS,
  WEIGHT_MAX,
  type WeightKey,
} from '@lunch/shared'
import type { Api } from '../api.ts'
import { newId } from '../data.ts'

/**
 * Client tools the ElevenLabs agent can call during a call. They run in the
 * browser so they work for guests too (preferences and meals live in IndexedDB).
 * Names and parameters must match api/src/voice/toolDefinitions.ts, which is
 * what gets registered on the agents.
 */
export interface ToolContext {
  api: Api
  isSignedIn: boolean
  today: TodayResponse
  updatePrefs: (patch: (p: Preferences) => Partial<Preferences>) => Promise<unknown>
  saveMeal: (m: MealLog) => Promise<unknown>
  /** Shown to the user after the call as "what changed". */
  report: (text: string) => void
  /** Called after the assistant changed a menu, so the app can refetch. */
  onMenuChanged: () => void
  /** Choose (or clear, with null) where the caller will have lunch on a date. */
  choosePlan: (date: string, restaurantId: number | null) => Promise<unknown>
  /** The assistant being talked to, so what it sends on the caller's behalf comes from it. */
  assistantId: string
}

type Params = Record<string, unknown>

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown) => {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}
const oneOf = <T extends string>(list: readonly T[], v: unknown) =>
  list.includes(v as T) ? (v as T) : undefined

export function createLunchTools(get: () => ToolContext) {
  const findRestaurant = (p: Params) => {
    const { today } = get()
    const id = num(p.restaurant_id)
    const name = str(p.restaurant_name)?.toLowerCase()
    return (
      today.restaurants.find((r) => r.id === id) ??
      (name ? today.restaurants.find((r) => r.name.toLowerCase().includes(name)) : undefined)
    )
  }

  // Menus edited during this call. The query refetch is async, so several
  // add/remove calls in a row must build on these rather than on ctx.today.
  const editedMenus = new Map<number, MenuItem[]>()
  // Fixed-menu dishes are kept apart and never copied into a day's menu.
  const menuOf = (r: TodayRestaurant) => editedMenus.get(r.id) ?? r.items.filter((i) => !i.fixed)

  /** Saves the whole day's menu as a user upload; that version wins over the scraped one. */
  async function saveMenu(ctx: ToolContext, r: TodayRestaurant, items: MenuItem[]) {
    await ctx.api.publishMenu(r.id, [{ date: ctx.today.date, items }])
    editedMenus.set(r.id, items)
    ctx.onMenuChanged()
  }

  const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

  return {
    get_menus: async (p: Params) => {
      const ctx = get()
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(p.date ?? ''))
        ? String(p.date)
        : ctx.today.date
      const day = await ctx.api.today(date)
      const lines = [
        `Menus for ${day.date}. Check every dish against the caller's diet before suggesting it.`,
      ]
      for (const r of day.restaurants) {
        lines.push(`## ${r.name} (id ${r.id})`)
        const dishes = r.items.filter((i) => !i.fixed)
        if (dishes.length === 0) lines.push('No menu found for that day.')
        for (const i of dishes) {
          lines.push(
            `- ${i.title}${i.description ? ` – ${i.description}` : ''}${i.priceSek ? `, ${i.priceSek} kr` : ''}`,
          )
        }
      }
      return lines.join('\n')
    },

    add_dish: async (p: Params) => {
      const ctx = get()
      if (!ctx.isSignedIn) return 'Failed: the caller must sign in in the app to change menus.'
      const r = findRestaurant(p)
      const title = str(p.title)
      if (!r || !title) return 'Need restaurant_id and title.'
      const price = num(p.price_sek)
      const dish: MenuItem = {
        title,
        description: str(p.description) ?? null,
        priceSek: price != null && price > 0 ? Math.round(price) : null,
      }
      const current = menuOf(r)
      const existing = current.find((i) => sameTitle(i.title, title))
      const items = existing ? current.map((i) => (i === existing ? dish : i)) : [...current, dish]
      await saveMenu(ctx, r, items)
      ctx.report(`Menu ${r.name}: + ${title}`)
      return `${existing ? 'Updated' : 'Added'} "${title}" on today's menu at ${r.name}.`
    },

    remove_dish: async (p: Params) => {
      const ctx = get()
      if (!ctx.isSignedIn) return 'Failed: the caller must sign in in the app to change menus.'
      const r = findRestaurant(p)
      const title = str(p.title)
      if (!r || !title) return 'Need restaurant_id and title.'
      const current = menuOf(r)
      const items = current.filter((i) => !sameTitle(i.title, title))
      if (items.length === current.length) {
        return `No dish called "${title}" at ${r.name}. Current dishes: ${current.map((i) => i.title).join('; ') || 'none'}`
      }
      // An empty upload would let the scraped menu show again, so keep at least one dish.
      if (items.length === 0) {
        return 'Cannot remove the last dish. Add the correct dish first, then remove this one.'
      }
      await saveMenu(ctx, r, items)
      ctx.report(`Menu ${r.name}: − ${title}`)
      return `Removed "${title}" from today's menu at ${r.name}.`
    },

    update_preferences: async (p: Params) => {
      const ctx = get()
      const freeText = str(p.free_text)
      const maxDistance = num(p.max_distance_meters)
      const maxPrice = num(p.max_price_sek)
      const changes: string[] = []

      await ctx.updatePrefs(() => {
        const patch: Partial<Preferences> = {}
        if (freeText) {
          patch.freeText = freeText.slice(0, 2000)
          changes.push(`description: "${patch.freeText}"`)
        }
        if (maxDistance != null) {
          patch.maxDistanceMeters = Math.round(Math.max(50, Math.min(10_000, maxDistance)))
          changes.push(`max distance: ${patch.maxDistanceMeters} m`)
        }
        if (maxPrice != null) {
          patch.maxPriceSek = maxPrice > 0 ? Math.round(maxPrice) : null
          changes.push(`max price: ${patch.maxPriceSek ?? 'none'}`)
        }
        return patch
      })

      if (!changes.length) return 'Nothing to change.'
      ctx.report(`Preferences: ${changes.join('; ')}`)
      return `Saved. ${changes.join('; ')}`
    },

    set_weight: async (p: Params) => {
      const ctx = get()
      const factor = oneOf<WeightKey>(WEIGHT_KEYS, p.factor)
      const value = num(p.value)
      if (!factor || value == null) {
        return `Need factor (${WEIGHT_KEYS.join(', ')}) and value 0-${WEIGHT_MAX}.`
      }
      const v = Math.round(Math.max(0, Math.min(WEIGHT_MAX, value)))
      await ctx.updatePrefs((cur) => ({ weights: { ...cur.weights, [factor]: v } }))
      ctx.report(`Weight ${factor}: ${v}`)
      return `Saved: ${factor} = ${v}`
    },

    exclude_restaurant: async (p: Params) => {
      const ctx = get()
      const r = findRestaurant(p)
      if (!r) return 'Unknown restaurant.'
      const exclude = p.exclude !== false && p.exclude !== 'false'
      await ctx.updatePrefs((cur) => ({
        excludedRestaurantIds: exclude
          ? [...new Set([...cur.excludedRestaurantIds, r.id])]
          : cur.excludedRestaurantIds.filter((id) => id !== r.id),
      }))
      ctx.report(`${exclude ? 'Excluded' : 'Included again'}: ${r.name}`)
      return `${r.name} is now ${exclude ? 'excluded' : 'included again'}.`
    },

    log_meal: async (p: Params) => {
      const ctx = get()
      const r = findRestaurant(p)
      const name = r?.name ?? str(p.restaurant_name)
      if (!name) return 'Need restaurant_id or restaurant_name.'
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(p.date ?? '')) ? String(p.date) : isoDate()
      const dish = str(p.dish) ?? null
      await ctx.saveMeal({
        id: newId(),
        date,
        restaurantId: r?.id ?? null,
        restaurantName: name,
        dish,
        sentiment: oneOf<Sentiment>(SENTIMENTS, p.sentiment) ?? null,
        comment: str(p.comment) ?? null,
      })
      ctx.report(`Logged ${date}: ${name}${dish ? `, ${dish}` : ''}`)
      return `Logged ${name} on ${date}.`
    },

    choose_restaurant: async (p: Params) => {
      const ctx = get()
      if (!ctx.isSignedIn)
        return 'Failed: the caller must sign in in the app to choose a restaurant.'
      const r = findRestaurant(p)
      if (!r) return 'Unknown restaurant.'
      const clear = p.clear === true || p.clear === 'true'
      await ctx.choosePlan(ctx.today.date, clear ? null : r.id)
      ctx.report(clear ? `No longer going to ${r.name}` : `Going to ${r.name} today`)
      return clear
        ? `Removed the caller's choice of ${r.name}.`
        : `Saved: the caller is going to ${r.name} today. Colleagues can see it.`
    },

    message_person: async (p: Params) => {
      const ctx = get()
      if (!ctx.isSignedIn) return 'Failed: the caller must sign in in the app to reach colleagues.'
      const personName = str(p.person_name)
      const text = str(p.text)
      if (!personName || !text) return 'Need person_name and text.'
      const r = await ctx.api.reach({
        assistantId: ctx.assistantId,
        kind: 'message',
        personName,
        text,
        reason: str(p.reason),
      })
      if (r.ok) ctx.report(`Message to ${personName}`)
      return r.result
    },

    call_person: async (p: Params) => {
      const ctx = get()
      if (!ctx.isSignedIn) return 'Failed: the caller must sign in in the app to reach colleagues.'
      const personName = str(p.person_name)
      const mission = str(p.mission)
      const opening = str(p.opening)
      if (!personName || !mission || !opening) return 'Need person_name, mission and opening.'
      const r = await ctx.api.reach({
        assistantId: ctx.assistantId,
        kind: 'call',
        personName,
        mission,
        opening,
      })
      if (r.ok) ctx.report(`Calling ${personName}`)
      return r.result
    },

    save_restaurant_note: async (p: Params) => {
      const ctx = get()
      if (!ctx.isSignedIn) return 'Failed: the caller must sign in in the app to leave notes.'
      const r = findRestaurant(p)
      const text = str(p.text)
      const sentiment = oneOf<Sentiment>(SENTIMENTS, p.sentiment) ?? 'neutral'
      if (!r || !text) return 'Need restaurant_id and text.'
      await ctx.api.addNote(r.id, { sentiment, text, source: 'assistant' })
      ctx.report(`Note on ${r.name}: "${text}"`)
      return 'Note saved for colleagues to see.'
    },
  }
}
