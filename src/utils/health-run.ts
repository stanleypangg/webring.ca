import type { HealthStatus, Member } from '../types'

/** Abort when more than this share of active members newly fail in one run. */
const MAX_FAILING_SHARE = 0.25
const MIN_FAILING_TO_ABORT = 5

/**
 * True when so many active members fail at once that the checker itself is the
 * likelier culprit (network trouble, a platform limit). Nothing should be
 * written for such a run.
 */
export function looksLikeCheckerFailure(
  members: Member[],
  statuses: Map<string, HealthStatus>,
): boolean {
  const active = members.filter((m) => m.active)
  const failing = active.filter((m) => {
    const status = statuses.get(m.slug)
    return status !== undefined && status.status !== 'ok'
  })
  return failing.length >= MIN_FAILING_TO_ABORT && failing.length > active.length * MAX_FAILING_SHARE
}

/**
 * Apply the `active` changes a run made to a freshly read member list, so a
 * member added by a deploy while the run was in progress isn't lost.
 */
export function applyActiveChanges(before: Member[], after: Member[], latest: Member[]): Member[] {
  const previous = new Map(before.map((m) => [m.slug, m.active]))
  const changed = new Map(
    after.filter((m) => previous.get(m.slug) !== m.active).map((m) => [m.slug, m.active])
  )
  return latest.map((m) => {
    const active = changed.get(m.slug)
    return active === undefined ? m : { ...m, active }
  })
}
