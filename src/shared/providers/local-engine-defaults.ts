import { ModelProviderEnum } from '../types/provider'

/**
 * Built-in local inference engines: OpenAI-compatible servers the person runs
 * on their own machine. They need no API key, list models from GET /v1/models,
 * and are capped at loopback concurrency (1) unless the setting says otherwise.
 *
 * The default hosts are each engine's own server default. Basalt (8081), the
 * llama.cpp server (8080) and Maya (8080) commonly sit on different machines'
 * usual ports and can collide when several run at once (llama.cpp server and
 * Maya both default to 8080): the settings page lets the host be edited per
 * provider.
 */
export const LOCAL_ENGINE_API_HOSTS: Record<string, string> = {
  [ModelProviderEnum.Basalt]: 'http://127.0.0.1:8081',
  // params.hpp: kDefaultPort = 8095 (lamina's server default).
  [ModelProviderEnum.Lamina]: 'http://127.0.0.1:8095',
  // Strata's engine server default: "strata launch, port 8080 unless told
  // otherwise" (app/desktop/src-tauri/src/main.rs).
  [ModelProviderEnum.Strata]: 'http://127.0.0.1:8080',
  [ModelProviderEnum.LlamaCpp]: 'http://127.0.0.1:8080',
  [ModelProviderEnum.Maya]: 'http://127.0.0.1:8080',
}

export const LOCAL_ENGINE_PROVIDER_IDS: ReadonlySet<string> = new Set<string>(Object.keys(LOCAL_ENGINE_API_HOSTS))

/**
 * Providers used with no credential at all once at least one model is saved:
 * the two older local engines plus the five engine providers. A configured
 * model list, not an API key, is what makes them usable.
 */
export const CREDENTIAL_FREE_PROVIDER_IDS: ReadonlySet<string> = new Set<string>([
  ModelProviderEnum.Ollama,
  ModelProviderEnum.LMStudio,
  ...LOCAL_ENGINE_PROVIDER_IDS,
])
