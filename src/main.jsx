import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import { startOffline } from './updates.js'
import './index.css'

createRoot(document.getElementById('root')).render(<App />)

// Save the app for offline use (built site only, so it never caches the dev server)
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  startOffline()
}
