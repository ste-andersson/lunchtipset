import { useCallback, useEffect, useState } from 'react'
import type { Api } from './api.ts'
import { useApi } from './data.ts'

export type PushState =
  | 'checking'
  /** This browser cannot do notifications. */
  | 'unsupported'
  /** iPhone: only works once the app is on the home screen. */
  | 'needs-install'
  /** The user said no in the browser. */
  | 'blocked'
  | 'off'
  | 'on'

const supported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

const isIos = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

const standalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true

async function currentSubscription() {
  const reg = await navigator.serviceWorker.getRegistration()
  return (await reg?.pushManager.getSubscription()) ?? null
}

export async function readPushState(): Promise<PushState> {
  if (!supported()) return isIos() && !standalone() ? 'needs-install' : 'unsupported'
  if (Notification.permission === 'denied') return 'blocked'
  const sub = await currentSubscription()
  return sub && Notification.permission === 'granted' ? 'on' : 'off'
}

function keyBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(base64Url.length / 4) * 4, '=')
  const raw = atob(padded)
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/** Asks permission, subscribes this browser and tells the server. Resolves to the new state. */
export async function enablePush(api: Api): Promise<PushState> {
  if (!supported()) return readPushState()
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return readPushState()
  const { key } = await api.pushKey()
  if (!key) throw new Error('Notifications are not set up on the server')
  const reg = await navigator.serviceWorker.ready
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(key),
    }))
  await api.pushSubscribe(sub.toJSON() as PushSubscriptionJSON)
  return 'on'
}

export async function disablePush(api: Api): Promise<PushState> {
  const sub = await currentSubscription()
  if (sub) {
    await api.pushUnsubscribe(sub.endpoint).catch(() => {})
    await sub.unsubscribe()
  }
  return readPushState()
}

/** Tell the server about this browser again: the person signed in may differ from last time. */
export async function refreshPushSubscription(api: Api) {
  if ((await readPushState()) !== 'on') return
  const sub = await currentSubscription()
  if (sub) await api.pushSubscribe(sub.toJSON() as PushSubscriptionJSON)
}

export function usePush() {
  const api = useApi()
  const [state, setState] = useState<PushState>('checking')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    void readPushState().then(setState)
  }, [])

  const run = useCallback(async (fn: () => Promise<PushState>) => {
    setBusy(true)
    setFailed(false)
    try {
      setState(await fn())
    } catch (err) {
      console.warn('Notifications failed', err)
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }, [])

  return {
    state,
    busy,
    failed,
    enable: () => run(() => enablePush(api)),
    disable: () => run(() => disablePush(api)),
  }
}
