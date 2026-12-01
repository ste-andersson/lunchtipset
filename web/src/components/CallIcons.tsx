import type { ReactNode } from 'react'

/** Line icons for the call controls. They take their colour from the button. */
function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

/** A diagonal stroke across an icon: "off". */
const Slash = () => <path d="M4 4l16 16" />

export function MicIcon({ off }: { off?: boolean }) {
  return (
    <Icon>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6" />
      {off && <Slash />}
    </Icon>
  )
}

export function SpeakerIcon({ off }: { off?: boolean }) {
  return (
    <Icon>
      <path d="M4 9.5v5h3.5L12.5 19V5L7.5 9.5H4z" />
      {off ? <Slash /> : <path d="M16 9a4.5 4.5 0 0 1 0 6M18.8 6.2a8.5 8.5 0 0 1 0 11.6" />}
    </Icon>
  )
}

export function CaptionsIcon() {
  return (
    <Icon>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M10.5 10.2a2.4 2.4 0 1 0 0 3.6M17 10.2a2.4 2.4 0 1 0 0 3.6" />
    </Icon>
  )
}
