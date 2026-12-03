import { webhooks } from '@trigger.dev/sdk'
import { webhookSource } from '@trigger.dev/slack'

/**
 * The hosted URL Slack sends events and button clicks to. Trigger.dev verifies
 * each request with the Slack app's signing secret before anything runs.
 */
export const slackEvents = webhooks.endpoint.define({
  id: 'slack',
  source: webhookSource(),
})
