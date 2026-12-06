/** True when a host's bot protection answered instead of the site itself. */
export function isBotChallenge(res: Response): boolean {
  if (res.status !== 429 && res.status !== 403 && res.status !== 503) return false
  return res.headers.has('x-vercel-mitigated') || res.headers.has('cf-mitigated')
}
