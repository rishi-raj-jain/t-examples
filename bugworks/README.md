### Bugworks: a Slack agent that triages your GitHub issues while you sleep

New issues pile up faster than anyone can reproduce them. Some are real bugs, some are duplicates, some are feature requests, and a few only say "it's broken". Sorting them means cloning the repo, installing dependencies and writing a test for each one.

So I built an agent to do that part for me. You ask it in Slack to watch a repo, and on each run it reproduces every new issue in a fresh VM, writes up what it found on the issue, and asks before opening a fix PR. Here it is working on one issue:

<img src="docs/images/slack-triage-and-fix-pr.png" alt="A Slack thread where Bugworks triages issue 15, asks for approval to open a fix PR, and links the PR after it is approved" width="520" />

Here's the core loop, simplified:

```ts
const issues = await selectIssues(repo, selection)
const results = await reproduceIssue.batchTriggerAndWait(issues) // one VM per issue
await postTriageNotes(results) // a note and a label on every issue
await reportInSlackThread(results) // with an "Open PRs" button for verified fixes
```

### How it works

1. You @mention Bugworks in Slack: "check acme/api every weekday at 9am". It creates its own [Trigger.dev schedule](https://trigger.dev/docs/tasks/scheduled) and remembers which thread asked.
2. When the schedule fires, Bugworks picks the new issues and starts one run per issue, each in its own [exe VM](https://exe.dev/docs/what-is-exe).
3. In the VM it clones the repo, installs dependencies, and lets the model write a failing test and try a fix. The task then checks that the test fails on the original code and that the whole suite passes with the fix.
4. Each issue gets a triage note (what it found, where it happens, how to fix it) and a `repro:` label.
5. Bugworks posts a report in the same Slack thread, and clicking **Open PRs** opens one PR per verified fix.

### What you can say to it

- "check acme/api every weekday at 9am Asia/Kolkata"
- "triage issues 6 to 12 on acme/api now", "the latest 3", "bugs about postcodes", "anything from the last 2 days"
- "re-triage #15" (issues it already triaged are skipped otherwise)
- "what's being triaged right now?" (the current step for each issue, read from [run metadata](https://trigger.dev/docs/runs/metadata), with a link to its run)
- "list my schedules", "cancel that schedule"

Asking for status in a thread shows only the runs that thread started, so a fresh thread with nothing running looks like this:

<img src="docs/images/slack-triage-status.png" alt="Bugworks answering a status question in Slack with nothing being triaged in that thread" width="520" />

### Prerequisites

- Node.js 20 or later
- A [Trigger.dev](https://cloud.trigger.dev) account and project (the [quick start](https://trigger.dev/docs/quick-start) walks through creating one)
- An [exe](https://exe.dev/docs/what-is-exe) account with a plan (the [Personal plan](https://exe.dev/docs/billing/personal) is enough)
- A Slack workspace where you can install apps
- A GitHub repo to triage, or the [tidewater-fulfillment](https://github.com/rishi-raj-jain/tidewater-fulfillment) demo repo, which has planted bugs and 25 issues to try it on
- An OpenAI-compatible model endpoint (I used the [Neon AI Gateway](https://neon.com/docs/ai-gateway/overview) with `claude-haiku-5-5`)

## Step 0 - set up the project

Start by cloning the repo and installing its dependencies:

```bash
git clone https://github.com/rishi-raj-jain/bugworks.git && cd bugworks
npm install
```

Then copy the example env file, which has a comment next to every variable saying where to get it:

```bash
cp .env.example .env
```

Put your Trigger.dev project ref in `trigger.config.ts`, and your development secret key (`tr_dev_...`, from the [API keys page](https://trigger.dev/docs/apikeys)) in `.env` as `TRIGGER_SECRET_KEY`.

Model calls go through the Neon AI Gateway's OpenAI-compatible endpoint, so you don't need a separate key for each model provider. Follow the [AI Gateway quickstart](https://neon.com/docs/ai-gateway/get-started) to create a credential, or open **Connect** in the Neon Console, choose the **AI Gateway** tab and copy the snippet, then add `NEON_AI_GATEWAY_BASE_URL` and `NEON_AI_GATEWAY_TOKEN` to `.env`. To try a different model, set `AGENT_MODEL` to any ID from the [model catalog](https://neon.com/docs/ai-gateway/models).

## Step 1 - the sandbox VMs

[exe](https://exe.dev/docs/what-is-exe) gives you Linux VMs that boot in a few seconds and can be driven over an [HTTPS API](https://exe.dev/docs/https-api), which the [TypeScript SDK](https://github.com/boldsoftware/exe-sdk-js) wraps. Each issue gets a fresh VM, so reproductions can't affect each other, and the code they run is kept away from your secrets.

Add an SSH key to your account on the [security page](https://exe.dev/user/security), then create an API token that can only manage VMs with one tag:

```bash
ssh exe.dev ssh-key generate-api-key --label=bugworks --tag=issue-bot --cmds=new,ls,ssh,rm --exp=90d
```

Put the token in `.env` as `EXE_TOKEN`. It's scoped to the `issue-bot` tag, so it can't see or delete your other VMs.

The reproduction task creates a VM, sets it up, and always deletes it:

```ts
const exe = exedev({ token: requireEnv('EXE_TOKEN'), userAgent: 'bugworks/1.0' })
const vm = await exe.new({ name: `repro-${issue.number}-${Date.now().toString(36)}` })

try {
  await setUpVm(vm, issue.repo) // install Bun, clone, bun install, run the existing tests
  // ...the model reproduces the issue here
} finally {
  await vm.rm()
}
```

The Personal plan shares 2 vCPU across all VMs, so the task runs on a [queue](https://trigger.dev/docs/queue-concurrency) that allows two at a time. Raise `concurrencyLimit` in `src/trigger/reproduce.ts` if you have more capacity.

```ts
export const vmQueue = queue({ name: 'exe-dev-vms', concurrencyLimit: 2 })
```

## Step 2 - reproduce, then check the model's work

Inside the VM the model gets four tools: `runCommand`, `readFile`, `writeFile` and `submitVerdict`. It reads the code, writes `test/repro-issue-<number>.test.ts`, runs it, tries a fix, and reports one of `confirmed`, `needs_info` or `not_a_bug`, along with what it found and how to fix it.

Rather than trusting that verdict, the task checks it in code. When the model says "confirmed", the task stashes the fix, runs the new test against the original code, then runs the whole suite with the fix back in place:

```ts
if (srcChanged) await sh(vm, 'git stash push -- src')
const onOriginal = await sh(vm, `bun test ${quote(testPath)}`)
if (srcChanged) await sh(vm, 'git stash pop')

result.reproFailsOnOriginalCode = onOriginal.exitCode !== 0

if (srcChanged) {
  const fullSuite = await sh(vm, 'bun test')
  result.fixPassesAllTests = fullSuite.exitCode === 0
}
```

A fix is only offered as a PR when it passes both of those checks.

Every model call and tool call shows up in the run's trace in the Trigger.dev dashboard. The selected span here is the model running the reproduction test in the VM:

<img src="docs/images/trigger-run-trace.png" alt="Trigger.dev run trace for reproduce-issue, showing the VM setup steps, claude-haiku-5-5 model calls and tool calls, with a runCommand tool call selected that runs bun test on the reproduction test" width="800" />

The demo repo uses Bun, so the setup commands and checks call `bun install` and `bun test`. Change them in `src/trigger/reproduce.ts` for a repo that uses something else.

## Step 3 - fan out one run per issue

The triage task picks the issues and starts one reproduction per issue with [`batchTriggerAndWait`](https://trigger.dev/docs/triggering). While it waits, the parent run is checkpointed and uses no compute. In one of my runs, a 3-minute triage used about 35 seconds of it.

```ts
const batch = await reproduceIssue.batchTriggerAndWait(
  issues.map((issue) => ({
    payload: { ...issue, earlierIssues },
    options: { tags: [threadTag(chatId), repoTag(repo), `issue_${issue.number}`], ttl: '2h' },
  })),
)
```

Each reproduction also gets the list of earlier open issues, so it can flag duplicates. In the dashboard, the reproductions appear nested under `batchTriggerAndWait()` in the parent run:

<img src="docs/images/trigger-triage-fan-out.png" alt="Trigger.dev run trace for triage-now, with tags.set, runs.list, the selected issues and a reproduce-issue child run nested under batchTriggerAndWait" width="560" />

Once the batch finishes, every issue gets its note and label. Neither changes any code, so they don't wait for approval.

## Step 4 - GitHub access

Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for only the repo you want triaged, with these repository permissions, each set to **Read and write**:

- **Issues**, for the triage notes and labels
- **Pull requests**, to open fix PRs
- **Contents**, to create the fix branch and commit to it

Add it to `.env` as `GITHUB_TOKEN`. The VMs only clone the public repo and never get this token, since labels, comments and PRs are all made from the Trigger.dev task.

## Step 5 - connect Slack

The agent is a [`chat.agent`](https://trigger.dev/docs/ai-chat/overview) with the [Slack connector](https://trigger.dev/docs/webhooks/slack) from `@trigger.dev/slack`. Every Slack thread becomes a durable session, so the agent keeps the conversation even when replies come days apart.

```ts
const slackEvents = webhooks.endpoint.define({ id: 'slack', source: webhookSource() })

export const bugworks = chat.agent({
  id: 'bugworks',
  channels: [slack({ id: 'slack', endpoint: slackEvents, token: () => requireEnv('SLACK_BOT_TOKEN'), startOn: appMentions() })],
  tools,
  // ...
})
```

Next, start the dev server, which registers the Slack webhook endpoint in your Development environment:

```bash
npm run dev
```

Once it's running, set up the Slack app:

1. In the Trigger.dev dashboard, open **Webhooks**, then `slack`, and copy the **Webhook URL**.
2. Paste it into both `request_url` fields in `slack-manifest.yaml`.
3. At [api.slack.com/apps](https://api.slack.com/apps), create an app **From a manifest** and paste the file. Slack will say the URL isn't verified yet, which is expected until the endpoint has the app's signing secret.
4. Copy the app's **Signing Secret** into `.env` as `SLACK_SIGNING_SECRET`, and store it on the endpoint without printing it:

   ```bash
   npx trigger.dev webhooks set-secret slack --env dev --from-env SLACK_SIGNING_SECRET
   ```

5. Click **Verify** on the app's Event Subscriptions page, install the app, and copy the **Bot User OAuth Token** into `.env` as `SLACK_BOT_TOKEN`.
6. Invite the bot to a channel with `/invite @Bugworks (Dev)`.

Each Slack event then appears on the endpoint's page in the dashboard. Events that aren't meant for the bot, such as its own messages, are marked **Filtered**, and the rest start runs:

<img src="docs/images/trigger-webhook-endpoint.png" alt="The Slack webhook endpoint in the Trigger.dev dashboard, active with a ready signing secret, listing filtered and succeeded deliveries" width="800" />

Opening a delivery shows the Slack event and the run it started:

<img src="docs/images/trigger-webhook-delivery.png" alt="A succeeded Slack delivery in the Trigger.dev dashboard, showing the app_mention event and the session and run it was delivered to" width="800" />

## Step 6 - schedules the agent creates itself

When you ask for a recurring check, the agent calls a tool that creates a [Trigger.dev schedule](https://trigger.dev/docs/tasks/scheduled) at runtime. The schedule's `externalId` records the repo and the Slack thread, so the scheduled run knows where to report:

```ts
const schedule = await schedules.create({
  task: scheduledTriage.id,
  cron,
  timezone,
  externalId: encodeTarget({ repo, chatId: thread.chatId }),
  deduplicationKey: scheduleKey(thread.chatId, repo, cron),
})
```

When the run finishes, it sends the report into that thread's session with [`AgentChat`](https://trigger.dev/docs/ai-chat/server-chat). The agent's `onAction` turns it into a reply in the same thread:

```ts
const agentChat = new AgentChat({ agent: 'bugworks', id: chatId })
await (await agentChat.sendAction(report)).text()
```

## Step 7 - approve and open the PRs

The report has an **Open PRs** button for issues with a verified fix. Behind that button is a [tool with no `execute` function](https://trigger.dev/docs/webhooks/human-in-the-loop): the agent calls it, Slack shows the buttons, and the run suspends at no cost until someone clicks. The tool that opens the PRs refuses to run unless the latest plan in the thread was approved.

By the time someone clicks, the VM that found the fix has already been deleted. Before deleting it, the reproduction run read every changed file back and returned them as its output, so opening a PR starts by fetching them from the run:

```ts
const run = await runs.retrieve<typeof reproduceIssue>(item.reproRunId)
const pull = await openPullRequest(repo, {
  branch: `bugworks/issue-${n}`,
  title: `Fix #${n}: ${item.issueTitle}`,
  body: [[`Fixes #${n}`, ...duplicates.map((other) => `fixes #${other}`)].join(', ') + '.', '', triageNote(item, verifiedStatus)].join('\n'),
  files: run.output?.files ?? [],
})
```

`openPullRequest` in `src/lib/github.ts` creates the `bugworks/issue-<number>` branch from the default branch, commits each file through GitHub's contents API, and opens the PR. What ends up on GitHub:

- The PR contains the fix in `src/` and the reproduction test from `test/`, so the regression test lands with the fix.
- The body starts with something like "Fixes #1, fixes #19.", so merging the PR closes the issue and its duplicates. Below that is the same triage note as on the issue.
- The issue and each duplicate get a short comment pointing to the PR.
- Duplicates and issues without a verified fix don't get a PR of their own.
- If two fixes change the same file, only the older issue gets a PR, and the other gets a comment saying it will follow once that one merges.

## Now try it

Post this in the channel you invited the bot to:

```
@Bugworks (Dev) triage issues 1 to 5 on rishi-raj-jain/tidewater-fulfillment
```

A few minutes later each issue has a triage note and the thread has the report. While it runs, ask "what's being triaged right now?" to see where each issue is.

## Deploy

Add the variables from `.env` to the **Production** environment (the Environment Variables page in the dashboard, or `npx trigger.dev env set`), then deploy:

```bash
npx trigger.dev deploy
```

Production gets its own webhook URL and signing secret, and a Slack app can only point at one URL, so I use a second app for production with `slack-manifest.prod.yaml` and set its secret with `--env prod`.
