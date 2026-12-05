import { Octokit } from "../../types";
import { MAX_MODULES } from "./go-report";
import { GoModuleChange } from "./gosum";

const GITHUB_HOST = "github.com";
// Hosts whose modules are all public, by the first element of the module path.
const PUBLIC_HOSTS = new Set([
  "golang.org",
  "google.golang.org",
  "cloud.google.com",
  "k8s.io",
  "sigs.k8s.io",
  "go.opentelemetry.io",
  "go.uber.org",
  "go.mongodb.org",
  "go.yaml.in",
  "gopkg.in",
  "go.etcd.io",
]);
// The characters of a GitHub owner or repository name. A module path comes from a pull request,
// so a name that isn't one never reaches the API URL.
const GITHUB_NAME = /^[A-Za-z0-9_.-]+$/;

function isGithubName(name: string | undefined): name is string {
  return name !== undefined && name !== "." && name !== ".." && GITHUB_NAME.test(name);
}

// One lookup per repository for the whole process, so a sweep over many pull requests doesn't
// repeat it. The key is `owner/repo` in lower case.
const repositories = new Map<string, boolean>();

/** Forgets the repositories looked up so far. Only tests need it: a run is one process. */
export function resetRepositoryLookups(): void {
  repositories.clear();
}

async function isPublicRepository(octokit: Octokit, owner: string, repo: string): Promise<boolean> {
  try {
    const { data } = await octokit.rest.repos.get({ owner, repo });
    return data.private === false;
  } catch {
    return false;
  }
}

/**
 * Sets `public` on each of the first MAX_MODULES changes, the ones that `describeGoDiffs` takes.
 * The flag is true when the module may be fetched from proxy.golang.org, false when its path might
 * name a private module. A module is public when the first element of its path is `github.com` and
 * the repository named by the next two elements is public, or when the first element is a host
 * whose modules are all public: `golang.org`, `google.golang.org`, `cloud.google.com`, `k8s.io`,
 * `sigs.k8s.io`, `go.opentelemetry.io`, `go.uber.org`, `go.mongodb.org`, `go.yaml.in`, `gopkg.in`
 * or `go.etcd.io`. Every other module is not public. A `github.com` path without an owner and a
 * repository name is not public and costs no API call. Any error from the repository lookup, such
 * as a 404, a 403, a 500 or a network failure, makes the repository not public. Asks the GitHub API
 * once for each repository in the whole process, compared without case, with the spelling it meets
 * first, and keeps the answer, including a failure, for later calls. Returns the changes in the
 * same order, leaves the changes past the limit as they are, and never throws.
 */
export async function markPublicModules(
  octokit: Octokit,
  changes: GoModuleChange[]
): Promise<GoModuleChange[]> {
  const marked: GoModuleChange[] = [];
  for (const change of changes.slice(0, MAX_MODULES)) {
    const [host, owner, repo] = change.path.split("/");
    let isPublic = PUBLIC_HOSTS.has(host);
    if (host === GITHUB_HOST && isGithubName(owner) && isGithubName(repo)) {
      const key = `${owner}/${repo}`.toLowerCase();
      let known = repositories.get(key);
      if (known === undefined) {
        known = await isPublicRepository(octokit, owner, repo);
        repositories.set(key, known);
      }
      isPublic = known;
    }
    marked.push({ ...change, public: isPublic });
  }
  return [...marked, ...changes.slice(MAX_MODULES)];
}
