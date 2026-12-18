import type { ModelDependencies } from '../../../types/adapters'
import CustomOpenAI from './custom-openai'

/**
 * Transport for the built-in local engine providers (Basalt, Lamina, Strata,
 * llama.cpp server, Maya). It IS CustomOpenAI: the per-conversation
 * `lamina_conversation_id` field, the /props conversation-cache control routes
 * (they resolve the engine root from the provider's host), the OpenAI-style
 * reasoning options, and GET /v1/models all keep working exactly as they did
 * when these engines were set up as custom providers. Only the label carried
 * in request metadata and error messages differs, so a failure says which
 * engine produced it.
 */
export default class LocalEngineOpenAI extends CustomOpenAI {
  constructor(
    engineName: string,
    options: ConstructorParameters<typeof CustomOpenAI>[0],
    dependencies: ModelDependencies
  ) {
    super(options, dependencies)
    this.name = engineName
  }
}
