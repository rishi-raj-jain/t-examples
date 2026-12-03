import { runs, schedules, tasks } from '@trigger.dev/sdk'
import { chat } from '@trigger.dev/sdk/ai'
import { appMentions, slack } from '@trigger.dev/slack'
import { stepCountIs, tool, type ModelMessage } from 'ai'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { requireEnv } from '../lib/env'
import { commentOnIssue, openPullRequest } from '../lib/github'
import { agentModel } from '../lib/model'
import { triageNote } from '../lib/triage-note'
import type { reproduceIssue } from './reproduce'
import { slackEvents } from './slack-endpoint'
import { MAX_ISSUES_PER_RUN, decodeTarget, encodeTarget, scheduledTriage, threadTag, type ReportItem, type TriageReport, type triageNow } from './triage'

const REPORT_PREFIX = '[Triage report]'
const RepoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'Use the owner/name form, e.g. acme/api')

/** The Slack thread this run answers in, so tools can tie schedules back to it. */
const thread = chat.local<{ chatId: string; projectRef: string }>({ id: 'thread' })

type ApprovedPlan = { id: string; summary: string; issues: number[] }

/** Read from the conversation on every turn, so it survives runs ending and resuming. */
const conversation = chat.local<{
  approvedPlan: ApprovedPlan | null
  appliedPlanIds: string[]
  report: TriageReport | null
}>({ id: 'conversation' })

const ReportAction = z.object({
  type: z.literal('triage-report'),
  repo: z.string(),
  selection: z.string(),
  skipped: z.array(z.number()),
  alreadyTriaged: z.array(z.number()),
  results: z.array(z.any()),
})

function textOf(message: ModelMessage) {
  if (typeof message.content === 'string') return message.content
  return message.content.map((part) => ('text' in part ? part.text : '')).join('')
}

function outputValue(output: unknown) {
  return output && typeof output === 'object' && 'value' in output ? (output as { value: unknown }).value : output
}

/** Find the latest report, the latest approved plan, and which plans were already applied. */
function readConversation(messages: ModelMessage[]) {
  let report: TriageReport | null = null
  const toolResults = new Map<string, unknown>()
  const appliedPlanIds: string[] = []

  for (const message of messages) {
    if (message.role === 'user') {
      const text = textOf(message)
      if (text.startsWith(REPORT_PREFIX)) report = JSON.parse(text.slice(REPORT_PREFIX.length))
    }
    if (message.role === 'tool') {
      for (const part of message.content) {
        if (part.type !== 'tool-result') continue
        const value = outputValue(part.output) as Record<string, unknown> | undefined
        toolResults.set(part.toolCallId, value)
        if (part.toolName === 'applyApprovedActions' && typeof value?.planId === 'string') {
          appliedPlanIds.push(value.planId)
        }
      }
    }
  }

  let approvedPlan: ApprovedPlan | null = null
  for (const message of messages) {
    if (message.role !== 'assistant' || typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type !== 'tool-call' || part.toolName !== 'requestApproval') continue
      const decision = toolResults.get(part.toolCallId) as { approved?: boolean } | undefined
      if (decision?.approved === true) {
        const input = part.input as { summary: string; issues: number[] }
        approvedPlan = { id: part.toolCallId, summary: input.summary, issues: input.issues }
      }
    }
  }

  return { report, approvedPlan, appliedPlanIds }
}

function scheduleKey(...parts: string[]) {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)
}

/**
 * Trigger.dev's timezone list uses some older IANA names (Asia/Calcutta, not
 * Asia/Kolkata). Map the current names people type to the ones it accepts.
 */
const LEGACY_TIMEZONES: Record<string, string> = {
  'Asia/Kolkata': 'Asia/Calcutta',
  'Asia/Kathmandu': 'Asia/Katmandu',
  'Asia/Ho_Chi_Minh': 'Asia/Saigon',
  'Asia/Yangon': 'Asia/Rangoon',
  'Europe/Kyiv': 'Europe/Kiev',
  'America/Nuuk': 'America/Godthab',
  'Atlantic/Faroe': 'Atlantic/Faeroe',
  'Pacific/Kanton': 'Pacific/Enderbury',
}

let supportedTimezones: Set<string> | undefined

async function resolveTimezone(timezone: string) {
  supportedTimezones ??= new Set((await schedules.timezones()).timezones)
  if (supportedTimezones.has(timezone)) return timezone
  const legacy = LEGACY_TIMEZONES[timezone]
  if (legacy && supportedTimezones.has(legacy)) return legacy
  return null
}

