import type { ChatContent, InboxMessage } from '@lunch/shared'

/**
 * A conversation with an assistant is kept on this device, like the thread in a phone's
 * messages app. Messages an assistant sends on its own (from a lunch initiative) are
 * added to the same thread, so you can answer them and the assistant knows what it wrote.
 */
export interface Item {
  id: string
  /** note = something the assistant changed for you, shown as a small grey line */
  role: 'user' | 'agent' | 'note'
  text: string
  at: number
  failed?: boolean
}

export interface Thread {
  items: Item[]
  /** What the model sees, including tool calls; the display items are derived from it. */
  contents: ChatContent[]
  /** Messages the assistant sent that have not been opened yet. */
  unread?: number
}

export const MAX_ITEMS = 80
const MAX_CONTENTS = 40
const CHANGED = 'lunchlinjen-chat-changed'

const storageKey = (assistantId: string) => `lunchlinjen-chat:${assistantId}`

export function loadThread(assistantId: string): Thread {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey(assistantId)) ?? 'null')
    if (Array.isArray(parsed?.items) && Array.isArray(parsed?.contents)) return parsed as Thread
  } catch {
    // Storage blocked or corrupt: start a fresh thread.
  }
  return { items: [], contents: [] }
}

export function saveThread(assistantId: string, thread: Thread) {
  try {
    localStorage.setItem(storageKey(assistantId), JSON.stringify(thread))
  } catch {
    // Private mode or full storage: the thread just won't survive a reload.
  }
  window.dispatchEvent(new Event(CHANGED))
}

/** Drops the oldest turns, but never starts in the middle of a tool call. */
export function trimContents(contents: ChatContent[]): ChatContent[] {
  let start = Math.max(0, contents.length - MAX_CONTENTS)
  while (
    start < contents.length &&
    !(contents[start]?.role === 'user' && contents[start]?.parts.some((p) => 'text' in p))
  ) {
    start++
  }
  return contents.slice(start)
}

/** Adds a message the assistant sent. Returns false if it was already there. */
export function appendIncoming(assistantId: string, assistantName: string, m: InboxMessage) {
  const thread = loadThread(assistantId)
  const id = `inbox:${m.id}`
  if (thread.items.some((i) => i.id === id)) return false
  const from = m.context ?? 'a lunch initiative'
  saveThread(assistantId, {
    items: [
      ...thread.items,
      { id, role: 'agent', text: m.text, at: Date.parse(m.createdAt) || Date.now() } satisfies Item,
    ].slice(-MAX_ITEMS),
    contents: trimContents([
      ...thread.contents,
      {
        role: 'user',
        parts: [
          {
            text: `[App note: ${assistantName} has just sent the user the next message on its own, from ${from}. The user has not written anything yet; if they answer, they are answering this message.]`,
          },
        ],
      },
      { role: 'model', parts: [{ text: m.text }] },
    ]),
    unread: (thread.unread ?? 0) + 1,
  })
  return true
}

export function unreadFor(assistantId: string): number {
  return loadThread(assistantId).unread ?? 0
}

/** Re-renders when any thread changes, in this tab or another. */
export function subscribeChats(listener: () => void) {
  window.addEventListener(CHANGED, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(CHANGED, listener)
    window.removeEventListener('storage', listener)
  }
}
