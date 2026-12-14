import { realpathSync } from 'node:fs'
import path from 'node:path'

const protectedNames = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.netrc', '_netrc', '.npmrc', '.git-credentials'])
const message = 'Access to an application profile or credential location is denied.'

export function isProtectedPathError(error: unknown): boolean {
  return error instanceof Error && error.message === message
}

function canonicalPath(input: string): string {
  try {
    return realpathSync.native(input)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = path.dirname(input)
    if (parent === input) throw error
    return path.join(canonicalPath(parent), path.basename(input))
  }
}

function within(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

export function assertToolPathAllowed(target: string, profiles: readonly string[], recursive = false): void {
  const absolute = path.resolve(target)
  const resolved = canonicalPath(absolute)
  const roots = profiles.flatMap((profile) => [path.resolve(profile), canonicalPath(path.resolve(profile))])
  for (const candidate of [absolute, resolved]) {
    if (
      candidate.split(/[\\/]/).some((segment) => protectedNames.has(segment.toLowerCase())) ||
      roots.some((root) => within(root, candidate) || (recursive && within(candidate, root)))
    ) throw new Error(message)
  }
}
