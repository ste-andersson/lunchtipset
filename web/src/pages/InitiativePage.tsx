import type { Initiative, InitiativeMessage } from '@lunch/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useParams } from 'react-router'
import { useAppAuth } from '../auth.tsx'
import { ResponseButtons } from '../components/InitiativeSection.tsx'
import { AuthorAvatar, Notice, Sheet, SignInPrompt } from '../components/ui.tsx'
import { useApi, useAssistants, useRestaurants } from '../data.ts'
import { useKeyboardViewport } from '../useKeyboardViewport.ts'
import { Avatar } from './RingPage.tsx'

interface State {
  initiative: Initiative
  messages: InitiativeMessage[]
}

const POLL_MS = 4000
const POLL_THINKING_MS = 1500

export function InitiativePage() {
  const { id } = useParams()
  // Another initiative means a fresh chat.
  return <Screen key={id} id={Number(id)} />
}

function Screen({ id }: { id: number }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const api = useApi()
  const qc = useQueryClient()
  const auth = useAppAuth()
  const assistants = useAssistants()
  const viewport = useKeyboardViewport()
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [info, setInfo] = useState(false)
  const [editing, setEditing] = useState<'place' | 'time' | null>(null)
  const refreshAll = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['initiative', id] }),
      qc.invalidateQueries({ queryKey: ['initiatives'] }),
    ])
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const key = ['initiative', id]

  // Each poll asks only for what is new and adds it to what we already have.
  const chat = useQuery({
    queryKey: key,
    enabled: !!auth.userId,
    retry: false,
    queryFn: async (): Promise<State> => {
      const prev = qc.getQueryData<State>(key)
      const after = prev?.messages.at(-1)?.id ?? 0
      const next = await api.initiatives.get(id, after)
      const seen = new Set(prev?.messages.map((m) => m.id))
      return {
        initiative: next.initiative,
        messages: [...(prev?.messages ?? []), ...next.messages.filter((m) => !seen.has(m.id))],
      }
    },
    refetchInterval: (q) => (q.state.data?.initiative.thinking.length ? POLL_THINKING_MS : POLL_MS),
    refetchIntervalInBackground: false,
  })
  const initiative = chat.data?.initiative
  const messages = chat.data?.messages ?? []
  const thinking = initiative?.thinking ?? []

  // Newest message in view.
  const count = messages.length
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll whenever something is added
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }, [count, thinking.length])

  async function send() {
    const text = draft.trim()
    if (!text || sending || !initiative?.canWrite) return
    setSending(true)
    setDraft('')
    if (inputRef.current) inputRef.current.style.height = 'auto'
    try {
      await api.initiatives.say(id, text)
      await chat.refetch()
    } catch {
      setDraft(text)
    } finally {
      setSending(false)
    }
  }

  if (!auth.userId) {
    return (
      <div className="call">
        <SignInPrompt text={t('initiative.signIn')} />
        <Link to="/" className="btn">
          {t('common.back')}
        </Link>
      </div>
    )
  }
  if (chat.isLoading) return <p className="muted">{t('common.loading')}</p>
  if (!initiative) {
    return (
      <div className="call">
        <Notice tone="warn">{t('initiative.notFound')}</Notice>
        <Link to="/" className="btn">
          {t('common.back')}
        </Link>
      </div>
    )
  }

  const going = initiative.members.filter((m) => m.status === 'joined').length
  const subtitle = [t('initiative.people', { count: going })].filter(Boolean).join(' · ')
  const assistantOf = (assistantId: string | null) =>
    assistants.data?.find((a) => a.id === assistantId)
  const senderKey = (m: InitiativeMessage) => `${m.kind}:${m.userId ?? m.assistantId ?? ''}`

  return (
    <div
      className={`sms ${viewport?.keyboard ? 'sms--keyboard' : ''}`}
      style={viewport ? { height: viewport.height } : undefined}
    >
      <header className="sms__head">
        <button
          type="button"
          className="sms__back"
          onClick={() => navigate('/')}
          aria-label={t('common.back')}
        >
          ‹
        </button>
        <div className="sms__who">
          <span className="sms__title">{initiative.title}</span>
          <span className="sms__sub">{subtitle}</span>
        </div>
        <button
          type="button"
          className="sms__call sms__info"
          onClick={() => setInfo(true)}
          aria-label={t('initiative.info')}
          title={t('initiative.info')}
        >
          ⓘ
        </button>
      </header>

      <div className="gchat__plan" aria-live="polite">
        {(['place', 'time'] as const).map((field) => {
          const value = field === 'place' ? initiative.restaurant?.name : initiative.time
          const label = t(field === 'place' ? 'initiative.planPlace' : 'initiative.planTime')
          const content = value ? (
            <strong>{value}</strong>
          ) : (
            <span className="muted">{t('initiative.planNone')}</span>
          )
          return (
            <p key={field}>
              <span className="gchat__plan-label">{label}</span>{' '}
              {initiative.canWrite ? (
                <button
                  type="button"
                  className="gchat__plan-edit"
                  onClick={() => setEditing(field)}
                >
                  {content}
                </button>
              ) : (
                content
              )}
            </p>
          )
        })}
      </div>

      <div className="sms__list" ref={listRef}>
        {messages.length === 0 && <p className="sms__empty muted">{t('initiative.empty')}</p>}
        {messages.map((m, i) => {
          if (m.kind === 'system') {
            return (
              <p key={m.id} className="sms__note">
                {m.text}
              </p>
            )
          }
          const mine = m.isMe
          const prev = messages[i - 1]
          const next = messages[i + 1]
          const first = !prev || senderKey(prev) !== senderKey(m)
          const last = !next || senderKey(next) !== senderKey(m)
          const assistant = assistantOf(m.assistantId)
          const name = assistant?.name ?? m.author?.name
          return (
            <div key={m.id} className="sms__row">
              {first && !mine && <p className="sms__sender">{name}</p>}
              <div className="gchat__line">
                {!mine && (
                  <span className="gchat__face">
                    {last &&
                      (assistant ? (
                        <Avatar assistant={assistant} />
                      ) : (
                        <AuthorAvatar author={m.author} />
                      ))}
                  </span>
                )}
                <div
                  className={`sms__bubble sms__bubble--${mine ? 'me' : 'them'} ${last ? 'is-last' : ''}`}
                >
                  {m.text}
                </div>
              </div>
            </div>
          )
        })}
        {thinking.map((aid) => {
          const a = assistantOf(aid)
          return (
            <div key={aid} className="sms__row">
              <p className="sms__sender">{a?.name}</p>
              <div className="gchat__line">
                <span className="gchat__face">{a && <Avatar assistant={a} />}</span>
                <div
                  className="sms__bubble sms__bubble--them sms__typing is-last"
                  role="status"
                  aria-label={t('initiative.typing', { name: a?.name })}
                >
                  <span />
                  <span />
                  <span />
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {initiative.myStatus !== 'joined' && !initiative.isCreator && (
        <div className="gchat__answer">
          <p>
            {initiative.myStatus === 'invited'
              ? t('initiative.youAreInvited')
              : initiative.myStatus === 'maybe'
                ? t('initiative.youMaybe')
                : !initiative.canWrite && t('initiative.readOnly')}
          </p>
          <ResponseButtons initiative={initiative} />
        </div>
      )}

      {initiative.canWrite && (
        <form
          className="sms__composer"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <textarea
            ref={inputRef}
            className="sms__input"
            rows={1}
            value={draft}
            placeholder={t('chat.placeholder')}
            enterKeyHint="send"
            onChange={(e) => {
              setDraft(e.target.value)
              e.target.style.height = 'auto'
              e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`
            }}
            onKeyDown={(e) => {
              // Enter sends with a keyboard; on a phone it makes a new line, like Messages.
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                window.matchMedia('(pointer: fine)').matches
              ) {
                e.preventDefault()
                void send()
              }
            }}
          />
          <button
            type="submit"
            className="sms__send"
            disabled={!draft.trim() || sending}
            aria-label={t('chat.send')}
            // Keep the keyboard open when tapping send.
            onPointerDown={(e) => e.preventDefault()}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 3.2 4.7 10.5a1.2 1.2 0 0 0 1.7 1.7l4.4-4.4V20a1.2 1.2 0 0 0 2.4 0V7.8l4.4 4.4a1.2 1.2 0 0 0 1.7-1.7z" />
            </svg>
          </button>
        </form>
      )}

      <Sheet open={editing !== null} onClose={() => setEditing(null)} title={t('initiative.plan')}>
        <PlanForm
          initiative={initiative}
          focus={editing ?? 'place'}
          onSaved={async () => {
            await refreshAll()
            setEditing(null)
          }}
        />
      </Sheet>

      <Sheet open={info} onClose={() => setInfo(false)} title={initiative.title}>
        <InfoPanel
          initiative={initiative}
          onChanged={refreshAll}
          onCancelled={() => {
            setInfo(false)
            void qc.invalidateQueries({ queryKey: ['initiatives'] })
            navigate('/')
          }}
        />
      </Sheet>
    </div>
  )
}

function InfoPanel({
  initiative: i,
  onChanged,
  onCancelled,
}: {
  initiative: Initiative
  onChanged: () => unknown
  onCancelled: () => void
}) {
  const { t } = useTranslation()
  const api = useApi()
  const assistants = useAssistants()
  const people = useQuery({
    queryKey: ['initiative-people'],
    queryFn: api.initiatives.people,
    staleTime: 60_000,
  })
  const [invite, setInvite] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
      await onChanged()
    } finally {
      setBusy(false)
    }
  }

  const inIds = new Set(i.members.map((m) => m.userId))
  const candidates = people.data?.filter((p) => !inIds.has(p.userId)) ?? []

  return (
    <div className="stack">
      {i.canWrite && (
        <section className="stack">
          <h3>{t('initiative.plan')}</h3>
          <PlanForm initiative={i} focus="place" onSaved={onChanged} />
        </section>
      )}

      <section className="stack">
        <h3>{t('initiative.members')}</h3>
        <ul className="initiative__members">
          {i.members.map((m) => (
            <li key={m.userId}>
              <AuthorAvatar author={m} />
              <span className="initiative__name">{m.name}</span>
              <span className="muted">{t(`initiative.status.${m.status}`)}</span>
              {i.isCreator && m.status === 'requested' && (
                <span className="initiative__decide">
                  <button
                    type="button"
                    className="btn btn--small"
                    disabled={busy}
                    onClick={() => run(() => api.initiatives.decide(i.id, m.userId, true))}
                  >
                    {t('initiative.approve')}
                  </button>
                  <button
                    type="button"
                    className="btn btn--small btn--ghost"
                    disabled={busy}
                    onClick={() => run(() => api.initiatives.decide(i.id, m.userId, false))}
                  >
                    {t('initiative.deny')}
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      </section>

      {i.canWrite && candidates.length > 0 && (
        <section className="stack">
          <h3>{t('initiative.inviteMore')}</h3>
          <div className="chips">
            {candidates.map((p) => (
              <button
                key={p.userId}
                type="button"
                aria-pressed={invite.includes(p.userId)}
                className={`chip ${invite.includes(p.userId) ? 'chip--on chip--like' : ''}`}
                onClick={() =>
                  setInvite((v) =>
                    v.includes(p.userId) ? v.filter((x) => x !== p.userId) : [...v, p.userId],
                  )
                }
              >
                {p.name}
              </button>
            ))}
          </div>
          {invite.length > 0 && (
            <button
              type="button"
              className="btn btn--small"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.initiatives.invite(i.id, invite)
                  setInvite([])
                })
              }
            >
              {t('initiative.invite')}
            </button>
          )}
        </section>
      )}

      <section className="stack">
        <h3>{t('initiative.assistants')}</h3>
        <ul className="initiative__members">
          {assistants.data?.map((a) => {
            const present = i.assistantIds.includes(a.id)
            return (
              <li key={a.id}>
                <Avatar assistant={a} />
                <span className="initiative__name">{a.name}</span>
                {i.canWrite && (
                  <button
                    type="button"
                    className={`btn btn--small ${present ? 'btn--ghost' : ''}`}
                    disabled={busy}
                    onClick={() =>
                      run(() =>
                        present
                          ? api.initiatives.removeAssistant(i.id, a.id)
                          : api.initiatives.addAssistant(i.id, a.id),
                      )
                    }
                  >
                    {present ? t('initiative.remove') : t('initiative.add')}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      {i.isCreator && (
        <button
          type="button"
          className="btn btn--danger btn--small"
          disabled={busy}
          onClick={() => {
            if (window.confirm(t('initiative.cancelConfirm'))) {
              void run(async () => {
                await api.initiatives.remove(i.id)
                onCancelled()
              })
            }
          }}
        >
          {t('initiative.cancel')}
        </button>
      )}
    </div>
  )
}

/** Change the current proposal for place and time by hand. */
function PlanForm({
  initiative: i,
  focus,
  onSaved,
}: {
  initiative: Initiative
  /** Which field gets the cursor. */
  focus: 'place' | 'time'
  onSaved: () => unknown
}) {
  const { t } = useTranslation()
  const api = useApi()
  const restaurants = useRestaurants()
  const [busy, setBusy] = useState(false)
  const placeRef = useRef<HTMLSelectElement>(null)
  const timeRef = useRef<HTMLInputElement>(null)
  // Put the cursor where the user tapped. The dialog opens just after this renders.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only on open
  useEffect(() => {
    const timer = setTimeout(() => (focus === 'time' ? timeRef : placeRef).current?.focus(), 50)
    return () => clearTimeout(timer)
  }, [])
  const [restaurantId, setRestaurantId] = useState(i.restaurant ? String(i.restaurant.id) : '')
  const [time, setTime] = useState(i.time ?? '')
  const changed =
    restaurantId !== (i.restaurant ? String(i.restaurant.id) : '') || time.trim() !== (i.time ?? '')

  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault()
        setBusy(true)
        api.initiatives
          .setPlan(i.id, {
            restaurantId: restaurantId ? Number(restaurantId) : null,
            time: time.trim() || null,
          })
          .then(onSaved)
          .finally(() => setBusy(false))
      }}
    >
      <label className="field">
        <span>{t('initiative.placeLabel')}</span>
        <select
          ref={placeRef}
          value={restaurantId}
          onChange={(e) => setRestaurantId(e.target.value)}
        >
          <option value="">{t('initiative.noPlace')}</option>
          {restaurants.data?.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>{t('initiative.timeLabel')}</span>
        <input
          ref={timeRef}
          value={time}
          maxLength={30}
          placeholder={t('initiative.timePlaceholder')}
          onChange={(e) => setTime(e.target.value)}
        />
      </label>
      <div className="form__actions">
        <button type="submit" className="btn btn--small" disabled={busy || !changed}>
          {t('common.save')}
        </button>
      </div>
    </form>
  )
}
