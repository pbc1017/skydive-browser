import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import type { TabInfo } from '../types.ts'

function counts() {
  return { 'exact-duplicate': 0, blank: 0, 'auth-callback': 0, 'dead-local': 0 }
}
type Category = keyof ReturnType<typeof counts>
export type TidyOptions = { apply?: boolean; profile?: string; keepDeadLocal?: boolean }

function refused(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host, port })
    function finish(dead: boolean) {
      socket.destroy()
      resolve(dead)
    }
    socket.setTimeout(350, () => finish(false))
    socket.once('connect', () => finish(false))
    socket.once('error', error => finish((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'))
  })
}

async function closedPort(url: URL) {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  const hosts = url.hostname === 'localhost' ? ['127.0.0.1', '::1'] : ['127.0.0.1']
  return port > 0 && (await Promise.all(hosts.map(host => refused(host, port)))).every(Boolean)
}

function completed(url: URL, title: string, local: boolean) {
  if (url.searchParams.has('error') || /error|failed|denied/i.test(url.hash)) return false
  if (url.origin === 'https://github.com' && url.pathname === '/login/device/success') return true
  return (
    (local || url.protocol === 'https:') &&
    /\/(?:callback|oauth2callback)\/?$/.test(url.pathname) &&
    /^(?:(?:authorization|authentication|login|sign[- ]in) (?:successful|complete|succeeded)\b|인증 완료)/i.test(title)
  )
}

interface TidyContext {
  list: () => Promise<TabInfo[]>
  protectedTab: (id: string) => boolean
  close: (id: string) => Promise<void>
  probe?: typeof closedPort
  previousBlanks?: Set<string>
}

export async function tidyTabs(
  { list, protectedTab, close, probe = closedPort, previousBlanks }: TidyContext,
  { apply, profile, keepDeadLocal }: TidyOptions,
) {
  const before = await list()
  const profiles = new Map<
    string,
    {
      profile: string
      before: number
      after: number
      candidates: ReturnType<typeof counts>
      closed: ReturnType<typeof counts>
    }
  >()
  function summary(name: string) {
    let row = profiles.get(name)
    if (!row) {
      row = { profile: name, before: 0, after: 0, candidates: counts(), closed: counts() }
      profiles.set(name, row)
    }
    return row
  }
  if (profile) summary(profile)
  const keepers = new Map<string, string>()
  const eligible: TabInfo[] = []
  const blanks = new Set<string>()
  const key = (tab: TabInfo) => `${tab.profile}:${tab.url}`
  for (const tab of before) {
    if (!tab.profile || (profile && tab.profile !== profile)) continue
    summary(tab.profile).before++
    const protectedNow = protectedTab(tab.tabId)
    if (protectedNow || !keepers.has(key(tab))) keepers.set(key(tab), tab.tabId)
    if (protectedNow) continue
    if (previousBlanks && tab.url === 'about:blank') {
      blanks.add(tab.tabId)
      if (!previousBlanks.has(tab.tabId)) continue
    }
    eligible.push(tab)
  }
  previousBlanks?.clear()
  for (const id of blanks) previousBlanks?.add(id)

  async function category(tab: TabInfo): Promise<Category | undefined> {
    if (tab.url === 'about:blank') return 'blank'
    const url = URL.parse(tab.url)
    if (!url || !['http:', 'https:'].includes(url.protocol)) return
    const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
    const callback = completed(url, tab.title, local)
    if (!local && callback) return 'auth-callback'
    if (local && (callback || !keepDeadLocal) && (await probe(url))) return callback ? 'auth-callback' : 'dead-local'
    if (keepers.get(key(tab)) !== tab.tabId) return 'exact-duplicate'
  }

  const pending = new Map<string, { profile: string; reason: Category }>()
  const plan = await Promise.all(eligible.map(async tab => ({ tab, reason: await category(tab) })))
  for (const { tab, reason } of plan) {
    if (!reason || !tab.profile) continue
    const row = summary(tab.profile)
    row.candidates[reason]++
    if (!apply || protectedTab(tab.tabId)) continue
    // Recheck the port, then confirm target identity and the surviving copy after async work.
    if ((await category(tab)) !== reason) continue
    const current = await list()
    const matches = (t: TabInfo) => t.profile === tab.profile && t.url === tab.url
    if (!current.some(t => t.tabId === tab.tabId && matches(t) && t.title === tab.title)) continue
    if (reason === 'exact-duplicate' && !current.some(t => t.tabId === keepers.get(key(tab)) && matches(t))) continue
    if (protectedTab(tab.tabId)) continue
    await close(tab.tabId)
    pending.set(tab.tabId, { profile: tab.profile, reason })
  }
  // Target.closeTarget may acknowledge before the page disappears from getTargets.
  let after = apply ? await list() : before
  for (let retry = 0; retry < 5 && after.some(t => pending.has(t.tabId)); retry++) {
    await delay(100)
    after = await list()
  }
  for (const tab of after) {
    pending.delete(tab.tabId)
    if (tab.profile && (!profile || profile === tab.profile)) summary(tab.profile).after++
  }
  for (const item of pending.values()) summary(item.profile).closed[item.reason]++
  return { profiles: [...profiles.values()] }
}

export type TidyReport = Awaited<ReturnType<typeof tidyTabs>>
