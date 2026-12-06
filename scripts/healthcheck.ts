/**
 * Nightly health check, run by .github/workflows/healthcheck.yml.
 *
 *   --dry-run     check every site and print results, write nothing
 *   --from-files  use members/*.json instead of KV (needs no credentials;
 *                 always a dry run)
 */
import { readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { chromium, type Browser } from 'playwright'
import { runHealthCheck, type RenderCheck } from '../src/cron/healthcheck'
import { notifyDiscord, type HealthEvent } from '../src/cron/notify'
import type { HealthStatus, Member } from '../src/types'
import { applyActiveChanges, looksLikeCheckerFailure } from '../src/utils/health-run'
import { detectWidget } from '../src/utils/widget'

const root = resolve(import.meta.dirname!, '..')
const fromFiles = process.argv.includes('--from-files')
const dryRun = fromFiles || process.argv.includes('--dry-run')

interface Store {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

function fileStore(): Store {
  const dir = join(root, 'members')
  const members = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ slug: basename(f, '.json'), ...JSON.parse(readFileSync(join(dir, f), 'utf-8')) }))
  return {
    get: async (key) => (key === 'members' ? JSON.stringify(members) : null),
    put: async () => { throw new Error('--from-files never writes') },
  }
}

function cloudflareStore(): Store {
  const token = process.env.CLOUDFLARE_API_TOKEN
  if (!token) throw new Error('CLOUDFLARE_API_TOKEN is not set')
  const config = readFileSync(join(root, 'wrangler.toml'), 'utf-8')
  const account = config.match(/^account_id\s*=\s*"([^"]+)"/m)?.[1]
  const namespace = config.match(/^id\s*=\s*"([^"]+)"/m)?.[1]
  if (!account || !namespace) throw new Error('account_id or KV namespace id missing from wrangler.toml')

  const request = (key: string, init: RequestInit = {}) =>
    fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${namespace}/values/${encodeURIComponent(key)}`,
      { ...init, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
    )
  return {
    async get(key) {
      const res = await request(key)
      if (res.status === 404) return null
      if (!res.ok) throw new Error(`KV read of ${key} failed: HTTP ${res.status}`)
      return res.text()
    },
    async put(key, value) {
      const res = await request(key, { method: 'PUT', body: value })
      if (!res.ok) throw new Error(`KV write of ${key} failed: HTTP ${res.status}`)
    },
  }
}

/** Render pages one at a time; only sites the plain checks missed get here. */
function createRenderCheck(browser: Browser): RenderCheck {
  let queue: Promise<unknown> = Promise.resolve()
  const render = async (member: Member): Promise<boolean> => {
    const page = await browser.newPage()
    try {
      const res = await page.goto(member.url, { waitUntil: 'load', timeout: 30_000 })
      if (!res?.ok()) throw new Error(`HTTP ${res?.status()}`)
      const deadline = Date.now() + 8_000
      do {
        // Locators see into open shadow roots, page.content() doesn't
        const hrefs = await page.locator('a[href*="webring.ca/"]')
          .evaluateAll((links) => links.map((a) => a.getAttribute('href')))
        const links = hrefs.map((href) => `<a href="${href}"></a>`).join('')
        if (detectWidget(await page.content(), member.slug) || detectWidget(links, member.slug)) return true
        await page.waitForTimeout(1_000)
      } while (Date.now() < deadline)
      return false
    } finally {
      await page.close()
    }
  }
  return (member) => {
    const result = queue.then(() => render(member))
    queue = result.catch(() => {})
    return result
  }
}

const store = fromFiles ? fileStore() : cloudflareStore()
const before: Member[] = JSON.parse((await store.get('members')) ?? '[]')
if (before.length === 0) throw new Error('No members found; refusing to continue')

// Buffer writes so an implausible run can be thrown away
const writes = new Map<string, string>()
const bufferedKV = {
  get: (key: string) => store.get(key),
  put: async (key: string, value: string) => { writes.set(key, value) },
} as unknown as KVNamespace

// Member pages are untrusted, so don't hand the browser our secrets
const browser = await chromium.launch({
  env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
})
let events: HealthEvent[] = []
try {
  await runHealthCheck(bufferedKV, undefined, async (_url, e) => { events = e }, createRenderCheck(browser))
} finally {
  await browser.close()
}

const statuses = new Map<string, HealthStatus>()
for (const [key, value] of writes) {
  if (key.startsWith('health:')) statuses.set(key.slice('health:'.length), JSON.parse(value))
}

let ok = 0
for (const member of before) {
  const s = statuses.get(member.slug)
  if (s?.status === 'ok') { ok++; continue }
  const result = s ? `${s.status}${s.httpStatus ? ` (HTTP ${s.httpStatus})` : ''}, ${s.consecutiveFails} in a row` : 'inconclusive, record unchanged'
  console.log(`${member.slug}: ${result}${member.active ? '' : ' [inactive]'}`)
}
console.log(`${ok} of ${before.length} members ok`)
for (const e of events) console.log(`${e.event}: ${e.member.slug}`)

if (looksLikeCheckerFailure(before, statuses)) {
  console.error('Too many active members failed at once; the checker is probably at fault. Nothing written.')
  process.exit(1)
}

if (dryRun) {
  console.log('Dry run: nothing written.')
} else {
  const after = writes.get('members')
  writes.delete('members')
  for (const [key, value] of writes) await store.put(key, value)
  if (after) {
    const latest: Member[] = JSON.parse((await store.get('members')) ?? '[]')
    if (latest.length === 0) throw new Error('Member list vanished during the run; not overwriting it')
    await store.put('members', JSON.stringify(applyActiveChanges(before, JSON.parse(after), latest)))
  }
  await notifyDiscord(process.env.DISCORD_WEBHOOK_URL, events)
}
