import { EventEmitter } from 'node:events'
import type { TabLease } from '../types.ts'

export class TabLockedError extends Error {
  readonly ownerId: string
  readonly remainingTtlMs: number

  constructor(lease: TabLease, now: number) {
    const remaining = Math.max(0, lease.expiresAt - now)
    super(`Tab ${lease.tabId} locked by ${lease.agentId} (${remaining}ms remaining)`)
    this.name = 'TabLockedError'
    this.ownerId = lease.agentId
    this.remainingTtlMs = remaining
  }
}

export class LeaseRequiredError extends Error {}

export class LockManager extends EventEmitter<{ released: [tabId: string, reason: 'expired' | 'released'] }> {
  private readonly leases = new Map<string, TabLease>()
  private readonly durations = new WeakMap<TabLease, number>()
  private readonly now: () => number
  private timer?: NodeJS.Timeout

  constructor(now: () => number = Date.now) {
    super()
    this.now = now
  }

  private remove(tabId: string, reason: 'expired' | 'released' = 'released') {
    if (!this.leases.delete(tabId)) return false
    this.emit('released', tabId, reason)
    return true
  }

  // One unreferenced timer for the earliest deadline. Reads also check expiry
  // synchronously in case the event loop is busy when the deadline passes.
  private schedule() {
    clearTimeout(this.timer)
    const now = this.now()
    let next = Infinity
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt <= now) this.remove(id, 'expired')
      else next = Math.min(next, lease.expiresAt)
    }
    if (next !== Infinity) {
      this.timer = setTimeout(() => this.schedule(), Math.min(next - now, 2 ** 31 - 1)).unref()
    }
  }

  private lookup(tabId: string, agentId: string) {
    if (!tabId.trim() || !agentId.trim()) throw new TypeError('Missing tabId or agentId')
    const lease = this.leases.get(tabId)
    const now = this.now()
    if (!lease || lease.expiresAt <= now) {
      this.remove(tabId, 'expired')
      return
    }
    if (lease.agentId !== agentId) throw new TabLockedError(lease, now)
    return lease
  }

  claim(tabId: string, agentId: string, ttlMs: number): TabLease {
    this.lookup(tabId, agentId)
    const expiresAt = this.now() + ttlMs
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(expiresAt)) {
      throw new RangeError('Invalid TTL')
    }
    const lease = Object.freeze({ tabId, agentId, expiresAt })
    this.leases.set(tabId, lease)
    this.durations.set(lease, ttlMs)
    this.schedule()
    return lease
  }

  assertAvailable(tabId: string, agentId: string) {
    this.lookup(tabId, agentId)
  }

  isLeased(tabId: string) {
    const lease = this.leases.get(tabId)
    return !!lease && lease.expiresAt > this.now()
  }

  assertOwner(tabId: string, agentId: string): TabLease {
    const lease = this.lookup(tabId, agentId)
    if (!lease) throw new LeaseRequiredError(`Claim tab ${tabId} first`)
    return lease
  }

  renew(tabId: string, agentId: string, ttlMs: number) {
    this.assertOwner(tabId, agentId)
    return this.claim(tabId, agentId, ttlMs)
  }

  // Pin the exact lease generation. A release followed by a fresh claim,
  // even by the same agent, must not inherit this stream's heartbeat.
  keepAlive(tabId: string, agentId: string, signal: AbortSignal) {
    if (signal.aborted) return
    let lease = this.assertOwner(tabId, agentId)
    const ttl = this.durations.get(lease) ?? 60_000
    const schedule = () =>
      setTimeout(
        () => {
          if (signal.aborted || this.leases.get(tabId) !== lease || lease.expiresAt <= this.now()) return
          lease = this.renew(tabId, agentId, ttl)
          timer = schedule()
        },
        Math.max(1, Math.floor((lease.expiresAt - this.now()) / 2)),
      ).unref()
    let timer = schedule()
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  }

  release(tabId: string, agentId: string) {
    return !!this.lookup(tabId, agentId) && this.forceRelease(tabId)
  }

  forceRelease(tabId: string) {
    const removed = this.remove(tabId)
    this.schedule()
    return removed
  }

  prune(targets: ReadonlySet<string>) {
    for (const id of this.leases.keys()) if (!targets.has(id)) this.remove(id)
    this.schedule()
  }

  listByAgent(agentId: string) {
    this.schedule()
    return [...this.leases.values()].filter(lease => lease.agentId === agentId)
  }

  releaseAllForAgent(agentId: string) {
    const leases = this.listByAgent(agentId)
    for (const lease of leases) this.remove(lease.tabId)
    this.schedule()
    return leases.length
  }
}
