import type { HealthStatus, Member } from '../types'
import { getMembers, setMembers, getHealthStatus, setHealthStatus } from '../data'
import { detectWidget, extractScriptUrls, detectWidgetInBundle } from '../utils/widget'
import { isBotChallenge } from '../utils/bot-challenge'
import { notifyDiscord, type HealthEvent } from './notify'

const FETCH_TIMEOUT_MS = 15_000

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0',
]

function randomUA(): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)]
}

/** Check response headers for frame-blocking directives. */
function isFrameable(headers: Headers): boolean {
  const xfo = headers.get('x-frame-options')
  if (xfo) {
    const val = xfo.toUpperCase()
    if (val === 'DENY' || val === 'SAMEORIGIN') return false
  }
  const csp = headers.get('content-security-policy')
  if (csp) {
    const match = csp.match(/frame-ancestors\s+([^;]+)/i)
    if (match) {
      const ancestors = match[1].trim().toLowerCase()
      if (ancestors === "'none'" || ancestors === "'self'") return false
      if (!ancestors.includes('*') && !ancestors.includes('webring.ca')) return false
    }
  }
  return true
}

/** Looks for the widget in the rendered page. Throws if the page can't be rendered. */
export type RenderCheck = (member: Member) => Promise<boolean>

async function fetchSite(url: string): Promise<Response> {
  return fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': randomUA() },
  })
}

async function findInScripts(html: string, baseUrl: string, slug: string): Promise<boolean> {
  for (const scriptUrl of extractScriptUrls(html, baseUrl)) {
    try {
      const res = await fetchSite(scriptUrl)
      if (res.ok && detectWidgetInBundle(await res.text(), slug)) return true
    } catch {
      // skip failed script fetches
    }
  }
  return false
}

type CheckResult = Pick<HealthStatus, 'status' | 'httpStatus' | 'frameable'>

/** Check one site. Returns null when the result is inconclusive. */
async function checkMember(member: Member, renderCheck?: RenderCheck): Promise<CheckResult | null> {
  let res: Response
  let body: string
  try {
    res = await fetchSite(member.url)
    if (isBotChallenge(res)) return null
    if (!res.ok) return { status: 'http_error', httpStatus: res.status }
    body = await res.text()
  } catch {
    return { status: 'unreachable' }
  }

  const details = { httpStatus: res.status, frameable: isFrameable(res.headers) }
  if (
    detectWidget(body, member.slug) ||
    await findInScripts(body, res.url || member.url, member.slug)
  ) {
    return { status: 'ok', ...details }
  }
  if (renderCheck) {
    try {
      if (await renderCheck(member)) return { status: 'ok', ...details }
    } catch {
      return null
    }
  }
  return { status: 'widget_missing', ...details }
}

/**
 * Check every member site and update health records and `active` flags.
 *
 * Runs in GitHub Actions (scripts/healthcheck.ts), not in the Worker: a full
 * run needs far more than the 50 outbound requests Workers Free allows.
 */
export async function runHealthCheck(
  kv: KVNamespace,
  discordWebhookUrl?: string,
  notify: typeof notifyDiscord = notifyDiscord,
  renderCheck?: RenderCheck,
): Promise<void> {
  const members = await getMembers(kv)

  const prevStatuses = await Promise.all(
    members.map((m) => getHealthStatus(kv, m.slug))
  )

  const checkResults = await Promise.allSettled(
    members.map(async (member, i): Promise<HealthStatus | null> => {
      let result = await checkMember(member, renderCheck)
      if (result?.status === 'unreachable' || result?.status === 'http_error') {
        result = await checkMember(member, renderCheck)
      }
      // Inconclusive: keep the previous record rather than count a failure
      if (!result) return null

      const prev = prevStatuses[i]
      const prevFails = prev?.checkedBy === 'actions' ? prev.consecutiveFails : 0
      return {
        ...result,
        lastChecked: new Date().toISOString(),
        consecutiveFails: result.status === 'ok' ? 0 : prevFails + 1,
        checkedBy: 'actions',
      }
    })
  )

  const statusMap = new Map<string, HealthStatus>()
  for (let i = 0; i < members.length; i++) {
    const result = checkResults[i]
    if (result.status === 'fulfilled' && result.value) {
      statusMap.set(members[i].slug, result.value)
    }
  }

  await Promise.all(
    Array.from(statusMap.entries()).map(([slug, status]) =>
      setHealthStatus(kv, slug, status)
    )
  )

  const updatedMembers = members.map((member) => {
    const status = statusMap.get(member.slug)
    if (!status) return member
    if (member.active && status.consecutiveFails >= 7) {
      return { ...member, active: false }
    }
    if (!member.active && status.status === 'ok') {
      return { ...member, active: true }
    }
    return member
  })

  const events: HealthEvent[] = []
  for (let i = 0; i < updatedMembers.length; i++) {
    if (members[i].active && !updatedMembers[i].active) {
      const status = statusMap.get(members[i].slug)
      events.push({ member: members[i], event: 'deactivated', reason: status?.status })
    }
    if (!members[i].active && updatedMembers[i].active) {
      events.push({ member: members[i], event: 'reactivated' })
    }
  }
  await notify(discordWebhookUrl, events)

  const membersChanged = updatedMembers.some(
    (m, i) => m.active !== members[i].active
  )

  if (membersChanged) {
    await setMembers(kv, updatedMembers)
  }
}
