const REPOSITORY = 'Clukay-Fun/moyu-tools'
export const RELEASES_PAGE = `https://github.com/${REPOSITORY}/releases`
const RELEASES_API = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=100`

interface Release {
  tag_name?: string
  draft?: boolean
  prerelease?: boolean
  published_at?: string | null
  assets?: Array<{ name?: string; state?: string; size?: number }>
}

function stableVersion(tag: string | undefined) {
  return typeof tag === 'string' && /^v?(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(tag)
    ? tag.replace(/^v/, '')
    : null
}

function compareVersions(a: string, b: string) {
  const [aMajor, aMinor, aPatch] = a.split('.').map(Number)
  const [bMajor, bMinor, bPatch] = b.split('.').map(Number)
  return aMajor - bMajor || aMinor - bMinor || aPatch - bPatch
}

export async function findMacRelease(
  request: (url: string, options: RequestInit) => Promise<Response>,
  currentVersion: string,
  arch: string
) {
  const current = stableVersion(currentVersion)
  if (!current) throw new Error('无法识别当前版本')
  const response = await request(RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(12000),
    redirect: 'error'
  })
  if (!response.ok) {
    const rateLimited = response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
    throw new Error(rateLimited ? 'GitHub 检查频率受限，请稍后重试' : `GitHub 返回 HTTP ${response.status}`)
  }
  const releases: Release[] = await response.json()
  if (!Array.isArray(releases)) throw new Error('GitHub 返回的版本列表无效')

  let newest: { version: string; date: string } | null = null
  for (const release of releases) {
    const version = stableVersion(release?.tag_name)
    if (!version || release.tag_name !== `v${version}` || release.draft || release.prerelease || !release.published_at) continue
    if (compareVersions(version, newest?.version || current) <= 0) continue
    const artifactName = `moyu-tools-v${version}-mac-${arch}.dmg`
    if (!release.assets?.some((asset) => asset.name === artifactName && asset.state === 'uploaded' && (asset.size || 0) > 0)) continue
    newest = { version, date: release.published_at }
  }
  return newest
}
