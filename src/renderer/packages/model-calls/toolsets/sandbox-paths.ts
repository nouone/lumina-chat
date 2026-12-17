import type { SandboxProvider } from '@shared/sandbox-provider'
import { remapPhantomHomePath as remapPhantomHomePathShared } from '@shared/sandbox/phantom-home-path'

// The prefix rules live in @shared/sandbox/phantom-home-path so the main-host install_skill
// executor applies the identical remap as this renderer tool path. The host-specific inputs
// (Linux detection, real home directory) stay here.

// Read at call time so tests can stub navigator. Kept dependency-free on purpose (this
// module is imported by tool hot paths).
function isLinuxHost(): boolean {
  return typeof navigator !== 'undefined' && (navigator.userAgent ?? '').includes('Linux')
}

/**
 * Rewrite a phantom-home absolute path to a path relative to the sandbox working directory.
 * Returns the input unchanged when it is not a recognized phantom-home path.
 */
export function remapPhantomHomePath(filePath: string, realHomeDirectory?: string): string {
  return remapPhantomHomePathShared(filePath, { linuxHost: isLinuxHost(), realHomeDirectory })
}

/** Resolve phantom-home paths using host information when the local provider exposes it. */
export async function remapPhantomHomePathForProvider(filePath: string, provider?: SandboxProvider): Promise<string> {
  // Avoid a status/IPC lookup for every ordinary tool path. Cloud providers do not expose
  // a host home, so a missing status value deliberately retains the conservative remap.
  if (filePath !== '/home/user' && !filePath.startsWith('/home/user/')) {
    return remapPhantomHomePath(filePath)
  }
  if (!provider) return remapPhantomHomePath(filePath)
  const status = await provider.getStatus().catch(() => null)
  return remapPhantomHomePath(filePath, status?.homeDirectory)
}
