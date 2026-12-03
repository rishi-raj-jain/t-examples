import { logger, runs, schedules, tags, task } from '@trigger.dev/sdk'
import { AgentChat } from '@trigger.dev/sdk/chat'
import { createHash } from 'node:crypto'
import { addLabels, commentOnIssue, getIssue, listOpenIssues, type ListedIssue } from '../lib/github'
import { triageNote } from '../lib/triage-note'
import { reproduceIssue, type ReproResult } from './reproduce'

/** The most issues one triage run reproduces. Each gets its own VM. */
export const MAX_ISSUES_PER_RUN = 30

/** What the agent's schedules store in `externalId`: which repo, and which Slack thread to answer in. */
export type ScheduleTarget = { repo: string; chatId: string }

export function encodeTarget(target: ScheduleTarget) {
  return JSON.stringify(target)
}

export function decodeTarget(externalId: string | undefined): ScheduleTarget {
  const target = JSON.parse(externalId ?? '{}') as Partial<ScheduleTarget>
  if (!target.repo || !target.chatId) throw new Error(`Schedule has no target: ${externalId}`)
  return target as ScheduleTarget
}

/** A short run tag for a repo, so earlier reproductions of its issues can be found. */
export function repoTag(repo: string) {
  return `repo_${createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 16)}`
}

/** A short run tag for a Slack thread, so the agent can find the runs it started. */
export function threadTag(chatId: string) {
  return `thread_${createHash('sha256').update(chatId).digest('hex').slice(0, 16)}`
}

/**
 * Which issues to triage. Every field is optional and they combine with AND.
 * With none set, a run covers issues opened in the last 24 hours.
 */
export type IssueSelection = {
  issueNumbers?: number[]
  latest?: number
  sinceHours?: number
  labels?: string[]
  excludeLabels?: string[]
  search?: string
  /** Include issues that were already triaged. Off unless someone asks to re-triage. */
  retriage?: boolean
}

/** Issues with a repro label, or a successful reproduction in the last 7 days. */
async function alreadyTriaged(repo: string, issues: ListedIssue[]) {
  const triaged = new Set(issues.filter((issue) => issue.labels.some((label) => label.startsWith('repro:'))).map((issue) => issue.number))
  for await (const run of runs.list({
    taskIdentifier: ['reproduce-issue'],
    tag: repoTag(repo),
    status: ['COMPLETED'],
    from: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
  })) {
    if (!run.tags.includes(repoTag(repo))) continue
    const issueTag = run.tags.find((tag) => tag.startsWith('issue_'))
    if (issueTag && run.metadata?.verdict && run.metadata.verdict !== 'error') {
      triaged.add(Number(issueTag.slice('issue_'.length)))
    }
  }
  return triaged
}

/** One issue's result as the agent sees it. Files stay on the run; `reproRunId` points to them. */
export type ReportItem = Omit<ReproResult, 'files' | 'diff'> & {
  reproRunId: string
  diffPreview?: string
  /** Source files the verified fix changes, so the agent can spot fixes that would conflict. */
  changedSourceFiles?: string[]
  /** The triage note posted on the issue. */
  noteUrl?: string
}

const VERDICT_LABELS = {
  confirmed: 'repro: confirmed',
  needs_info: 'repro: needs info',
  not_a_bug: 'repro: not a bug',
} as const

/** The status line for the note posted as soon as an issue is triaged. */
function triageStatus(item: ReportItem) {
  if (item.verdict !== 'confirmed') return undefined
  if (item.duplicateOf) return `Looks like the same bug as #${item.duplicateOf}.`
  if (item.reproFailsOnOriginalCode && item.fixPassesAllTests) {
    return 'A fix is verified in a fresh VM: the new test fails without it and the whole suite passes with it. The PR opens once someone approves it in Slack.'
  }
  return "Reproduced, but a fix wasn't verified yet."
}

export type TriageReport = {
  type: 'triage-report'
  repo: string
  selection: string
  /** Issues that matched but were left out because of MAX_ISSUES_PER_RUN. */
  skipped: number[]
  /** Issues that matched but were already triaged, so they were left out. */
  alreadyTriaged: number[]
  results: ReportItem[]
}

