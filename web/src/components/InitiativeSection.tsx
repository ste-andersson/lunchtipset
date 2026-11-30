import { type Initiative, isoDate } from '@lunch/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { useAppAuth } from '../auth.tsx'
import { useApi, useAssistants, useInitiatives, useRestaurants } from '../data.ts'
import { Avatar } from '../pages/RingPage.tsx'
import { AuthorAvatar, Sheet } from './ui.tsx'

/** Answers an initiative as yourself and refreshes everything that shows it. */
export function useInitiativeAnswer() {
  const api = useApi()
  const qc = useQueryClient()
  return async (id: number, status: 'joined' | 'maybe' | 'declined') => {
    await api.initiatives.answer(id, status)
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['initiatives'] }),
      qc.invalidateQueries({ queryKey: ['initiative', id] }),
    ])
  }
}

/** Join / maybe / decline for someone invited, or a request to join for everyone else. */
export function ResponseButtons({ initiative: i }: { initiative: Initiative }) {
  const { t } = useTranslation()
  const answer = useInitiativeAnswer()
  const [busy, setBusy] = useState(false)
  if (i.isCreator) return null
  const go = async (status: 'joined' | 'maybe' | 'declined') => {
    setBusy(true)
    try {
      await answer(i.id, status)
    } finally {
      setBusy(false)
    }
  }
  const btn = (status: 'joined' | 'maybe' | 'declined', label: string, ghost = true) => (
    <button
      key={status}
      type="button"
      className={`btn btn--small ${ghost ? 'btn--ghost' : ''}`}
      disabled={busy}
      onClick={() => go(status)}
    >
      {label}
    </button>
  )

  if (i.myStatus === null || i.myStatus === 'declined') {
    return (
      <div className="initiative__actions">{btn('joined', t('initiative.askToJoin'), false)}</div>
    )
  }
  if (i.myStatus === 'requested') {
    return (
      <div className="initiative__actions">
        <span className="initiative__state">{t('initiative.requested')}</span>
        {btn('declined', t('initiative.withdraw'))}
      </div>
    )
  }
  return (
    <div className="initiative__actions">
      {i.myStatus === 'joined' ? (
        <span className="initiative__state">{t('initiative.youAreIn')}</span>
      ) : (
        btn('joined', t('initiative.join'), false)
      )}
      {i.myStatus !== 'maybe' && btn('maybe', t('initiative.maybe'))}
      {btn('declined', t('initiative.decline'))}
    </div>
  )
}

/** The people in an initiative: faces, fainter while they are only invited or undecided. */
export function Faces({ initiative: i }: { initiative: Initiative }) {
  return (
    <span className="initiative__faces">
      {i.members
        .filter((m) => m.status !== 'declined' && m.status !== 'requested')
        .map((m) => (
          <span key={m.userId} className={`initiative__face is-${m.status}`}>
            <AuthorAvatar author={m} />
          </span>
        ))}
    </span>
  )
}

export function InitiativeSummary({ initiative: i }: { initiative: Initiative }) {
  const { t } = useTranslation()
  const going = i.members.filter((m) => m.status === 'joined').length
  return (
    <>
      <h3 className="initiative__title">{i.title}</h3>
      {i.creator && (
        <p className="initiative__by">
          {t('initiative.by', { name: i.creator.name.split(' ')[0] })}
        </p>
      )}
      <p className="initiative__plan">
        <span>
          <span className="gchat__plan-label">{t('initiative.planPlace')}</span>{' '}
          {i.restaurant ? (
            <strong>{i.restaurant.name}</strong>
          ) : (
            <span className="muted">{t('initiative.planNone')}</span>
          )}
        </span>
        <span>
          <span className="gchat__plan-label">{t('initiative.planTime')}</span>{' '}
          {i.time ? (
            <strong>{i.time}</strong>
          ) : (
            <span className="muted">{t('initiative.planNone')}</span>
          )}
        </span>
      </p>
      <div className="initiative__who">
        <Faces initiative={i} />
        <span className="going__label">{t('initiative.people', { count: going })}</span>
      </div>
    </>
  )
}

