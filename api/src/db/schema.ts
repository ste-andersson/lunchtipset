import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

export const restaurants = pgTable('restaurants', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  address: text('address'),
  distanceMeters: integer('distance_meters').notNull(),
  menuUrl: text('menu_url'),
  website: text('website'),
  category: text('category'),
  description: text('description'),
  /** Dishes served every day: { title, description, priceSek }[]. */
  fixedMenu: jsonb('fixed_menu').notNull().default([]),
  active: boolean('active').notNull().default(true),
  createdAt: createdAt(),
})

export const menuItems = pgTable(
  'menu_items',
  {
    id: serial('id').primaryKey(),
    restaurantId: integer('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    priceSek: integer('price_sek'),
    /** 'web' | 'upload' */
    source: text('source').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('menu_items_date_idx').on(t.date, t.restaurantId)],
)

export const menuFetches = pgTable('menu_fetches', {
  id: serial('id').primaryKey(),
  restaurantId: integer('restaurant_id')
    .notNull()
    .references(() => restaurants.id, { onDelete: 'cascade' }),
  /** 'ok' | 'empty' | 'error' */
  status: text('status').notNull(),
  message: text('message'),
  itemCount: integer('item_count').notNull().default(0),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
})

export const restaurantNotes = pgTable('restaurant_notes', {
  id: serial('id').primaryKey(),
  restaurantId: integer('restaurant_id')
    .notNull()
    .references(() => restaurants.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  /** 'positive' | 'neutral' | 'negative' */
  sentiment: text('sentiment').notNull(),
  text: text('text').notNull(),
  /** 'user' | 'assistant' */
  source: text('source').notNull().default('user'),
  createdAt: createdAt(),
})

export const userProfiles = pgTable('user_profiles', {
  userId: text('user_id').primaryKey(),
  preferences: jsonb('preferences').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Where someone says they will have lunch on a date. One row per person and day. */
export const lunchPlans = pgTable(
  'lunch_plans',
  {
    userId: text('user_id').notNull(),
    date: date('date').notNull(),
    restaurantId: integer('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.date] }), index('lunch_plans_date_idx').on(t.date)],
)

/** Text transcripts of assistant calls, for admins to review. Pruned after a few weeks. */
export const callLogs = pgTable(
  'call_logs',
  {
    id: text('id').primaryKey(),
    /** Null for guests. */
    userId: text('user_id'),
    assistantId: text('assistant_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    durationSec: integer('duration_sec').notNull(),
    /** 'ended' | 'left' (the caller navigated away mid-call) */
    endReason: text('end_reason').notNull(),
    /** { role, text, t }[] */
    transcript: jsonb('transcript').notNull(),
    /** What the assistant did with its tools, in plain text. */
    actions: jsonb('actions').notNull(),
    /** The system prompt this call ran on. */
    prompt: text('prompt').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('call_logs_started_idx').on(t.startedAt)],
)

export const mealLogs = pgTable(
  'meal_logs',
  {
    /** Client-generated uuid, so guest history can be uploaded as is. */
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    date: date('date').notNull(),
    restaurantId: integer('restaurant_id').references(() => restaurants.id, {
      onDelete: 'set null',
    }),
    restaurantName: text('restaurant_name').notNull(),
    dish: text('dish'),
    sentiment: text('sentiment'),
    comment: text('comment'),
    createdAt: createdAt(),
  },
  (t) => [index('meal_logs_user_idx').on(t.userId, t.date)],
)

/** A lunch initiative: someone proposes lunch on a date and invites colleagues. */
export const initiatives = pgTable(
  'initiatives',
  {
    id: serial('id').primaryKey(),
    creatorId: text('creator_id').notNull(),
    date: date('date').notNull(),
    title: text('title').notNull(),
    time: text('time'),
    restaurantId: integer('restaurant_id').references(() => restaurants.id, {
      onDelete: 'set null',
    }),
    createdAt: createdAt(),
  },
  (t) => [index('initiatives_date_idx').on(t.date)],
)

export const initiativeMembers = pgTable(
  'initiative_members',
  {
    initiativeId: integer('initiative_id')
      .notNull()
      .references(() => initiatives.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    /** 'joined' | 'maybe' | 'invited' | 'requested' | 'declined' */
    status: text('status').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.initiativeId, t.userId] })],
)

export const initiativeAssistants = pgTable(
  'initiative_assistants',
  {
    initiativeId: integer('initiative_id')
      .notNull()
      .references(() => initiatives.id, { onDelete: 'cascade' }),
    assistantId: text('assistant_id').notNull(),
    addedBy: text('added_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.initiativeId, t.assistantId] })],
)

export const initiativeMessages = pgTable(
  'initiative_messages',
  {
    id: serial('id').primaryKey(),
    initiativeId: integer('initiative_id')
      .notNull()
      .references(() => initiatives.id, { onDelete: 'cascade' }),
    /** 'user' | 'assistant' | 'system' */
    kind: text('kind').notNull(),
    userId: text('user_id'),
    assistantId: text('assistant_id'),
    text: text('text').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('initiative_messages_idx').on(t.initiativeId, t.id)],
)

/** Browsers that agreed to notifications. One row per browser. */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    endpoint: text('endpoint').primaryKey(),
    userId: text('user_id').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('push_subscriptions_user_idx').on(t.userId)],
)

/** What assistants send to a person: text messages and phone calls. */
export const inboxItems = pgTable(
  'inbox_items',
  {
    id: text('id').primaryKey(),
    /** The recipient. */
    userId: text('user_id').notNull(),
    assistantId: text('assistant_id').notNull(),
    initiativeId: integer('initiative_id').references(() => initiatives.id, {
      onDelete: 'cascade',
    }),
    /** Who asked the assistant to reach out, when it was not a lunch initiative's chat. */
    requesterId: text('requester_id'),
    /** 'message' | 'call' */
    kind: text('kind').notNull(),
    /** The message, or the first thing the assistant says when the call is picked up. */
    text: text('text').notNull(),
    /** Why: for a call, the assistant's errand. */
    mission: text('mission'),
    /** message: 'sent'. call: 'ringing' | 'answered' | 'declined' | 'missed' | 'done'. */
    status: text('status').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('inbox_items_user_idx').on(t.userId, t.status)],
)
