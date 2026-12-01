import { eq } from 'drizzle-orm'
import * as webpush from 'web-push'
import { db } from './db/index.ts'
import { pushSubscriptions } from './db/schema.ts'
import { env } from './env.ts'

export const pushEnabled = !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY)
if (pushEnabled) {
  webpush.setVapidDetails(
    env.VAPID_SUBJECT,
    env.VAPID_PUBLIC_KEY as string,
    env.VAPID_PRIVATE_KEY as string,
  )
} else {
  console.warn('VAPID keys are not set: notifications are disabled')
}

export interface PushPayload {
  title: string
  body: string
  /** Where tapping the notification leads. */
  url: string
  /** A newer notification with the same tag replaces the older one. */
  tag?: string
  kind?: 'call' | 'message' | 'invite'
}

/**
 * Notifies every browser a user has allowed. Never throws: a failed notification must not
 * fail whatever caused it. Subscriptions the push service says are gone are removed.
 */
export async function notify(userIds: string[], payload: PushPayload) {
  if (!pushEnabled || userIds.length === 0) return
  const call = payload.kind === 'call'
  try {
    const all = await db.select().from(pushSubscriptions)
    const wanted = new Set(userIds)
    await Promise.all(
      all
        .filter((s) => wanted.has(s.userId))
        .map(async (s) => {
          try {
            await webpush.sendNotification(
              { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
              JSON.stringify(payload),
              // A ringing phone is worthless a minute later; everything else can wait a day.
              { TTL: call ? 60 : 24 * 3600, urgency: call ? 'high' : 'normal' },
            )
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode
            if (status === 404 || status === 410) {
              await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, s.endpoint))
            } else {
              console.warn('Push failed', status ?? (err instanceof Error ? err.message : err))
            }
          }
        }),
    )
  } catch (err) {
    console.warn('Push failed', err instanceof Error ? err.message : err)
  }
}
