// Offline copy of the app (public/sw.js) and the "Update ready" button.
// A new version downloads in the background and waits until applyUpdate() is
// called, or until every open copy of the app is closed.

let registration = null
let ready = false
let applying = false
const listeners = new Set()

export const updateReady = () => ready
export function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function markReady() {
  ready = true
  listeners.forEach((fn) => fn())
}

export function applyUpdate() {
  // Nothing waiting: another open copy already switched, so only this page is old.
  if (!registration?.waiting) return window.location.reload()
  applying = true
  registration.waiting.postMessage('apply-update')
}

export function startOffline() {
  const sw = navigator.serviceWorker
  let hadController = !!sw.controller // false on the very first visit

  sw.addEventListener('controllerchange', () => {
    if (applying) window.location.reload()
    else if (hadController) markReady() // switched by another copy; don't interrupt reading here
    hadController = true
  })

  window.addEventListener('load', async () => {
    try {
      registration = await sw.register('./sw.js')
    } catch (e) {
      console.warn('Offline mode unavailable:', e)
      return
    }
    const watch = (worker) => {
      const check = () => {
        if (worker.state === 'installed' && registration.active) markReady()
      }
      worker.addEventListener('statechange', check)
      check()
    }
    if (registration.waiting) markReady()
    if (registration.installing) watch(registration.installing)
    registration.addEventListener('updatefound', () => {
      if (registration.installing) watch(registration.installing)
    })
    // Phones keep the app open in the background for days, so look again on return.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') registration.update().catch(() => {})
    })
  })
}
