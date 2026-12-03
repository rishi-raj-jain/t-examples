import exedev, { quote, type VM } from '@exedev/sdk'
import { logger, metadata, queue, task } from '@trigger.dev/sdk'
import { generateText, stepCountIs, tool } from 'ai'
import { posix } from 'node:path'
import { z } from 'zod'
import { requireEnv } from '../lib/env'
import { agentModel } from '../lib/model'

/**
 * Every reproduction gets its own exe VM. The Personal plan shares 2 vCPU
 * across all VMs, so at most two reproductions run at the same time.
 */
export const vmQueue = queue({ name: 'exe-dev-vms', concurrencyLimit: 2 })

export type IssueInput = {
  repo: string
  number: number
  title: string
  body: string
  url: string
  author: string
  /** Other open issues opened before this one, so the agent can spot duplicates. */
  earlierIssues?: { number: number; title: string }[]
}

export type ReproResult = {
  issueNumber: number
  issueTitle: string
  issueUrl: string
  verdict: 'confirmed' | 'needs_info' | 'not_a_bug' | 'error'
  summary: string
  rootCause?: string
  missingInfo?: string[]
  /** An earlier issue that reports the same bug. */
  duplicateOf?: number
  /** Earlier issues in the same code that are different bugs. */
  relatedTo?: number[]
  /** What the agent learnt, for the triage note on the issue. */
  findings?: string[]
  /** The pseudo path from the public API to where the behaviour comes from. */
  codePath?: string[]
  /** The approach to a fix in plain words, never code. */
  proposedFix?: string[]
  reproTestPath?: string
  /** Checked by code, not the model: the new test fails on the original source. */
  reproFailsOnOriginalCode: boolean
  /** Checked by code, not the model: the whole suite passes with the fix applied. */
  fixPassesAllTests: boolean
  failingOutput?: string
  diff?: string
  files: { path: string; content: string }[]
  vmName?: string
}

/** A list of short lines. Models sometimes send one string, or a JSON-encoded array, so accept both. */
function toLines(value: string): string[] {
  const trimmed = value.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parsed.map(String)
    } catch {
      // Not JSON after all: keep it as one line.
    }
  }
  return [value]
}

const Lines = z.union([z.array(z.string()), z.string()]).transform((value) => (Array.isArray(value) ? value : [value]).flatMap(toLines))

const VerdictSchema = z.object({
  verdict: z.enum(['confirmed', 'needs_info', 'not_a_bug']),
  summary: z.string().describe('One or two plain sentences for the Slack report'),
  reproTestPath: z.string().optional().describe('Path of the test that reproduces the bug, e.g. test/repro-issue-2.test.ts'),
  rootCause: z.string().optional().describe('The line or logic that causes the bug'),
  missingInfo: Lines.optional().describe('Specific questions for the reporter, when the verdict is needs_info'),
  duplicateOf: z.number().int().optional().describe('Only when an earlier issue is the same bug: same cause, and one fix closes both. Leave empty otherwise.'),
  relatedTo: z.array(z.number().int()).optional().describe('Earlier issues that touch the same code but are a different bug'),
  findings: Lines.describe('Two to four short facts you learnt: the input that triggers it, what happens versus what was expected, and why'),
  codePath: Lines.describe("The path from the public function to the cause, one hop per entry, e.g. ['parseOrder() in src/orders.ts', 'AddressSchema.postalCode', 'regex ^[A-Za-z0-9]{3,10}$']"),
  proposedFix: Lines.describe(
    "Steps for a fix in plain words, no code, e.g. 'Count business days instead of calendar days in estimateDelivery'. For not_a_bug, how the request could be supported. For needs_info, what you would check once the details arrive.",
  ),
})

type Verdict = z.infer<typeof VerdictSchema>

const IN_REPO = 'export PATH="$HOME/.bun/bin:$PATH"; cd ~/repo'

function lastChars(text: string, max = 4000) {
  return text.length > max ? `…${text.slice(-max)}` : text
}

/** Run a shell command inside the cloned repo and return its exit code and output. */
async function sh(vm: VM, command: string, timeoutSeconds = 120) {
  const result = await vm.ssh(`${IN_REPO} && timeout ${timeoutSeconds} bash -c ${quote(command)}`)
  return { exitCode: result.exitCode, output: lastChars(`${result.stdout}${result.stderr}`) }
}

