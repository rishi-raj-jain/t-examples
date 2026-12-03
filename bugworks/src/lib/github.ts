import { Octokit, type RestEndpointMethodTypes } from '@octokit/rest'
import type { IssueInput } from '../trigger/reproduce'
import { requireEnv } from './env'

type GitHubIssue = RestEndpointMethodTypes['issues']['get']['response']['data']

/** An Octokit client plus the owner and name from an `owner/name` repo string. */
function github(repo: string) {
  const [owner = '', name = ''] = repo.split('/')
  return { octokit: new Octokit({ auth: requireEnv('GITHUB_TOKEN'), userAgent: 'bugworks/1.0' }), owner, repo: name }
}

/** An issue plus the fields used to select it. */
export type ListedIssue = IssueInput & { createdAt: Date; labels: string[] }

function toListedIssue(repo: string, issue: GitHubIssue): ListedIssue {
  return {
    repo,
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    url: issue.html_url,
    author: issue.user?.login ?? 'ghost',
    createdAt: new Date(issue.created_at),
    labels: issue.labels.map((label) => (typeof label === 'string' ? label : (label.name ?? ''))),
  }
}

/** The newest open issues (not pull requests), oldest first. */
export async function listOpenIssues(repo: string, max = 100): Promise<ListedIssue[]> {
  const { octokit, ...target } = github(repo)
  const { data } = await octokit.rest.issues.listForRepo({ ...target, state: 'open', sort: 'created', direction: 'desc', per_page: Math.min(max, 100) })
  return data
    .filter((issue) => !issue.pull_request)
    .reverse()
    .map((issue) => toListedIssue(repo, issue))
}

/** One issue by number, open or closed. Returns null for pull requests and missing issues. */
export async function getIssue(repo: string, number: number): Promise<ListedIssue | null> {
  const { octokit, ...target } = github(repo)
  try {
    const { data } = await octokit.rest.issues.get({ ...target, issue_number: number })
    return data.pull_request ? null : toListedIssue(repo, data)
  } catch {
    return null
  }
}

export async function addLabels(repo: string, issue: number, labels: string[]) {
  const { octokit, ...target } = github(repo)
  await octokit.rest.issues.addLabels({ ...target, issue_number: issue, labels })
}

export async function commentOnIssue(repo: string, issue: number, body: string) {
  const { octokit, ...target } = github(repo)
  const { data } = await octokit.rest.issues.createComment({ ...target, issue_number: issue, body })
  return data.html_url
}

/**
 * Open a pull request from a new branch holding the given files as a single
 * commit on top of the default branch. No git checkout is needed.
 */
export async function openPullRequest(repo: string, options: { branch: string; title: string; body: string; files: { path: string; content: string }[] }) {
  const { octokit, ...target } = github(repo)
  const { data: repository } = await octokit.rest.repos.get(target)
  const base = repository.default_branch
  const { data: baseRef } = await octokit.rest.git.getRef({ ...target, ref: `heads/${base}` })
  const { data: baseCommit } = await octokit.rest.git.getCommit({ ...target, commit_sha: baseRef.object.sha })

  const { data: tree } = await octokit.rest.git.createTree({
    ...target,
    base_tree: baseCommit.tree.sha,
    tree: options.files.map((file) => ({ path: file.path, mode: '100644' as const, type: 'blob' as const, content: file.content })),
  })
  const { data: commit } = await octokit.rest.git.createCommit({ ...target, message: options.title, tree: tree.sha, parents: [baseCommit.sha] })

  // Use a fresh branch name if one from an earlier run is still there.
  let branch = options.branch
  try {
    await octokit.rest.git.createRef({ ...target, ref: `refs/heads/${branch}`, sha: commit.sha })
  } catch (error) {
    if ((error as { status?: number }).status !== 422) throw error
    branch = `${options.branch}-${Date.now().toString(36)}`
    await octokit.rest.git.createRef({ ...target, ref: `refs/heads/${branch}`, sha: commit.sha })
  }

  const { data: pull } = await octokit.rest.pulls.create({ ...target, title: options.title, head: branch, base, body: options.body })
  return pull
}