async function selectIssues(repo: string, selection: IssueSelection) {
  const hasLabel = (issue: ListedIssue, names: string[]) => issue.labels.some((label) => names.some((name) => label.toLowerCase() === name.toLowerCase()))

  let issues: ListedIssue[]
  if (selection.issueNumbers?.length) {
    const found = await Promise.all(selection.issueNumbers.map((number) => getIssue(repo, number)))
    issues = found.filter((issue): issue is ListedIssue => issue !== null)
  } else {
    issues = await listOpenIssues(repo)
    const noOtherFilter = !selection.latest && !selection.labels?.length && !selection.search
    const sinceHours = selection.sinceHours ?? (noOtherFilter ? 24 : undefined)
    if (sinceHours) {
      const since = Date.now() - sinceHours * 60 * 60 * 1000
      issues = issues.filter((issue) => issue.createdAt.getTime() >= since)
    }
  }

  if (selection.labels?.length) issues = issues.filter((issue) => hasLabel(issue, selection.labels!))
  if (selection.excludeLabels?.length) issues = issues.filter((issue) => !hasLabel(issue, selection.excludeLabels!))
  if (selection.search) {
    const words = selection.search.toLowerCase().split(/\s+/).filter(Boolean)
    issues = issues.filter((issue) => {
      const text = `${issue.title} ${issue.body}`.toLowerCase()
      return words.some((word) => text.includes(word))
    })
  }

  let skippedAsTriaged: number[] = []
  if (!selection.retriage) {
    const triaged = await alreadyTriaged(repo, issues)
    skippedAsTriaged = issues.filter((issue) => triaged.has(issue.number)).map((issue) => issue.number)
    issues = issues.filter((issue) => !triaged.has(issue.number))
  }

  if (selection.latest) issues = issues.slice(-selection.latest)

  return {
    issues: issues.slice(0, MAX_ISSUES_PER_RUN),
    skipped: issues.slice(MAX_ISSUES_PER_RUN).map((issue) => issue.number),
    alreadyTriaged: skippedAsTriaged,
  }
}

async function triage(target: ScheduleTarget, selection: IssueSelection) {
  const { repo, chatId } = target
  await tags.add(threadTag(chatId))
  const { issues, skipped, alreadyTriaged: triaged } = await selectIssues(repo, selection)
  logger.log('Selected issues', { repo, selection, issues: issues.map((issue) => issue.number), skipped, triaged })

  let results: ReportItem[] = []
  if (issues.length > 0) {
    // Each reproduction sees the earlier open issues, so it can flag duplicates.
    const openIssues = await listOpenIssues(repo)

    // Each issue gets its own run and VM. This run is checkpointed while it waits.
    const batch = await reproduceIssue.batchTriggerAndWait(
      issues.map((issue) => ({
        payload: {
          repo: issue.repo,
          number: issue.number,
          title: issue.title,
          body: issue.body,
          url: issue.url,
          author: issue.author,
          earlierIssues: openIssues.filter((other) => other.number < issue.number).map((other) => ({ number: other.number, title: other.title })),
        },
        options: {
          tags: [threadTag(chatId), repoTag(repo), `issue_${issue.number}`],
          // Runs wait in the VM queue two at a time, so give big batches time to drain.
          ttl: '2h',
        },
      })),
    )

    results = batch.runs.map((run, index) => {
      const issue = issues[index]!
      if (!run.ok) {
        return {
          reproRunId: run.id,
          issueNumber: issue.number,
          issueTitle: issue.title,
          issueUrl: issue.url,
          verdict: 'error',
          summary: `The reproduction run failed: ${String(run.error).slice(0, 300)}`,
          reproFailsOnOriginalCode: false,
          fixPassesAllTests: false,
        }
      }
      const { files, diff, ...rest } = run.output
      return {
        ...rest,
        reproRunId: run.id,
        diffPreview: diff?.slice(0, 1500),
        changedSourceFiles: files.map((file) => file.path).filter((path) => path.startsWith('src/')),
      }
    })
  }

  // Label each issue and post what was learnt right away. Only fix PRs wait
  // for approval in Slack, because they change the code.
  for (const item of results) {
    if (item.verdict === 'error') continue
    try {
      const labels: string[] = [VERDICT_LABELS[item.verdict]]
      if (item.duplicateOf) labels.push('duplicate')
      await addLabels(repo, item.issueNumber, labels)
      item.noteUrl = await commentOnIssue(repo, item.issueNumber, triageNote(item, triageStatus(item)))
    } catch (error) {
      logger.warn('Could not label or comment on the issue', { issue: item.issueNumber, error: String(error) })
    }
  }

  const report: TriageReport = {
    type: 'triage-report',
    repo,
    selection: JSON.stringify(selection),
    skipped,
    alreadyTriaged: triaged,
    results,
  }

  // Hand the report to the agent's session for this Slack thread. Its onAction
  // returns chat.turn(), so the agent writes the summary into that thread.
  const agentChat = new AgentChat({ agent: 'bugworks', id: chatId })
  const stream = await agentChat.sendAction(report)
  await stream.text()

  return { repo, issues: results.length, skipped: skipped.length }
}

export const scheduledTriage = schedules.task({
  id: 'scheduled-triage',
  maxDuration: 3600,
  run: async (payload) => {
    const target = decodeTarget(payload.externalId)
    const since = payload.lastTimestamp ?? new Date(payload.timestamp.getTime() - 24 * 60 * 60 * 1000)
    const sinceHours = (Date.now() - since.getTime()) / (60 * 60 * 1000)
    return triage(target, { sinceHours })
  },
})

export const triageNow = task({
  id: 'triage-now',
  maxDuration: 3600,
  run: async (payload: ScheduleTarget & { selection: IssueSelection }) => {
    return triage({ repo: payload.repo, chatId: payload.chatId }, payload.selection)
  },
})
