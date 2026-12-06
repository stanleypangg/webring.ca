interface ActiveFlag {
  slug: string
  active: boolean
}

/**
 * Combine the `active` flag from member files with the flag currently stored
 * in KV, so reseeding on deploy doesn't undo the health check.
 *
 * A member stays active only if both its file and KV say so. Members not yet
 * in KV take the file's value. The health check sets `active: true` again on
 * its next run once the widget is back, so a deactivated member recovers on
 * its own.
 */
export function mergeActiveFlags<T extends ActiveFlag>(
  fileMembers: T[],
  currentMembers: ActiveFlag[] | null,
): T[] {
  if (!currentMembers) return fileMembers
  const current = new Map(currentMembers.map((m) => [m.slug, m.active]))
  return fileMembers.map((m) =>
    m.active && current.get(m.slug) === false ? { ...m, active: false } : m
  )
}

/**
 * Parse the output of `wrangler kv key get members --text`. Returns null when
 * the key is missing or the output isn't a JSON array.
 */
export function parseStoredMembers(output: string): ActiveFlag[] | null {
  const start = output.indexOf('[')
  if (start === -1) return null
  try {
    const parsed = JSON.parse(output.slice(start))
    if (!Array.isArray(parsed)) return null
    return parsed.filter(
      (m): m is ActiveFlag => typeof m?.slug === 'string' && typeof m?.active === 'boolean'
    )
  } catch {
    return null
  }
}
