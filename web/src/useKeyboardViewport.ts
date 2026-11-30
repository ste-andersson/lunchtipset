import { useEffect, useState } from 'react'

/**
 * On iPhone the keyboard shrinks the visual viewport only; follow it so a composer
 * stays right above the keyboard like in a messages app.
 */
export function useKeyboardViewport() {
  const [viewport, setViewport] = useState<{ height: number; keyboard: boolean } | null>(null)
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const update = () => {
      setViewport({ height: vv.height, keyboard: window.innerHeight - vv.height > 120 })
      window.scrollTo(0, 0)
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])
  return viewport
}
