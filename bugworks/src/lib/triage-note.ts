import type { ReportItem } from '../trigger/triage'

const HEADINGS = {
  confirmed: '✅ Reproduced',
  needs_info: '❓ Needs more information',
  not_a_bug: '🚫 Not a bug',
  error: '⚠️ Could not finish',
} as const

/** The note left on every triaged issue: what was learnt, where it happens, and how to fix it. */
export function triageNote(item: ReportItem, status?: string) {
  const list = (lines: string[] | undefined, numbered = false) => (lines ?? []).map((line, index) => `${numbered ? `${index + 1}.` : '-'} ${line}`).join('\n')
  const sections = [
    `### Bugworks triage: ${HEADINGS[item.verdict]}`,
    item.summary,
    status ? `**Status:** ${status}` : '',
    item.findings?.length ? `**What I found**\n${list(item.findings)}` : '',
    item.relatedTo?.length ? `**Related:** ${item.relatedTo.map((other) => `#${other}`).join(', ')} (same code, different bug)` : '',
    item.codePath?.length ? `**Where it happens**\n${item.codePath.map((hop) => `\`${hop}\``).join(' → ')}` : '',
    item.missingInfo?.length ? `**Could you share**\n${list(item.missingInfo)}` : '',
    item.proposedFix?.length ? `**${item.verdict === 'confirmed' ? 'Proposed fix' : item.verdict === 'not_a_bug' ? 'How this could be supported' : "What I'll check next"}**\n${list(item.proposedFix, true)}` : '',
    item.reproTestPath && item.failingOutput
      ? `<details><summary>Reproduction: <code>${item.reproTestPath}</code> fails on the current code</summary>\n\n\`\`\`\n${item.failingOutput.slice(-1500)}\n\`\`\`\n</details>`
      : '',
    '_Triaged by Bugworks in a fresh VM. Fix PRs open after approval in Slack._',
  ]
  return sections.filter(Boolean).join('\n\n')
}