/** Slack thread titles: drop mentions, quote markers and list numbers from the first message. */
function threadTitle(prompt: string) {
  const clean = prompt
    .replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, '')
    .replace(/&gt;|&lt;|&amp;/g, ' ')
    .replace(/^[\s>]*(\d+\.\s*)?/, '')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean
}

const tools = {
  scheduleTriage: tool({
    description: 'Create a recurring schedule that checks a GitHub repo for new issues, reproduces each one in a fresh VM, and reports back in this Slack thread.',
    inputSchema: z.object({
      repo: RepoName,
      cron: z.string().describe("5-field cron expression, e.g. '0 9 * * 1' for 9am every Monday"),
      timezone: z.string().describe('IANA timezone, e.g. Europe/London. Use UTC when the user gave none.'),
    }),
    execute: async ({ repo, cron, timezone }) => {
      const scheduleTimezone = await resolveTimezone(timezone)
      if (!scheduleTimezone) {
        return { error: `The scheduler doesn't accept the timezone "${timezone}". Ask for a city or another IANA name.` }
      }
      const schedule = await schedules.create({
        task: scheduledTriage.id,
        cron,
        timezone: scheduleTimezone,
        externalId: encodeTarget({ repo, chatId: thread.chatId }),
        deduplicationKey: scheduleKey(thread.chatId, repo, cron),
      })
      return {
        scheduleId: schedule.id,
        runs: schedule.generator.description,
        timezone: schedule.timezone,
        nextRun: schedule.nextRun,
      }
    },
  }),

  listSchedules: tool({
    description: 'List the schedules created from this Slack thread.',
    inputSchema: z.object({}),
    execute: async () => {
      const mine = []
      for await (const schedule of schedules.list()) {
        if (schedule.task !== scheduledTriage.id || !schedule.externalId) continue
        const target = decodeTarget(schedule.externalId)
        if (target.chatId !== thread.chatId) continue
        mine.push({
          scheduleId: schedule.id,
          repo: target.repo,
          runs: schedule.generator.description,
          timezone: schedule.timezone,
          nextRun: schedule.nextRun,
          active: schedule.active,
        })
      }
      return { schedules: mine }
    },
  }),

  cancelSchedule: tool({
    description: 'Delete a schedule created from this Slack thread.',
    inputSchema: z.object({ scheduleId: z.string() }),
    execute: async ({ scheduleId }) => {
      const schedule = await schedules.retrieve(scheduleId)
      if (decodeTarget(schedule.externalId ?? undefined).chatId !== thread.chatId) {
        return { error: 'That schedule belongs to another thread.' }
      }
      await schedules.del(scheduleId)
      return { deleted: scheduleId }
    },
  }),

  runTriageNow: tool({
    description: `Triage issues in a repo right now instead of waiting for the schedule. Results arrive in this thread in a few minutes. Every selection field is optional and they combine with AND. With none set, it covers issues opened in the last 24 hours. Issues that were already triaged are skipped unless retriage is true. At most ${MAX_ISSUES_PER_RUN} issues per run.`,
    inputSchema: z.object({
      repo: RepoName,
      issueNumbers: z.array(z.number().int().positive()).optional().describe('Specific issues, e.g. [6, 9, 15]. Expand ranges like 6-9.'),
      latest: z.number().int().positive().optional().describe('Only the N most recently opened issues'),
      sinceHours: z.number().positive().optional().describe('Only issues opened in the last N hours'),
      labels: z.array(z.string()).optional().describe("Only issues with one of these labels, e.g. ['bug']"),
      excludeLabels: z.array(z.string()).optional().describe('Leave out issues with any of these labels'),
      search: z.string().optional().describe("Keywords to match in the title or body, e.g. 'postcode'"),
      retriage: z.boolean().optional().describe('True only when the user asks to re-triage or run issues again'),
    }),
    execute: async ({ repo, ...selection }) => {
      const handle = await tasks.trigger<typeof triageNow>('triage-now', { repo, chatId: thread.chatId, selection }, { tags: [threadTag(thread.chatId)] })
      return { started: true, runId: handle.id, selection }
    },
  }),

  triageStatus: tool({
    description: "Show the issues this thread's triage runs are reproducing right now, with each one's current step, plus the ones that finished in the last 24 hours.",
    inputSchema: z.object({}),
    execute: async () => {
      const inProgress = []
      const finished = []
      for await (const run of runs.list({
        taskIdentifier: ['reproduce-issue'],
        tag: threadTag(thread.chatId),
        from: new Date(Date.now() - 24 * 60 * 60 * 1000),
      })) {
        const issueTag = run.tags.find((tag) => tag.startsWith('issue_'))
        const entry = {
          issue: issueTag ? Number(issueTag.slice('issue_'.length)) : undefined,
          status: run.status,
          step: run.metadata?.step,
          verdict: run.metadata?.verdict,
          seconds: Math.round(run.durationMs / 1000),
          url: `https://cloud.trigger.dev/projects/v3/${thread.projectRef}/runs/${run.id}`,
        }
        if (run.isCompleted) finished.push(entry)
        else inProgress.push(entry)
        if (inProgress.length + finished.length >= 25) break
      }
      return { inProgress, finished }
    },
  }),

  // No execute: Slack shows Approve and Deny buttons and the run suspends until someone clicks.
  requestApproval: tool({
    description: 'Ask a human to approve opening fix PRs for issues whose fix was verified. Call it and stop. You get back { approved: boolean }.',
    inputSchema: z.object({
      summary: z.string().describe('Which PRs will open, which duplicates each one also closes, and any held back'),
      issues: z.array(z.number().int()).describe('Issues with a verified fix that are not duplicates'),
    }),
  }),

  applyApprovedActions: tool({
    description: 'Open the fix PRs from the most recently approved plan. Only works after an approval. Notes and labels are already on the issues.',
    inputSchema: z.object({}),
    execute: async () => {
      const { approvedPlan: plan, appliedPlanIds, report } = conversation
      if (!plan) return { error: 'Nothing has been approved. Call requestApproval first.' }
      if (appliedPlanIds.includes(plan.id)) return { error: 'That plan was already applied.' }
      if (!report) return { error: 'There is no triage report to act on.' }

      // Oldest issue first, so when two fixes change the same file the older issue gets the PR.
      const context: FixContext = { repo: report.repo, report, filesInPullRequests: new Map() }
      const outcomes = []
      for (const number of [...plan.issues].sort((a, b) => a - b)) {
        const item = report.results.find((result) => result.issueNumber === number)
        outcomes.push({ issue: number, ...(item ? await openFix(context, item) : { skipped: 'Not in the latest report' }) })
      }
      return { planId: plan.id, outcomes }
    },
  }),
}

