import type { Assistant } from '@lunch/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router'
import { useAppAuth } from './auth.tsx'
import { startRingtone, stopRingtone } from './call/phoneAudio.ts'
import { appendIncoming, subscribeChats, unreadFor } from './chatStore.ts'
import { Handset } from './components/Handset.tsx'
import { useApi, useAssistants } from './data.ts'
import { Avatar } from './pages/RingPage.tsx'
import { refreshPushSubscription } from './push.ts'

const POLL_MS = 4000
const TOAST_MS = 9000
/** Older messages (fetched on a new device) are added quietly, without a banner. */
const TOAST_FRESH_MS = 2 * 60_000

/** What assistants have sent you, polled while the app is open. */
function useInboxQuery() {
  const api = useApi()
  const { userId } = useAppAuth()
  return useQuery({
    queryKey: ['inbox', userId],
    queryFn: api.inbox,
    enabled: !!userId,
    staleTime: 0,
    refetchInterval: POLL_MS,
    refetchOnWindowFocus: true,
  })
}

/**
 * Lives in the app shell: moves text messages from assistants into your chats with
 * them, shows the phone when one rings, and keeps this browser's notification
 * subscription tied to whoever is signed in.
 */
export function InboxWatcher() {
  const api = useApi()
  const { userId } = useAppAuth()
  const assistants = useAssistants()
  const inbox = useInboxQuery()
  const acked = useRef(new Set<string>())
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const [toast, setToast] = useState<{ assistant: Assistant; text: string } | null>(null)

  // A push that arrives while the app is open is not shown as a notification; the service
  // worker nudges the app instead, so a ringing phone appears at once, not at the next poll.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'push') void qc.invalidateQueries({ queryKey: ['inbox'] })
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [qc])

  useEffect(() => {
    if (userId) void refreshPushSubscription(api).catch(() => {})
  }, [api, userId])

  const messages = inbox.data?.messages
  useEffect(() => {
    if (!messages?.length || !assistants.data) return
    const fresh = messages.filter((m) => !acked.current.has(m.id))
    if (fresh.length === 0) return
    for (const m of fresh) {
      const a = assistants.data.find((x) => x.id === m.assistantId)
      const added = !!a && appendIncoming(a.id, a.name, m)
      const fresh = Date.now() - Date.parse(m.createdAt) < TOAST_FRESH_MS
      if (a && added && fresh && pathname !== `/ring/${a.id}/sms`) {
        setToast({ assistant: a, text: m.text })
      }
      acked.current.add(m.id)
    }
  }, [messages, assistants.data, pathname])

  // The banner goes away by itself.
  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(null), TOAST_MS)
    return () => clearTimeout(id)
  }, [toast])

  return (
    <>
      <IncomingCall />
      {toast && (
        <button
          type="button"
          className="toast"
          onClick={() => {
            navigate(`/ring/${toast.assistant.id}/sms`)
            setToast(null)
          }}
        >
          <Avatar assistant={toast.assistant} />
          <span className="toast__body">
            <strong>{toast.assistant.name}</strong>
            <span>{toast.text}</span>
          </span>
        </button>
      )}
    </>
  )
}

/** Per assistant: how many messages are waiting in your chat with them. */
export function useUnreadChats(): Record<string, number> {
  const assistants = useAssistants()
  const snapshot = useSyncExternalStore(subscribeChats, () =>
    (assistants.data ?? []).map((a) => `${a.id}:${unreadFor(a.id)}`).join(','),
  )
  const out: Record<string, number> = {}
  for (const part of snapshot.split(',')) {
    const [id, n] = part.split(':')
    if (id && Number(n) > 0) out[id] = Number(n)
  }
  return out
}

/** The phone view: shown over everything while an assistant is ringing you. */
function IncomingCall() {
  const { t } = useTranslation()
  const api = useApi()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const assistants = useAssistants()
  const inbox = useInboxQuery()
  const [now, setNow] = useState(Date.now())
  const [hidden, setHidden] = useState<string[]>([])

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  // In a call already, a second one waits (it shows up again when this one ends).
  const inCall = /^\/ring\/[^/]+\/?$/.test(pathname)
  const call = inbox.data?.calls.find(
    (c) => !hidden.includes(c.id) && Date.parse(c.expiresAt) > now,
  )
  const assistant: Assistant | undefined = assistants.data?.find((a) => a.id === call?.assistantId)
  const visible = !!call && !!assistant && !inCall
  const dialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = dialogRef.current
    if (visible && d && !d.open) d.showModal()
  }, [visible])

  useEffect(() => {
    if (!visible) return
    startRingtone()
    return () => stopRingtone()
  }, [visible])

  if (!call || !assistant || !visible) return null

  const answer = () => {
    setHidden((h) => [...h, call.id])
    navigate(`/ring/${assistant.id}?call=${encodeURIComponent(call.id)}`)
  }
  const decline = () => {
    setHidden((h) => [...h, call.id])
    api
      .declineCall(call.id)
      .catch(() => {})
      .finally(() => void qc.invalidateQueries({ queryKey: ['inbox'] }))
  }

  return (
    // A dialog in the browser's top layer, so it covers everything, even other open dialogs.
    <dialog
      ref={dialogRef}
      className="ringing"
      aria-label={t('incoming.title', { name: assistant.name })}
      // It can only be answered or declined, not dismissed with Escape.
      onCancel={(e) => e.preventDefault()}
    >
      <div className="ringing__who">
        <Avatar assistant={assistant} size="xl" />
        <h1>{assistant.name}</h1>
        <p className="ringing__status">{t('incoming.calling')}</p>
      </div>
      <div className="ringing__buttons">
        <div className="ringing__choice">
          <button
            type="button"
            className="ringing__btn ringing__btn--decline"
            onClick={decline}
            aria-label={t('incoming.decline')}
          >
            <Handset hangUp />
          </button>
          <span>{t('incoming.decline')}</span>
        </div>
        <div className="ringing__choice">
          <button
            type="button"
            className="ringing__btn ringing__btn--answer"
            onClick={answer}
            aria-label={t('incoming.answer')}
          >
            <Handset />
          </button>
          <span>{t('incoming.answer')}</span>
        </div>
      </div>
    </dialog>
  )
}
