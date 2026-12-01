import { useTranslation } from 'react-i18next'
import { useAppAuth } from '../auth.tsx'
import { usePush } from '../push.ts'
import { Notice } from './ui.tsx'

/**
 * Turn notifications on or off for this browser. With `onlyOffer` it renders nothing
 * unless there is something to switch on, so it can sit quietly on other pages.
 */
export function PushToggle({ onlyOffer }: { onlyOffer?: boolean }) {
  const { t } = useTranslation()
  const auth = useAppAuth()
  const push = usePush()
  if (!auth.userId || push.state === 'checking') return null
  if (onlyOffer && push.state !== 'off') return null
  // Nothing useful to say about a browser that can never do it.
  if (onlyOffer && push.state === 'unsupported') return null

  return (
    <div className="stack">
      <p className="muted small">{t('push.intro')}</p>
      {push.state === 'on' && (
        <>
          <p>{t('push.on')}</p>
          <button
            type="button"
            className="btn btn--ghost btn--small"
            disabled={push.busy}
            onClick={push.disable}
          >
            {t('push.disable')}
          </button>
        </>
      )}
      {push.state === 'off' && (
        <div>
          <button
            type="button"
            className="btn btn--small"
            disabled={push.busy}
            onClick={push.enable}
          >
            {t('push.enable')}
          </button>
        </div>
      )}
      {push.state === 'blocked' && <Notice tone="warn">{t('push.blocked')}</Notice>}
      {push.state === 'needs-install' && <Notice>{t('push.needsInstall')}</Notice>}
      {push.state === 'unsupported' && <Notice>{t('push.unsupported')}</Notice>}
      {push.failed && <Notice tone="warn">{t('push.failed')}</Notice>}
    </div>
  )
}
