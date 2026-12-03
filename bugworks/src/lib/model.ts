import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { requireEnv } from './env'

const DEFAULT_MODEL = 'claude-haiku-5-5'

/**
 * Every model call goes through the Neon AI Gateway's OpenAI-compatible API.
 * Set AGENT_MODEL to try another model the gateway serves.
 */
export function agentModel() {
  const gateway = createOpenAICompatible({
    name: 'neon-ai-gateway',
    baseURL: `${requireEnv('NEON_AI_GATEWAY_BASE_URL').replace(/\/+$/, '')}/v1`,
    apiKey: requireEnv('NEON_AI_GATEWAY_TOKEN'),
  })
  return gateway.chatModel(process.env.AGENT_MODEL?.trim() || DEFAULT_MODEL)
}