type FixContext = {
  repo: string
  report: TriageReport
  /** Source file path -> the issue and PR that already change it in this plan. */
  filesInPullRequests: Map<string, { issue: number; pullRequest: number }>
}

/** Open the verified fix for one issue as a PR. Duplicates are closed by the original's PR. */
async function openFix(context: FixContext, item: ReportItem) {
  const { repo, report, filesInPullRequests } = context
  const n = item.issueNumber

  if (item.duplicateOf) return { skipped: `Duplicate of #${item.duplicateOf}, closed by its PR` }
  if (item.verdict !== 'confirmed' || !item.reproFailsOnOriginalCode || !item.fixPassesAllTests) {
    return { skipped: 'No verified fix' }
  }

  // Two PRs changing the same file would conflict. The older issue gets the PR.
  const clash = (item.changedSourceFiles ?? []).map((path) => filesInPullRequests.get(path)).find(Boolean)
  if (clash) {
    const url = await commentOnIssue(repo, n, `The fix for this changes the same code as #${clash.pullRequest} (for #${clash.issue}), so I'll open it once that merges.\n\n_Bugworks_`)
    return { action: `PR held back until #${clash.pullRequest} merges`, comment: url }
  }

  const duplicates = report.results.filter((other) => other.duplicateOf === n).map((other) => other.issueNumber)
  const run = await runs.retrieve<typeof reproduceIssue>(item.reproRunId)
  const pull = await openPullRequest(repo, {
    branch: `bugworks/issue-${n}`,
    title: `Fix #${n}: ${item.issueTitle}`,
    body: [
      [`Fixes #${n}`, ...duplicates.map((other) => `fixes #${other}`)].join(', ') + '.',
      '',
      triageNote(item, 'Checked in a fresh VM: the new test fails without this change, and the whole test suite passes with it.'),
    ].join('\n'),
    files: run.output?.files ?? [],
  })
  for (const path of item.changedSourceFiles ?? []) {
    filesInPullRequests.set(path, { issue: n, pullRequest: pull.number })
  }
  for (const issue of [n, ...duplicates]) {
    await commentOnIssue(repo, issue, `A fix is up for review in #${pull.number}.\n\n_Bugworks_`)
  }
  return { action: 'opened fix PR', pullRequest: pull.html_url, alsoCloses: duplicates }
}