/** "Lunchinitiativ" on the Today page: what colleagues have started, and a button to start one. */
export function InitiativeSection({ date }: { date: string }) {
  const { t } = useTranslation()
  const auth = useAppAuth()
  const initiatives = useInitiatives(date)
  const [creating, setCreating] = useState(false)

  if (!auth.userId) return null
  const list = initiatives.data ?? []

  return (
    <section className="stack">
      <h2 className="menu-heading">{t('initiative.heading')}</h2>
      {list.map((i) => (
        <article key={i.id} className="menu-card initiative">
          <div className="initiative__main">
            <InitiativeSummary initiative={i} />
            <ResponseButtons initiative={i} />
          </div>
          <Link className="btn initiative__open" to={`/initiativ/${i.id}`}>
            {t('initiative.open')}
          </Link>
        </article>
      ))}
      <button type="button" className="btn btn--ghost" onClick={() => setCreating(true)}>
        {t('initiative.start')}
      </button>
      <Sheet open={creating} onClose={() => setCreating(false)} title={t('initiative.startTitle')}>
        <CreateForm date={date} onDone={() => setCreating(false)} />
      </Sheet>
    </section>
  )
}

function CreateForm({ date, onDone }: { date: string; onDone: () => void }) {
  const { t } = useTranslation()
  const api = useApi()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const restaurants = useRestaurants()
  const assistants = useAssistants()
  const people = useQuery({
    queryKey: ['initiative-people'],
    queryFn: api.initiatives.people,
    staleTime: 60_000,
  })
  const [title, setTitle] = useState(t('initiative.titleDefault'))
  const [time, setTime] = useState('')
  const [restaurantId, setRestaurantId] = useState('')
  const [invite, setInvite] = useState<string[]>([])
  const [assistantIds, setAssistantIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const toggle = (list: string[], set: (v: string[]) => void, id: string) =>
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setFailed(false)
    try {
      const created = await api.initiatives.create({
        date: date || isoDate(),
        title: title.trim() || t('initiative.titleDefault'),
        time: time.trim() || null,
        restaurantId: restaurantId ? Number(restaurantId) : null,
        invite,
        assistantIds,
      })
      await qc.invalidateQueries({ queryKey: ['initiatives'] })
      onDone()
      navigate(`/initiativ/${created.id}`)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="form" onSubmit={submit}>
      <p className="muted">{t('initiative.intro')}</p>
      <label className="field">
        <span>{t('initiative.titleLabel')}</span>
        <input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} required />
      </label>
      <label className="field">
        <span>{t('initiative.timeLabel')}</span>
        <input
          value={time}
          maxLength={30}
          placeholder={t('initiative.timePlaceholder')}
          onChange={(e) => setTime(e.target.value)}
        />
      </label>
      <label className="field">
        <span>{t('initiative.placeLabel')}</span>
        <select value={restaurantId} onChange={(e) => setRestaurantId(e.target.value)}>
          <option value="">{t('initiative.noPlace')}</option>
          {restaurants.data?.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <div className="field">
        <span>{t('initiative.peopleLabel')}</span>
        {people.data?.length ? (
          <div className="chips">
            {people.data.map((p) => (
              <button
                key={p.userId}
                type="button"
                aria-pressed={invite.includes(p.userId)}
                className={`chip ${invite.includes(p.userId) ? 'chip--on chip--like' : ''}`}
                onClick={() => toggle(invite, setInvite, p.userId)}
              >
                {p.name}
              </button>
            ))}
          </div>
        ) : (
          <p className="muted">{t('initiative.noPeople')}</p>
        )}
      </div>
      <div className="field">
        <span>{t('initiative.assistantsLabel')}</span>
        <p className="muted">{t('initiative.assistantsHint')}</p>
        <div className="chips">
          {assistants.data?.map((a) => (
            <button
              key={a.id}
              type="button"
              aria-pressed={assistantIds.includes(a.id)}
              className={`chip initiative__assistant ${assistantIds.includes(a.id) ? 'chip--on chip--like' : ''}`}
              onClick={() => toggle(assistantIds, setAssistantIds, a.id)}
            >
              <Avatar assistant={a} />
              {a.name.split(' ')[0]}
            </button>
          ))}
        </div>
      </div>
      {failed && <p className="muted">{t('common.loadError')}</p>}
      <div className="form__actions">
        <button type="button" className="btn btn--ghost" onClick={onDone}>
          {t('common.cancel')}
        </button>
        <button type="submit" className="btn" disabled={busy || !title.trim()}>
          {t('initiative.create')}
        </button>
      </div>
    </form>
  )
}