/** Keep the model's file paths inside the repo. */
function repoPath(path: string) {
  const normalized = posix.normalize(path).replace(/^\.\//, '')
  if (normalized.startsWith('..') || normalized.startsWith('/')) {
    throw new Error(`Path must be inside the repo: ${path}`)
  }
  return normalized
}

async function setUpVm(vm: VM, repo: string) {
  const steps: [string, string][] = [
    ['Install Bun', 'curl -fsSL https://bun.sh/install | bash > /tmp/bun-install.log 2>&1'],
    ['Clone repo', `git clone --depth 1 ${quote(`https://github.com/${repo}.git`)} ~/repo`],
    ['Install dependencies', `${IN_REPO} && bun install --frozen-lockfile`],
    ['Run existing tests', `${IN_REPO} && bun test`],
  ]
  for (const [label, command] of steps) {
    metadata.set('step', label)
    const started = Date.now()
    const result = await vm.ssh(command)
    const output = lastChars(`${result.stdout}${result.stderr}`, 1500)
    logger.log(label, { exitCode: result.exitCode, seconds: (Date.now() - started) / 1000, output })
    if (result.exitCode !== 0) {
      throw new Error(`${label} failed with exit code ${result.exitCode}: ${output}`)
    }
  }
}

const SYSTEM = `You are a senior engineer reproducing a GitHub issue in a fresh Linux VM.
The repo is cloned and its dependencies are installed. Every command runs from the repo root.
Bun is the package manager and test runner.

Work through these steps:
1. Read AGENTS.md, then the source file the issue is about.
2. Decide what kind of issue it is:
   - A feature request, or behaviour that works as designed: call submitVerdict with "not_a_bug".
   - A report too vague to turn into a test (no input, no expected or actual result): do not guess. Call submitVerdict with "needs_info" and one to three specific questions for the reporter.
   - Otherwise, write a test at test/repro-issue-<number>.test.ts using the exact inputs and expected result from the issue. Run it with \`bun test test/repro-issue-<number>.test.ts\` and check it fails the way the issue describes.
3. Compare with the earlier open issues listed with the report. Set duplicateOf only if one is the same bug: same cause, and one fix would close both. If one touches the same code but is a different bug, put it in relatedTo instead. Reproduce it either way.
4. If the test passes on the current code, the bug does not reproduce: use "needs_info" and say what you tried.
5. If the test fails as described, make the smallest fix in src/. Then run \`bun test\` until every test passes, including the new one. Never edit existing tests.
6. Call submitVerdict exactly once, at the end. Fill in findings, codePath and proposedFix for every verdict: they become a note on the issue that teaches a maintainer what is going on. Describe the fix approach in words, never paste code.

Keep commands non-interactive. Do not commit, push or install new packages.`

export const reproduceIssue = task({
  id: 'reproduce-issue',
  queue: vmQueue,
  maxDuration: 900,
  retry: { maxAttempts: 1 },
  run: async (issue: IssueInput): Promise<ReproResult> => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(issue.repo)) {
      throw new Error(`Not a GitHub repo name: ${issue.repo}`)
    }

    const base = {
      issueNumber: issue.number,
      issueTitle: issue.title,
      issueUrl: issue.url,
      reproFailsOnOriginalCode: false,
      fixPassesAllTests: false,
      files: [],
    }

    const exe = exedev({ token: requireEnv('EXE_TOKEN'), userAgent: 'bugworks/1.0' })
    metadata.set('issue', issue.number).set('step', 'Starting a VM')
    const vm = await exe.new({ name: `repro-${issue.number}-${Date.now().toString(36)}` })
    logger.log('VM ready', { vm: vm.name })

    try {
      await setUpVm(vm, issue.repo)

      metadata.set('step', 'Reproducing with the model')
      let verdict: Verdict | undefined

      const tools = {
        runCommand: tool({
          description: 'Run a non-interactive shell command from the repo root. Returns the exit code and output.',
          inputSchema: z.object({ command: z.string() }),
          execute: async ({ command }) => sh(vm, command),
        }),
        readFile: tool({
          description: 'Read a file in the repo.',
          inputSchema: z.object({ path: z.string().describe('Path relative to the repo root') }),
          execute: async ({ path }) => sh(vm, `cat ${quote(repoPath(path))}`),
        }),
        writeFile: tool({
          description: 'Create or replace a file in the repo with the given content.',
          inputSchema: z.object({
            path: z.string().describe('Path relative to the repo root'),
            content: z.string(),
          }),
          execute: async ({ path, content }) => {
            await vm.writeFile(`repo/${repoPath(path)}`, content)
            return { written: repoPath(path) }
          },
        }),
        submitVerdict: tool({
          description: 'Report the result. Call exactly once, at the end.',
          inputSchema: VerdictSchema,
          execute: async (input) => {
            verdict = input
            return { recorded: true }
          },
        }),
      }

      const agentRun = await generateText({
        model: agentModel(),
        system: SYSTEM,
        prompt: [
          `Issue #${issue.number} in ${issue.repo}, opened by @${issue.author}`,
          `Title: ${issue.title}`,
          issue.body.slice(0, 6000),
          issue.earlierIssues?.length ? `Earlier open issues:\n${issue.earlierIssues.map((other) => `#${other.number} ${other.title}`).join('\n')}` : '',
        ].join('\n\n'),
        tools,
        // Stop once a verdict is recorded. An invalid submitVerdict call goes back to the model to fix.
        stopWhen: [() => verdict !== undefined, stepCountIs(30)],
        experimental_telemetry: { isEnabled: true, functionId: 'reproduce-issue' },
      })

      logger.log('Agent steps', {
        finishReason: agentRun.finishReason,
        steps: agentRun.steps.map((step) => ({
          finishReason: step.finishReason,
          tools: step.toolCalls.map((call) => call.toolName),
          text: step.text.slice(0, 300),
        })),
      })

      if (!verdict) {
        const lastStep = agentRun.steps.at(-1)
        return {
          ...base,
          vmName: vm.name,
          verdict: 'error',
          summary: `The agent stopped after ${agentRun.steps.length} steps without reporting a result (${lastStep?.finishReason ?? 'no steps'}).`,
        }
      }

      const result: ReproResult = { ...base, ...verdict, vmName: vm.name }

      // Check the model's claim in code: the test must fail on the original
      // source, and the whole suite must pass with the fix.
      if (verdict.verdict === 'confirmed' && verdict.reproTestPath) {
        metadata.set('step', 'Verifying the fix')
        const testPath = repoPath(verdict.reproTestPath)
        const srcChanged = (await sh(vm, 'git status --porcelain -- src')).output.trim().length > 0

        if (srcChanged) await sh(vm, 'git stash push -- src')
        const onOriginal = await sh(vm, `bun test ${quote(testPath)}`)
        if (srcChanged) await sh(vm, 'git stash pop')

        result.reproTestPath = testPath
        result.reproFailsOnOriginalCode = onOriginal.exitCode !== 0
        result.failingOutput = lastChars(onOriginal.output, 2500)

        if (srcChanged) {
          const fullSuite = await sh(vm, 'bun test')
          result.fixPassesAllTests = fullSuite.exitCode === 0
        }

        await sh(vm, 'git add --intent-to-add -A')
        result.diff = lastChars((await sh(vm, 'git diff')).output, 6000)

        const changed = (await vm.ssh(`${IN_REPO} && git diff --name-only`)).stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        for (const path of changed) {
          const bytes = await vm.readFile(`repo/${repoPath(path)}`)
          result.files.push({ path, content: new TextDecoder().decode(bytes) })
        }
      }

      metadata.set('step', 'Done').set('verdict', result.verdict)
      logger.log('Reproduction finished', {
        verdict: result.verdict,
        reproFailsOnOriginalCode: result.reproFailsOnOriginalCode,
        fixPassesAllTests: result.fixPassesAllTests,
        files: result.files.map((file) => file.path),
      })
      return result
    } finally {
      await vm.rm().catch((error) => logger.warn('Could not delete VM', { vm: vm.name, error: String(error) }))
    }
  },
})
