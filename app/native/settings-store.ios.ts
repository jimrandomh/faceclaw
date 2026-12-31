import { ApplicationSettings } from '@nativescript/core'

// NSUserDefaults is shared by all NativeScript isolates. Each isolate polls
// just its observed keys so callbacks always execute on the owning JS thread.
const CHANGE_TOKEN = 'ios.settings.changeToken'
// The main isolate runs in the background for as long as the glasses are connected, and nearly every
// setting is written there; workers exist only while their app is open, and follow its settings live.
const MAIN_POLL_MS = 1000
const WORKER_POLL_MS = 250
let lastToken = ApplicationSettings.getString(CHANGE_TOKEN, '')
const observed = new Map<string, { read: () => string; value: string }>()
function observe(key: string, read: () => string): void {
  if (!observed.has(key)) observed.set(key, { read, value: read() })
}
function markChanged(key: string): void {
  // A unique token lets other isolates check one key while idle. It does not
  // depend on a read/increment/write counter that concurrent writers could lose.
  ApplicationSettings.setString(CHANGE_TOKEN, `${Date.now()}:${Math.random()}`)
  const item = observed.get(key)
  if (item) item.value = item.read()
  changed(key)
}
let pollTimer: ReturnType<typeof setInterval> | null = null
const listeners = new Set<(key: string) => void>()
export function disposeSettingsStore(): void {
  listeners.clear()
  if (pollTimer !== null) clearInterval(pollTimer)
  pollTimer = null
  observed.clear()
}
// A paint reads the same few keys hundreds of times (geometry, fonts), and each
// native read is one or two Objective-C calls. Reads repeated within one
// synchronous turn share the first one's answer; the next turn reads afresh, so
// another isolate's writes are still seen.
type CachedReads<T> = Map<string, { fallback: T; value: T }>
const cachedStrings: CachedReads<string> = new Map()
const cachedBooleans: CachedReads<boolean> = new Map()
let cacheExpiryQueued = false
function expireCachedReads(): void {
  cachedStrings.clear()
  cachedBooleans.clear()
}
function readThroughCache<T>(cache: CachedReads<T>, key: string, fallback: T, read: () => T): T {
  const cached = cache.get(key)
  if (cached && cached.fallback === fallback) return cached.value
  const value = read()
  observe(key, () => JSON.stringify(read()))
  cache.set(key, { fallback, value })
  if (!cacheExpiryQueued) {
    cacheExpiryQueued = true
    void Promise.resolve().then(() => { cacheExpiryQueued = false; expireCachedReads() })
  }
  return value
}
function changed(key: string): void {
  expireCachedReads()
  setTimeout(() => { for (const listener of [...listeners]) listener(key) }, 0)
}
export function getStringSetting(key: string, fallback: string): string {
  return readThroughCache(cachedStrings, key, fallback, () => ApplicationSettings.getString(key, fallback))
}
export function setStringSetting(key: string, value: string): void {
  cachedStrings.delete(key)
  if (getStringSetting(key, '') === value && ApplicationSettings.hasKey(key)) return
  ApplicationSettings.setString(key, value)
  markChanged(key)
}
export function getBooleanSetting(key: string, fallback: boolean): boolean {
  return readThroughCache(cachedBooleans, key, fallback, () => ApplicationSettings.getBoolean(key, fallback))
}
export function setBooleanSetting(key: string, value: boolean): void {
  cachedBooleans.delete(key)
  if (getBooleanSetting(key, false) === value && ApplicationSettings.hasKey(key)) return
  ApplicationSettings.setBoolean(key, value)
  markChanged(key)
}
export function onSettingsStoreChanged(listener: (key: string) => void): () => void {
  listeners.add(listener)
  if (!pollTimer) pollTimer = setInterval(() => {
    const token = ApplicationSettings.getString(CHANGE_TOKEN, '')
    if (token === lastToken) return
    lastToken = token
    for (const [key, item] of observed) {
      const value = item.read()
      if (value !== item.value) { item.value = value; changed(key) }
    }
  }, NSThread.isMainThread ? MAIN_POLL_MS : WORKER_POLL_MS)
  return () => { listeners.delete(listener); if (!listeners.size && pollTimer) { clearInterval(pollTimer); pollTimer = null } }
}
