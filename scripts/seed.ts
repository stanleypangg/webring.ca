import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve, join, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fisherYatesShuffle } from '../src/utils/shuffle'
import { getMemberCoordinates } from '../src/utils/member-coords'
import { mergeActiveFlags, parseStoredMembers } from '../src/utils/merge-active'

const remote = process.argv.includes('--remote')
const preview = process.argv.includes('--preview')

const membersDir = resolve(import.meta.dirname!, '..', 'members')
const fileMembers = readdirSync(membersDir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => {
    const slug = basename(f, '.json')
    const data = JSON.parse(readFileSync(join(membersDir, f), 'utf-8'))
    return { slug, ...data }
  })

for (const member of fileMembers) {
  const coords = getMemberCoordinates(member)
  if (coords) {
    member.lat = coords.lat
    member.lng = coords.lng
    continue
  }

  process.stderr.write(
    `Missing committed coordinates for ${member.slug}. Add lat/lng or a supported city before seeding.\n`
  )
  process.exit(1)
}

const flags = [
  remote ? '--remote' : '--local',
  preview || !remote ? '--preview' : '--preview=false',
]

const cwd = resolve(import.meta.dirname!, '..')

// Keep members the health check deactivated. Without this, every deploy
// rewrites `active` from the member files and undoes the health check.
let storedMembers: ReturnType<typeof parseStoredMembers> = null
try {
  const output = execFileSync('npx', [
    'wrangler', 'kv', 'key', 'get', 'members',
    '--binding', 'WEBRING',
    '--text',
    ...flags,
  ], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
  storedMembers = parseStoredMembers(output)
} catch (err) {
  // Key missing or KV unreachable: fall back to the member files.
  const detail = (err as { stderr?: string }).stderr?.trim() || (err as Error).message
  process.stderr.write(`Could not read stored members from KV: ${detail}\n`)
}
if (!storedMembers) {
  process.stdout.write('No stored members found in KV; using active flags from member files.\n')
}
const members = mergeActiveFlags(fileMembers, storedMembers)
const kept = members.filter((m, i) => m.active !== fileMembers[i].active).map((m) => m.slug)
if (kept.length > 0) {
  process.stdout.write(`Keeping ${kept.length} member(s) inactive per health check: ${kept.join(', ')}\n`)
}

const enrichedMembersPath = join(tmpdir(), 'webring-members-enriched.json')
writeFileSync(enrichedMembersPath, JSON.stringify(members))

const activeSlugs = members
  .filter((m: { active: boolean }) => m.active)
  .map((m: { slug: string }) => m.slug)
const slugs = fisherYatesShuffle(activeSlugs)

const ringOrderPath = join(tmpdir(), 'webring-ring-order.json')
writeFileSync(ringOrderPath, JSON.stringify(slugs))

const target = remote ? (preview ? 'remote preview' : 'remote') : 'local'
process.stdout.write(`Seeding ${members.length} members to KV (${target})...\n`)

execFileSync('npx', [
  'wrangler', 'kv', 'key', 'put', 'members',
  '--binding', 'WEBRING',
  '--path', enrichedMembersPath,
  ...flags,
], { cwd, stdio: 'inherit' })

execFileSync('npx', [
  'wrangler', 'kv', 'key', 'put', 'ring-order',
  '--binding', 'WEBRING',
  '--path', ringOrderPath,
  ...flags,
], { cwd, stdio: 'inherit' })

process.stdout.write(`Done. Seeded ${members.length} members, ring order: [${slugs.join(', ')}]\n`)
