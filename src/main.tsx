import '@fontsource-variable/inter'
import '@fontsource/ibm-plex-mono/400.css'
import './style.css'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import type { DesktopAPI } from './contracts'

declare global {
  interface Window { cutline: DesktopAPI }
}

createRoot(document.getElementById('root')!).render(<App />)