const system = () => `You are Bugworks, a Slack agent for an engineering team. You watch GitHub repos for new issues and reproduce each one in a fresh sandbox VM.

Scheduling:
- When someone asks you to check a repo on a recurring basis, call scheduleTriage. Turn their words into a 5-field cron and an IANA timezone. If they gave no timezone, use UTC and say so.
- Confirm in one or two lines, including when it next runs. Use listSchedules and cancelSchedule when asked.
- When someone wants results now, call runTriageNow and say you'll post the report in this thread when the VMs finish. Map their words onto its selection: "the latest 3" is latest: 3, "issues 6 to 9" is issueNumbers: [6, 7, 8, 9], "bugs about postcodes" is labels: ["bug"] with search: "postcode", "from the last 2 days" is sinceHours: 48. Set retriage only when they ask to re-triage or run issues again.
- When someone asks what's being triaged or how it's going, call triageStatus. List in-progress issues with their current step and a link to the run, then mention anything that finished recently.

When a message starts with "${REPORT_PREFIX}", it holds the results of a triage run. Each issue already has its triage note (noteUrl) and repro label on GitHub.
- If there are no results, say so in one line, and mention any alreadyTriaged issues that were skipped (they can ask you to re-triage).
- If skipped is not empty, say those issues were left out because of the per-run limit.
- Otherwise write one line per issue: ✅ confirmed, ❓ needs info, 🚫 not a bug, or ⚠️ error, then the issue number linked to its noteUrl, and one sentence. For confirmed issues, say whether the fix was verified (the new test fails before the fix and the whole suite passes after), and mark duplicates ("same bug as #2").
- If alreadyTriaged is not empty, add one line saying those were skipped and can be re-triaged on request.
- If any confirmed issue has a verified fix and no duplicateOf, call requestApproval with those issues to open fix PRs. In the summary, name each PR and the duplicates it also closes. If two verified fixes change the same file (changedSourceFiles), say only the older issue's PR opens now. If there are none, don't ask for approval.

After requestApproval returns approved: true, call applyApprovedActions and share the PR links it returns. If it returns approved: false, acknowledge and do nothing.
Never say a PR was opened unless applyApprovedActions returned it.
Call the tools you need first, without commentary, then write one short reply. Today is ${new Date().toDateString()}.`

export const bugworks = chat.agent({
  id: 'bugworks',
  channels: [
    slack({
      id: 'slack',
      endpoint: slackEvents,
      token: () => requireEnv('SLACK_BOT_TOKEN'),
      startOn: appMentions(),
      title: (prompt) => threadTitle(prompt),
      approval: (call, { button }) => {
        const input = call.input as { summary?: string; issues?: number[] }
        const issues = (input.issues ?? []).map((n) => `#${n}`).join(', ')
        return {
          text: `Open fix PRs for ${issues}?`,
          blocks: [
            {
              type: 'section',
              text: { type: 'mrkdwn', text: `*Open these fix PRs?*\n${input.summary ?? ''}\n*Issues:* ${issues}` },
            },
            {
              type: 'actions',
              elements: [button({ text: 'Open PRs', style: 'primary', output: { approved: true } }), button({ text: 'Not now', output: { approved: false } })],
            },
          ],
        }
      },
    }),
  ],
  actionSchema: ReportAction,
  tools,
  onBoot: async ({ chatId, ctx }) => {
    thread.init({ chatId, projectRef: ctx.project.ref })
    conversation.init({ approvedPlan: null, appliedPlanIds: [], report: null })
  },
  // A triage run sends its report as an action. Turning it into a user
  // message keeps it in the history, and chat.turn() answers in the thread.
  onAction: async ({ action }) => chat.turn(`${REPORT_PREFIX}${JSON.stringify(action)}`),
  run: async ({ messages, tools, signal, streamText }) => {
    Object.assign(conversation, readConversation(messages))
    return streamText({
      model: agentModel(),
      system: system(),
      messages,
      tools,
      abortSignal: signal,
      stopWhen: stepCountIs(12),
    })
  },
})
