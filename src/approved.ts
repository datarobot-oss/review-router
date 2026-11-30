import { Octokit } from "./types";

export interface PullSnapshot {
  number: number;
  title: string;
  url: string;
  body: string;
  isDraft: boolean;
  mergeStateStatus: string;
  author: string;
  authorIsBot: boolean;
  labels: string[];
  /** The latest approving or change-requesting review of each reviewer with write access. */
  reviews: { login: string; state: string; submittedAt: string }[];
}

// A page of 100 with these fields returned an HTML error from the API.
const OPEN_PULLS_QUERY = `
  query ($owner: String!, $repo: String!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequests(states: OPEN, first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          number
          title
          url
          body
          isDraft
          mergeStateStatus
          author { login __typename }
          labels(first: 30) { nodes { name } }
          latestOpinionatedReviews(first: 20, writersOnly: true) {
            nodes { state submittedAt author { login } }
          }
        }
      }
    }
  }
`;

interface PullNode {
  number: number;
  title: string;
  url: string;
  body: string;
  isDraft: boolean;
  mergeStateStatus: string;
  author: { login: string; __typename: string } | null;
  labels: { nodes: { name: string }[] };
  latestOpinionatedReviews: {
    nodes: { state: string; submittedAt: string; author: { login: string } | null }[];
  };
}

interface OpenPullsPage {
  repository: {
    pullRequests: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: PullNode[];
    };
  };
}

function toSnapshot(node: PullNode): PullSnapshot {
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    body: node.body,
    isDraft: node.isDraft,
    mergeStateStatus: node.mergeStateStatus,
    // GitHub shows a deleted account as ghost.
    author: node.author?.login ?? "ghost",
    authorIsBot: node.author?.__typename === "Bot",
    labels: node.labels.nodes.map((l) => l.name),
    reviews: node.latestOpinionatedReviews.nodes.flatMap((r) =>
      r.author ? [{ login: r.author.login, state: r.state, submittedAt: r.submittedAt }] : []
    ),
  };
}

/** Reads every open PR of the repo. Errors propagate. */
export async function fetchOpenPulls(
  octokit: Octokit,
  owner: string,
  repo: string
): Promise<PullSnapshot[]> {
  const pulls: PullSnapshot[] = [];
  let after: string | null = null;
  do {
    const data: OpenPullsPage = await octokit.graphql<OpenPullsPage>(OPEN_PULLS_QUERY, {
      owner,
      repo,
      after,
    });
    const { nodes, pageInfo } = data.repository.pullRequests;
    pulls.push(...nodes.map(toSnapshot));
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after !== null);
  return pulls;
}

/**
 * The approval that makes a PR wait for a merge, or null when the PR is not in that state. A draft,
 * a bot's PR, a PR some team still has to review (its `Needs Review:` label is there) and a PR with
 * a standing request for changes are not. `approvedAt` is the latest approval, which starts a new
 * cycle when someone approves again.
 */
export function approvalOf(
  pull: PullSnapshot,
  needsReviewPrefix: string
): { approvedAt: string; approvers: string[] } | null {
  if (pull.isDraft || pull.authorIsBot) return null;
  if (pull.labels.some((l) => l.startsWith(`${needsReviewPrefix}:`))) return null;
  if (pull.reviews.some((r) => r.state === "CHANGES_REQUESTED")) return null;
  const approvals = pull.reviews.filter((r) => r.state === "APPROVED");
  if (approvals.length === 0) return null;
  // GitHub timestamps share one fixed format, so the later one sorts last as text.
  const approvedAt = approvals.map((r) => r.submittedAt).reduce((a, b) => (a > b ? a : b));
  return { approvedAt, approvers: approvals.map((r) => r.login) };
}
