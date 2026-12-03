/** Where to get each variable, shown when it is missing. */
const HINTS = {
  NEON_AI_GATEWAY_BASE_URL: 'the OpenAI-compatible base URL of your Neon AI Gateway, without /v1',
  NEON_AI_GATEWAY_TOKEN: 'an API token for your Neon AI Gateway',
  EXE_TOKEN: 'an exe API token: ssh exe.dev ssh-key generate-api-key --label=bugworks --tag=issue-bot --cmds=new,ls,ssh,rm --exp=90d',
  GITHUB_TOKEN: 'a fine-grained GitHub token with Issues, Pull requests and Contents set to Read and write on the repo',
  SLACK_BOT_TOKEN: 'the Bot User OAuth Token (xoxb-...) from your Slack app, under OAuth & Permissions',
} as const

export type RequiredEnv = keyof typeof HINTS

/**
 * Read a required environment variable, or throw an error that says which one
 * is missing and where to get it. Call it when the value is used, not at module
 * load, so deploys that import task files without these values still work.
 */
export function requireEnv(name: RequiredEnv): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(
      `Missing environment variable ${name}. Set it to ${HINTS[name]}. ` + 'Locally, add it to .env (see .env.example). In production, add it on the Environment Variables page of the Trigger.dev dashboard.',
    )
  }
  return value
}
