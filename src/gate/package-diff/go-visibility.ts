import { Octokit } from "../../types";
import { API_TIMEOUT_MS } from "./format";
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
  "go.etcd.io",
]);
const GOPKG_HOST = "gopkg.in";
// The last element of a gopkg.in path: a package name and a major version, such as `yaml.v3`.
const GOPKG_PACKAGE = /^(.+)\.v[0-9]+(?:-unstable)?$/;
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

/**
 * The GitHub owner and repository behind a module path, or undefined when the path names none:
 * `github.com/<owner>/<repo>/...`, `gopkg.in/<pkg>.vN` for `go-<pkg>/<pkg>`, and
 * `gopkg.in/<owner>/<pkg>.vN` for `<owner>/<pkg>`.
 */
function githubRepository(path: string): [string, string] | undefined {
  const [host, ...rest] = path.split("/");
  let owner: string | undefined;
  let repo: string | undefined;
  if (host === GITHUB_HOST) {
    [owner, repo] = rest;
  } else if (host === GOPKG_HOST && rest.length <= 2) {
    const name = GOPKG_PACKAGE.exec(rest[rest.length - 1] ?? "")?.[1];
    owner = rest.length === 2 ? rest[0] : `go-${name}`;
    repo = name;
  }
  return isGithubName(owner) && isGithubName(repo) ? [owner, repo] : undefined;
}

async function isPublicRepository(octokit: Octokit, owner: string, repo: string): Promise<boolean> {
  try {
    const { data } = await octokit.rest.repos.get({
      owner,
      repo,
      request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
    });
    return data.private === false;
  } catch {
    return false;
  }
}

/**
 * Returns copies of the first MAX_MODULES changes, the ones that `describeGoDiffs` takes, with
 * `public` set, then the other changes as they are, in input order. Doesn't modify `changes` and
 * never throws. `public` is true when the module may be fetched from proxy.golang.org: the first
 * element of its path is a host in PUBLIC_HOSTS, or the path names a public GitHub repository
 * through `github.com` or `gopkg.in`. Every other module is not public. A `github.com` or
 * `gopkg.in` path that names no valid GitHub repository is not public and costs no API call. Any
 * error from the repository lookup, such as a 404, a 403, a 500 or a network failure, makes the
 * repository not public. Asks the GitHub API once for each repository in the whole process,
 * compared without case, with the spelling it meets first, and keeps the answer, including a
 * failure, for later calls. Calls `timeIsUp` before each lookup. Once it returns true, a module
 * whose repository isn't known keeps `public` unset, and the lookup isn't made.
 */
export async function markPublicModules(
  octokit: Octokit,
  changes: GoModuleChange[],
  timeIsUp: () => boolean = () => false
): Promise<GoModuleChange[]> {
  const marked: GoModuleChange[] = [];
  for (const change of changes.slice(0, MAX_MODULES)) {
    let isPublic = PUBLIC_HOSTS.has(change.path.split("/")[0]);
    const repository = githubRepository(change.path);
    if (repository) {
      const [owner, repo] = repository;
      const key = `${owner}/${repo}`.toLowerCase();
      let known = repositories.get(key);
      if (known === undefined) {
        if (timeIsUp()) {
          marked.push({ ...change });
          continue;
        }
        known = await isPublicRepository(octokit, owner, repo);
        repositories.set(key, known);
      }
      isPublic = known;
    }
    marked.push({ ...change, public: isPublic });
  }
  return [...marked, ...changes.slice(MAX_MODULES)];
}

/**
 * The paths that `markPublicModules` marks public, asking it MAX_MODULES paths at a time so that
 * every path is classified. Never throws.
 */
export async function publicModulePaths(octokit: Octokit, paths: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let start = 0; start < paths.length; start += MAX_MODULES) {
    const chunk = paths.slice(start, start + MAX_MODULES);
    const marked = await markPublicModules(
      octokit,
      chunk.map((path) => ({ path, version: "", hash: "" }))
    );
    marked.filter((change) => change.public === true).forEach((change) => found.add(change.path));
  }
  return found;
}
