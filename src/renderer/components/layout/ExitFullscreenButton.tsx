import { debounce } from 'lodash'
import { useEffect, useState } from 'react'
import platform from '@/platform'

/**
 * Fullscreen exit button prepared for Windows desktop users. Some users press F11 to force fullscreen but don't know how to exit.
 * @returns
 */
export default function ExitFullscreenButton() {
  const [isFullscreen, setIsFullscreen] = useState(false)
  useEffect(() => {
    const checkFullscreen = async () => {
      const isFullscreen = await platform.isFullscreen()
      setIsFullscreen(isFullscreen)
    }
    // Initial check
    checkFullscreen()
    // Listen for window change events
    const handleResize = debounce(() => {
      checkFullscreen()
    }, 1 * 1000)
    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
    }
  }, [])
  const onClick = () => {
    platform.setFullscreen(false)
  }
  if (!isFullscreen) {
    return null
  }
  return (
    <div
      className="fixed top-0 left-1/2 -translate-x-1/2 w-full h-3 cursor-move hover:bg-gray-400/20"
      onClick={onClick}
    ></div>
  )
}
