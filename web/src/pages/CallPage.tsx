import { ConversationProvider, type Language, useConversation } from '@elevenlabs/react'
import { type CallBrief, type CallLine, rankRestaurants } from '@lunch/shared'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { useAppAuth } from '../auth.tsx'
import {
  playClick,
  setPhoneAudioMuted,
  startAmbience,
  startRingback,
  stopAmbience,
  stopRingback,
} from '../call/phoneAudio.ts'
import { buildSystemPrompt } from '../call/prompt.ts'
import { createLunchTools, type ToolContext } from '../call/tools.ts'
import { CaptionsIcon, MicIcon, SpeakerIcon } from '../components/CallIcons.tsx'
import { Handset } from '../components/Handset.tsx'
import { Notice } from '../components/ui.tsx'
import { useApi, useAssistants, useChoosePlan, useTaste, useToday, useUserData } from '../data.ts'
import { Avatar } from './RingPage.tsx'

/** Let it ring a little even when the connection is quick; it's part of the feel. */
const MIN_RING_MS = 2500
/** Pause between the pick-up click and the assistant's first words. */
const ANSWER_DELAY_MS = 500
/** After picking up a call the assistant placed: how long it waits for the first word. */
const SILENT_PICKUP_MS = 6000

type Phase = 'idle' | 'ringing' | 'connected' | 'ended' | 'error'
type Line = CallLine

export function CallPage() {
  return (
    <ConversationProvider>
      <CallScreen />
    </ConversationProvider>
  )
}

function CallScreen() {
  const { t } = useTranslation()
  const { assistantId } = useParams()
  const navigate = useNavigate()
  const api = useApi()
  const qc = useQueryClient()
  const auth = useAppAuth()
  const assistants = useAssistants()
  const today = useToday()
  const user = useUserData()
  const taste = useTaste(today.data?.date, user.prefs.freeText, user.meals)
  const assistant = assistants.data?.find((a) => a.id === assistantId)

  // A call the assistant placed to you: answering it hands over the errand and context.
  const [params] = useSearchParams()
  const incomingId = params.get('call')
  const incomingRef = useRef(incomingId)
  incomingRef.current = incomingId
  const [brief, setBrief] = useState<CallBrief | null>(null)
  const answerStarted = useRef(false)

  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState<string | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: once per call id
  useEffect(() => {
    if (!incomingId || answerStarted.current) return
    answerStarted.current = true
    api
      .answerCall(incomingId)
      .then(setBrief)
      .catch(() => {
        setError(t('call.expired'))
        setPhase('error')
      })
  }, [incomingId])
  const [lines, setLines] = useState<Line[]>([])
  const [captions, setCaptions] = useState(false)
  const [actions, setActions] = useState<string[]>([])
  const [elapsed, setElapsed] = useState(0)
  const [speakerOff, setSpeakerOff] = useState(false)
  const captionsRef = useRef<HTMLDivElement>(null)

  // What gets saved when the call ends. Refs, so the end handlers never see stale state.
  const log = useRef({ startedAt: 0, prompt: '', sent: true })
  const linesRef = useRef<Line[]>([])
  linesRef.current = lines
  const actionsRef = useRef<string[]>([])
  actionsRef.current = actions
  const assistantIdRef = useRef<string | null>(null)
  assistantIdRef.current = assistant?.id ?? null
  const apiRef = useRef(api)
  apiRef.current = api

  /** Saves the transcript once per call, so admins can read it later. Never blocks or throws. */
  const saveLog = (endReason: 'ended' | 'left') => {
    const l = log.current
    if (l.sent || !assistantIdRef.current || linesRef.current.length === 0) return
    l.sent = true
    apiRef.current
      .logCall({
        assistantId: assistantIdRef.current,
        startedAt: new Date(l.startedAt).toISOString(),
        durationSec: Math.round((Date.now() - l.startedAt) / 1000),
        endReason,
        transcript: linesRef.current,
        actions: actionsRef.current,
        prompt: l.prompt,
      })
      .catch((err) => console.warn('Could not save the call log', err))
  }
  const saveLogRef = useRef(saveLog)
  saveLogRef.current = saveLog

  /** Tells the group chat the call is over; the assistant reports back there. Once per call. */
  const finished = useRef(false)
  const finishIncoming = () => {
    if (!incomingRef.current || finished.current || log.current.startedAt === 0) return
    finished.current = true
    apiRef.current
      .finishCall(incomingRef.current, linesRef.current)
      .catch((err) => console.warn('Could not report the call', err))
  }
  const finishIncomingRef = useRef(finishIncoming)
  finishIncomingRef.current = finishIncoming

  const choosePlan = useChoosePlan()

  // Tools read the latest state through this ref, so they never act on stale data.
  const ctxRef = useRef<ToolContext | null>(null)
  if (today.data) {
    ctxRef.current = {
      api,
      isSignedIn: user.isSignedIn,
      today: today.data,
      updatePrefs: user.updatePrefs,
      saveMeal: user.saveMeal,
      report: (text) => setActions((a) => [...a, text]),
      onMenuChanged: () => void qc.invalidateQueries({ queryKey: ['today'] }),
      choosePlan,
      assistantId: assistantId ?? '',
    }
  }
  const tools = useMemo(
    () =>
      createLunchTools(() => {
        if (!ctxRef.current) throw new Error('Call context not ready')
        return ctxRef.current
      }),
    [],
  )

  const conversation = useConversation({
    onConnect: () => {
      setPhase('connected')
    },
    onDisconnect: () => {
      stopRingback()
      stopAmbience()
      playClick()
      saveLogRef.current('ended')
      finishIncomingRef.current()
      setPhase((p) => (p === 'error' ? p : 'ended'))
    },
    onError: (message) => {
      console.error('Conversation error', message)
      setError(String(message))
    },
    onMessage: ({ message, role }) =>
      setLines((l) => [
        ...l,
        {
          role: role === 'user' ? 'user' : 'agent',
          text: message,
          t: Math.max(0, Math.round((Date.now() - log.current.startedAt) / 1000)),
        },
      ]),
  })

  useEffect(() => {
    if (phase !== 'connected') return
    const started = Date.now()
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(id)
  }, [phase])

  // Picking up a call the assistant placed, the assistant waits for you to speak. If you
  // say nothing, act out the "hello?" so the line does not just stay silent.
  const sendUserMessageRef = useRef(conversation.sendUserMessage)
  sendUserMessageRef.current = conversation.sendUserMessage
  useEffect(() => {
    if (phase !== 'connected' || !brief) return
    const id = setTimeout(() => {
      if (!linesRef.current.some((l) => l.role === 'user')) {
        sendUserMessageRef.current(assistant?.language === 'sv' ? 'Hallå?' : 'Hello?')
      }
    }, SILENT_PICKUP_MS)
    return () => clearTimeout(id)
  }, [phase, brief, assistant?.language])

  // Hang up if the user navigates away mid-call.
  const endRef = useRef(conversation.endSession)
  endRef.current = conversation.endSession
  useEffect(
    () => () => {
      saveLogRef.current('left')
      finishIncomingRef.current()
      endRef.current()
      stopRingback()
      stopAmbience()
    },
    [],
  )

  const lineCount = lines.length
  useEffect(() => {
    if (captions && lineCount) {
      captionsRef.current?.scrollTo({ top: captionsRef.current.scrollHeight })
    }
  }, [captions, lineCount])

  // Start ringing as soon as the page opens; tapping the contact was the "call".
  // The timeout lets React StrictMode's mount/unmount/mount pass without dialing twice.
  const callRef = useRef(call)
  callRef.current = call
  const autoDialed = useRef(false)
  // Wait for the taste reading so excluded dishes never reach the prompt.
  const canDial = !!assistant && !!today.data && !taste.isLoading && (!incomingId || !!brief)
  useEffect(() => {
    if (!canDial || autoDialed.current) return
    const id = setTimeout(() => {
      autoDialed.current = true
      void callRef.current()
    }, 0)
    return () => clearTimeout(id)
  }, [canDial])

  async function call() {
    if (!assistant || !today.data) return
    setPhase('ringing')
    setError(null)
    setLines([])
    setActions([])
    setElapsed(0)
    // Picking up a call that rang already: no ringing to wait through.
    if (!brief) startRingback()
    const ringStart = Date.now()
    try {
      // Ask for the microphone up front so a denied permission fails clearly.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      for (const track of stream.getTracks()) track.stop()

      const { signedUrl } = await api.signedUrl(assistant.id)
      const prompt = buildSystemPrompt({
        assistant: brief ? { ...assistant, firstMessage: brief.opening } : assistant,
        briefing: brief?.briefing,
        today: today.data,
        prefs: user.prefs,
        meals: user.meals,
        ranked: rankRestaurants(
          today.data.restaurants,
          user.prefs,
          user.meals,
          today.data.date,
          taste.data,
        ),
        tasteMap: taste.data,
        isSignedIn: user.isSignedIn,
        userName: auth.firstName,
      })
      if (!brief) {
        await new Promise((r) => setTimeout(r, Math.max(0, MIN_RING_MS - (Date.now() - ringStart))))
      }
      // Pick up: click and ambience first, then give them a moment before the assistant speaks.
      stopRingback()
      startAmbience(assistant.ambience ?? null)
      await new Promise((r) => setTimeout(r, ANSWER_DELAY_MS))
      log.current = { startedAt: Date.now(), prompt, sent: false }
      conversation.startSession({
        signedUrl,
        clientTools: tools,
        overrides: {
          agent: {
            prompt: { prompt },
            // A call the assistant placed: empty, so it waits for the caller to say hello.
            firstMessage: brief ? '' : assistant.firstMessage,
            language: assistant.language as Language,
          },
          ...(assistant.voiceId ? { tts: { voiceId: assistant.voiceId } } : {}),
        },
      })
    } catch (err) {
      stopRingback()
      stopAmbience()
      setError(
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? t('call.micDenied')
          : err instanceof Error
            ? err.message
            : String(err),
      )
      setPhase('error')
    }
  }

  function hangUp() {
    if (phase === 'ringing') {
      stopRingback()
      setPhase('ended')
    }
    conversation.endSession()
  }

  function toggleSpeaker() {
    const off = !speakerOff
    setSpeakerOff(off)
    conversation.setVolume({ volume: off ? 0 : 1 })
    setPhoneAudioMuted(off)
  }

  if (assistants.isLoading) return <p className="muted">{t('common.loading')}</p>
  if (!assistant) {
    return (
      <div className="call">
        <Notice tone="warn">{t('call.unknown')}</Notice>
        <Link to="/ring" className="btn">
          {t('common.back')}
        </Link>
      </div>
    )
  }

  const status =
    phase === 'ringing'
      ? incomingId
        ? t('call.connecting')
        : t('call.ringing')
      : phase === 'connected'
        ? `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`
        : phase === 'ended'
          ? t('call.ended')
          : phase === 'error'
            ? t('call.failed')
            : ''
  const live = phase === 'ringing' || phase === 'connected'

  return (
    <div className="call">
      <button
        type="button"
        className="call__back"
        onClick={() => navigate('/ring')}
        aria-label={t('common.back')}
      >
        ‹
      </button>

      <div
        className={`call__who ${phase === 'connected' && conversation.isSpeaking ? 'is-speaking' : ''}`}
      >
        <Avatar assistant={assistant} size="xl" />
        <h1>{assistant.name}</h1>
        <p className="call__status">{status}</p>
        {phase === 'connected' && (
          <p className="call__mode muted small">
            {conversation.isSpeaking ? t('call.speaking') : t('call.listening')}
          </p>
        )}
      </div>

      {error && <Notice tone="warn">{error}</Notice>}

      {phase === 'ended' && actions.length > 0 && (
        <div className="call__summary">
          <h2>{t('call.changes')}</h2>
          <ul>
            {actions.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </div>
      )}

      {captions && (
        <div className="captions" ref={captionsRef}>
          {lines.length === 0 ? (
            <p className="muted">{t('call.noCaptions')}</p>
          ) : (
            lines.map((l, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: append-only transcript
              <p key={i} className={`captions__line captions__line--${l.role}`}>
                {l.text}
              </p>
            ))
          )}
        </div>
      )}

      <div className="call__controls">
        <ControlButton
          label={t('call.mute')}
          icon={<MicIcon off={conversation.isMuted} />}
          on={conversation.isMuted}
          disabled={phase !== 'connected'}
          onClick={() => conversation.setMuted(!conversation.isMuted)}
        />
        <ControlButton
          label={t('call.speaker')}
          icon={<SpeakerIcon off={speakerOff} />}
          on={speakerOff}
          onClick={toggleSpeaker}
        />
        <ControlButton
          label={t('call.captions')}
          icon={<CaptionsIcon />}
          on={captions}
          onClick={() => setCaptions((c) => !c)}
        />
      </div>

      {live ? (
        <button
          type="button"
          className="call__hangup"
          onClick={hangUp}
          aria-label={t('call.hangUp')}
        >
          <Handset hangUp />
        </button>
      ) : (
        <div className="call__actions">
          <button
            type="button"
            className="call__dial"
            onClick={call}
            disabled={!today.data}
            aria-label={t('call.call', { name: assistant.name })}
          >
            <Handset />
          </button>
          <span className="muted small">
            {phase === 'idle' ? t('call.call', { name: assistant.name }) : t('call.callAgain')}
          </span>
          {phase === 'ended' && (
            <Link to="/" className="btn btn--ghost btn--small">
              {t('call.toToday')}
            </Link>
          )}
        </div>
      )}
    </div>
  )
}

function ControlButton(props: {
  label: string
  icon: ReactNode
  on: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={`ctrl ${props.on ? 'is-on' : ''}`}
      aria-pressed={props.on}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <span className="ctrl__icon" aria-hidden>
        {props.icon}
      </span>
      <span className="ctrl__label">{props.label}</span>
    </button>
  )
}
