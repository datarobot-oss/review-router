# Review Router gate

The gate is a required status check named `Bouncer`, posted by a GitHub App. It replaces GitHub's required approvals on a branch ruleset, so a repository can merge trusted automation, such as Dependabot, without a person and still require one approval for everything else.

A separate Gate App posts the check, and the ruleset requires it from that App only. The Gate App's key is out of reach of a workflow on a branch. The Review Router App never posts `Bouncer`. See [Run the gate under its own App](#run-the-gate-under-its-own-app).

## How the gate decides

The gate posts one result per pull request head commit. The result is `success`, `action_required`, or a pending run. Both `neutral` and `skipped` satisfy a required check, so the gate never posts them.

A pull request that waits for an approval shows a pending `Bouncer` run, which blocks the merge like any pending required check and shows a yellow dot, not a red cross. `action_required` stays for a change request and for an error. A merge queue entry that lacks an approval gets `action_required`, so the queue fails it at once instead of holding the queue until its timeout.

The gate checks these rules in order:

1. A person with write access whose latest review requests changes blocks the pull request.
2. A person approves the pull request when all of these hold:
   - The reviewer has write or admin access and is a user, not an App or a bot.
   - The review is on the current head commit.
   - The reviewer is not the author, did not author or commit any commit in the pull request, and never pushed to its branch. The push history comes from the repository activity feed, because commit emails can name anyone.
3. A policy family passes the pull request without a review when every rule of the family holds.
4. Otherwise the pull request waits for a person.

An error while reading the pull request posts `action_required` with the reason, so the gate fails closed. When the error happens before the pull request is read, the gate replaces an earlier result on that commit. A commit with no result stays blocked by the missing required check.

### Dependabot family

The family passes a pull request when all of these hold:

- The author is `dependabot[bot]`, and the branch is a `dependabot/` branch of the same repository.
- Every commit has the author `dependabot[bot]`, the committer `web-flow`, and a verified signature.
- Only `dependabot[bot]` pushed to the branch. Any token with write access can create a commit that looks like Dependabot's, so the push history is the proof.
- No changed file is under `.github/`, except a workflow change that only moves the refs of the updated actions. See [GitHub Actions](#github-actions).
- Every changed file, including the previous name of a renamed file, matches `allowed_paths`.
- The pull request changes at most `max_changed_files` files.
- Every dependency in the commit metadata passes the dependency settings and rules below. A grouped update passes only when each of its dependencies does. A commit whose metadata is missing or unreadable sends the whole pull request to a person.
- No new version is one that OSV lists as malicious. See [Known advisories](#known-advisories).
- Every new version is old enough and kept the provenance of the previous version. See [Release age and provenance](#release-age-and-provenance).

An account that pushes to the Dependabot branch moves the pull request to the approval rule. That includes a person, a merge commit from the **Update branch** button, and an automation that commits to the branch, such as a CI job that rebuilds generated files.

A pull request the family passes needs no reviewer, so the Review Router doesn't route it: no `Ready for Review` label, ownership comment, Slack message or reminder, even with `dependabot.auto_label` on. When a pull request opens or gets a push and the gate waits for a person, the Review Router adds the label and routes it as usual. Its welcome comment says why the update needs a review and how to merge it, with the reasons from the `Bouncer` result. A later push updates them. The scheduled run does the same for a pull request the gate stops passing without a push, such as after a policy change on the default branch, if nobody routed it before.

## Enable the gate

A repository joins the gate when its default branch holds `.github/review-router.yml`, or when a ruleset on the default branch requires `Bouncer`. The gate reads the policy from the default branch only, so a pull request can't change the rules it is judged by.

Create `.github/review-router.yml` on the default branch:

```yaml
dependabot:
  allowed_paths:
    - requirements/**
    - Dockerfile
  max_changed_files: 10
  defaults:
    update_types: [patch, minor]
    min_compatibility: 70
  rules:
    - match: { dependency: "@types/*" }
      update_types: [patch, minor, major]
      min_compatibility: 0
    - match: { dependency: cryptography }
      action: human
```

| Key                 | Default   | Description                                                                                                                                                                                                                       |
| ------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowed_paths`     | none      | Glob patterns for the files the pull request may change. `*` stays in one directory, `**` spans directories. An empty list turns the family off. Files under `.github/` pass only as [GitHub Actions](#github-actions) describes. |
| `max_changed_files` | `10`      | Largest number of changed files. A renamed file counts once.                                                                                                                                                                      |
| `defaults`          | see below | The risk settings for every dependency.                                                                                                                                                                                           |
| `rules`             | none      | Ordered overrides for dependencies that match.                                                                                                                                                                                    |

An unknown key inside `dependabot` is an error, so a typo can't silently remove a limit. Unknown keys at the top of the file are ignored, so a newer file still parses.

### Dependency settings

Set these in `defaults`, or in a rule to change them for the dependencies it matches. A rule changes only the settings it lists.

| Setting                 | Default                               | Description                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ecosystems`            | `[npm_and_yarn, pip, uv, go_modules]` | Dependabot ecosystems that pass. Write the name from `dependabot.yml` (`npm`, `gomod`, `github-actions`) or from the `dependabot/<ecosystem>/` branch. An unknown name is an error. Others, such as `docker` and `github_actions`, go to a person until listed. |
| `update_types`          | `[patch, minor]`                      | Sizes of version bump that pass: `patch`, `minor`, `major`. Also valid directly under `dependabot` as a shorthand for `defaults.update_types`.                                                                                                                  |
| `dependency_types`      | all three                             | Kinds that pass: `direct:production`, `direct:development`, `indirect`.                                                                                                                                                                                         |
| `min_compatibility`     | `70`                                  | Lowest Dependabot compatibility score (the badge in the pull request body), 0 to 100. `0` turns the score off.                                                                                                                                                  |
| `unknown_compatibility` | `human`                               | What happens when no score exists: `human` or `pass`.                                                                                                                                                                                                           |
| `unknown_update_type`   | `derive`                              | When the metadata has no update type, `derive` it from the two versions, or send the dependency to a `human`. Indirect dependencies and some security updates have none.                                                                                        |
| `zero_minor_is_major`   | `true`                                | Count a minor bump below version 1.0 as a major bump.                                                                                                                                                                                                           |
| `allow_prerelease`      | `false`                               | Pass a prerelease version. A hyphen after the numbers (`1.0.0-M1`, `21-ea`, a Go pseudo-version), a suffix such as `2.0.0b1`, and words such as `.dev` all count.                                                                                               |
| `min_release_age`       | `3`                                   | Fewest days since the new version was published, 0 to 365. `0` turns the age check off. See [Release age and provenance](#release-age-and-provenance).                                                                                                          |
| `unknown_release_age`   | `human`                               | What happens when the publish time is unknown: `human` or `pass`.                                                                                                                                                                                               |
| `provenance_change`     | `human`                               | What happens when the new version has no provenance while the previous version had it, or names another source repository: `human` or `pass`.                                                                                                                   |

The gate builds the score lookup from the dependency name, ecosystem and the two versions, so grouped updates get a score too. It asks `dependabot-badges.githubapp.com` for at most 30 dependencies per pull request and only when a setting needs the score. It sends a Go module only when the Go diff counts it as public, so other Go modules have no score. A failed or missing answer counts as no score. A runner that can't reach that host sends every dependency to a person, unless `min_compatibility` is `0`, `unknown_compatibility` is `pass`, or a rule passes the dependency. After 3 failed requests in a row the gate stops asking for the rest of the run, and it never follows a redirect.

### Rules

A rule has a `match`, and either an `action` or settings. A `match` takes `dependency` (a name glob where `*` also matches a slash, compared without case and with `-`, `_` and `.` alike for pip and uv, and exactly for other ecosystems), `ecosystem`, `dependency_type`, `update_type` and `group`. Every key of a match must hold.

The gate decides each dependency in this order:

1. If any matching rule has the action `human`, the dependency goes to a person, wherever that rule sits.
2. Otherwise the first matching rule decides. The action `pass` passes the dependency without the risk settings. Settings replace the defaults they name.
3. With no matching rule, the defaults apply.

The check summary names the rule that decided each dependency.

Rules change the risk settings only. They never change who may be the author, the push history, the commit signatures, the `.github/` block, `allowed_paths`, or the hold on a malicious version.

A policy file with an error leaves the repository in the gate with no family. Approvals by a person still pass.

### GitHub Actions

Dependabot updates an action by changing the `uses:` lines that name it. A changed file under `.github/` passes only when all of these hold:

- Every dependency of the update is in the `github_actions` ecosystem.
- The file is modified, not added, removed or renamed, and GitHub lists its patch. GitHub leaves out the patch of a large file.
- Each changed line replaces a `uses:` line of an updated action in place. The indentation and the action stay the same, and only the ref and its comment change.
- The ref and the comment hold letters, digits and a few punctuation characters, so a line of a `run:` script that looks like a `uses:` line can't gain shell syntax.
- The file matches `allowed_paths`.

Any other change under `.github/` goes to a person.

GitHub owns the `actions` and `github` organizations, and their actions already run as part of the runner's trust boundary. In this policy, rules allow their major updates, and other actions keep patch and minor updates:

```yaml
dependabot:
  allowed_paths: [".github/workflows/*.yml"]
  defaults:
    ecosystems: [github_actions]
  rules:
    - match: { dependency: "actions/*" }
      update_types: [patch, minor, major]
    - match: { dependency: "github/*" }
      update_types: [patch, minor, major]
```

An attack on an action usually moves an existing tag to a new commit and leaves the release as it was, so the gate dates the commit that the pull request pins, not the release. For each of at most 10 actions, it reads the pinned commit of the new and the previous version from the patch and asks GitHub about it:

- A signed commit counts from the later of the time GitHub verified its signature and its release. An unsigned commit counts from its release when the release is immutable. Any other commit has an unknown publish time and follows `unknown_release_age`, because the committer sets the commit dates and the tag of a mutable release can move.
- A pinned commit that the version's tag doesn't name goes to a person under `provenance_change: human`. So does a new version that lost a trait the previous version had: a signed commit, an immutable release, or a commit in the history of the default branch.
- An action whose patches pin different commits in different files, or whose commit GitHub can't find, has unknown facts.

The [Known advisories](#known-advisories) check asks the GitHub Advisory Database about actions.

### Release age and provenance

Most malicious versions on npm and PyPI are found and removed within days. A version published with a stolen maintainer token usually lacks the provenance that the earlier versions had. For each pip, uv, npm or Go dependency, the gate asks [deps.dev](https://deps.dev) when the new version was published and which verified provenance the new and the previous version have. For actions, see [GitHub Actions](#github-actions).

- A new version younger than `min_release_age` waits. The `Bouncer` result says when the version is old enough. The scheduled run passes the pull request after that time if nothing else holds it, so set a schedule (see [Add the workflows](#add-the-workflows)). The Review Router doesn't route a pull request that only waits for time. Its welcome comment says when the gate passes it and that it doesn't need a review. A later push that lets the gate pass it updates the comment. The scheduled run doesn't edit comments, so when it passes the pull request, the comment keeps the time it named. A person with write access can approve it sooner.
- A bump that fixes a known vulnerability doesn't wait when the fix itself is younger than `min_release_age`. The gate counts a fix when OSV lists an advisory for the previous version and not for the new one, and dates it by the version that fixed it in the previous version's release line. A fix out longer than that still waits for the new version to age, since the repository could have taken it earlier. The gate reads at most 10 such advisories per pull request, and a version it can't place in a range, such as a prerelease, counts as no fix. The summary names the advisory.
- A new version without provenance, when the previous version had it, goes to a person. So does a new version whose provenance names another source repository than the previous version's, or a repository the gate can't read. Go modules have no provenance, so only their age counts.
- deps.dev misses the provenance of some npm versions. When it lists none for an npm version, the gate reads the SLSA provenance statement that the npm registry holds for that exact version, and takes the source repository from it.
- For npm, the gate also reads the npm user that published each version from the registry. When another user published the new version, the `Bouncer` summary shows a warning. The warning doesn't change the decision, because packages with several maintainers change publishers often.

A rule with the action `pass` skips these checks, like the other settings. A package from a private index or registry has no publish time on deps.dev, so it goes to a person under `unknown_release_age: human`. Set `unknown_release_age: pass` in a rule for those names:

```yaml
dependabot:
  rules:
    - match: { dependency: "corp-*" }
      unknown_release_age: pass
```

The gate looks up at most 50 dependencies per pull request, in batches of 10, and only when a setting needs the facts. A dependency past that limit has an unknown publish time. It sends a Go module only when the Go diff counts it as public. A failed lookup counts as an unknown fact: an unknown publish time follows `unknown_release_age`, and unknown provenance passes. After 3 failed requests in a row to `api.deps.dev` or `registry.npmjs.org`, the gate stops asking that host for the rest of the run. A package or version the host doesn't know isn't a failed request. The gate never follows a redirect.

### Known advisories

For each pip, uv, npm or Go dependency of a Dependabot pull request, the gate asks [OSV](https://osv.dev) which advisories list the new version. OSV gathers the GitHub Advisory Database, the advisory databases of PyPI and Go, and the OpenSSF malicious packages feed.

- A new version with a malicious package advisory, an ID that starts with `MAL-`, goes to a person whatever the rules say. The check summary names the advisory.
- A known vulnerability doesn't change the decision. The details of the `Bouncer` result list the advisory IDs of each new version. To block a pull request on a vulnerability, use the [dependency review action](https://github.com/actions/dependency-review-action).

The gate sends one request per pull request, with the name, ecosystem and new version of at most 100 dependencies. When the release age check is on, a second request asks about the previous version of each of those dependencies, to find the vulnerabilities a bump fixes. A pull request that updates more than 100 dependencies goes to a person. It sends a Go module only when the Go diff counts it as public (see [Package diff](#package-diff)). The names of pip, uv and npm packages reach OSV even when they come from a private index or registry. A failed or slow request counts as no advisory: the decision goes on without it, and the details list the dependencies that weren't checked. After 3 failed requests in a row the gate stops asking for the rest of the run, and it never follows a redirect.

OSV can't place a version of an action in a range, so for at most 10 actions per pull request the gate asks the [GitHub Advisory Database](https://github.com/advisories) instead, through the GitHub API. GitHub has no malicious package advisories for actions, and files a compromised action under CWE-506, embedded malicious code. An advisory with that CWE goes to a person whatever the rules say, like a `MAL-` ID. The fresh fix rule of [Release age and provenance](#release-age-and-provenance) doesn't apply to actions.

### Package diff

For a Dependabot pull request that updates pip, uv or npm packages, Go modules or GitHub Actions, the gate adds a package diff to the details of the `Bouncer` result. The diff is a report: it doesn't change the decision. The details hold one section for each ecosystem.

For each pip or uv package, the gate downloads the wheel of the previous and of the new version from PyPI and compares them:

- **Public API**. Functions and classes defined in a module, and the methods of those classes, that the new version removes or adds, or whose parameters change. Names that start with `_` don't count, except `__init__`. Nothing in a module or package whose name starts with `_` counts, so a name that `__init__.py` imports from a private module isn't part of the diff.
- **New capability uses**. A use is an import of a process, network, native code or deserialization module, such as `subprocess`, `socket`, `requests`, `ctypes` or `pickle`. A call to `eval`, `exec`, `compile`, `__import__` or an `os` process function such as `os.system` is also a use. The diff lists the files that make a use in the new version but not in the previous one, and marks a use that is new to the package. A use counts as new to the package only when the gate read every Python file of the previous version.
- **Startup hooks**. New `.pth` files at the top of site-packages. Python runs their `import` lines at every start.

The gate reads the wheels as data and runs no package code. It prefers a pure Python 3 wheel and falls back to the Linux x86-64 CPython wheel of the highest Python version, then to a Linux x86-64 Python 3 wheel with no ABI tag, such as the binary wheel of ruff. It checks each download against the hash that PyPI lists and never follows a redirect.

The diff covers at most 10 packages per pull request. Five minutes after its first package diff, a run stops, even in the middle of a package, and reports the packages left as not checked. A scheduled run that reports on many pull requests then still ends well inside the 10-minute job timeout. The gate doesn't read a wheel over 50 MiB, a Python file over 2 MiB, or a wheel with more than 20,000 entries or more than 100 MiB of Python files. The diff names each Python file whose uses it couldn't check because the file was too large to read.

A package that the gate can't check shows the reason instead of a diff, for example a package that isn't on PyPI. For a package from a private index, the gate looks up the same name on PyPI. The name and versions reach PyPI. If PyPI has a public package of that name, the gate compares that package instead.

The gate's Python parser recovers from syntax it doesn't know. The diff names each file that didn't fully parse and leaves its definitions out of the comparison.

For a Dependabot pull request that updates npm packages, the gate reads `package-lock.json` at the base and at the head of the pull request through the GitHub API. It checks each package that the lockfile adds or moves to another version, not only the packages that Dependabot names. A grouped pull request that changes lockfiles in several directories is read lockfile by lockfile, and a package change with the same previous and new version in more than one lockfile is checked once. If the base branch moved after Dependabot opened the pull request, the head lockfile differs from the base lockfile in packages that the pull request doesn't change, and the diff checks those packages too.

The gate reads at most 10 changed lockfiles per pull request, in path order. If the pull request changes no `package-lock.json`, or a lockfile can't be read, isn't valid JSON, has no `packages` map (lockfile version 1), is over 32 MiB or is over the limit of 10, the gate also checks the bumps that Dependabot names. It does the same if the pull request changes a `yarn.lock`, `pnpm-lock.yaml`, `npm-shrinkwrap.json`, `bun.lock` or `bun.lockb` file, which the gate doesn't read. The job log names each lockfile that the gate doesn't use and says why. The gate doesn't check a named bump if a lockfile that it read resolves a package with the same name, or in the same scope, from another registry. Without such a lockfile the gate can't tell which registry a package comes from, so it assumes the public one. If the package comes from a private registry, its name and versions reach the public registry, the same as in the Python diff.

For each package, the gate downloads the registry manifest and the tarball of the previous and of the new version from `registry.npmjs.org` and compares them. A package that is new to the lockfile has no previous version, so the diff lists every fact of the package and always gives it a heading. Any other package with nothing to report appears only in one summary line. A copy of a package that the base lockfile already has, for example a nested copy at a new version, is compared with that copy:

- **Install scripts**. A `preinstall`, `install` or `postinstall` script that the new version adds, or whose command changes. The diff says which of the two. npm 12 blocks install scripts of dependencies unless a repository allows them. The report matters most for repositories on an older npm and for packages that a repository allows.
- **Provenance and publisher**. A version that has no provenance while the previous version had it. A version that another npm user publishes while the previous version came from GitHub Actions trusted publishing. The diff names the user.
- **New dependencies**. Names in `dependencies` or `optionalDependencies` that the previous version doesn't list.
- **New capability uses**. A use is a `require`, `import` or `import()` of a process, network or dynamic code module: `child_process`, `cluster`, `worker_threads`, `net`, `http`, `https`, `http2`, `dgram`, `tls`, `dns` or `vm`, with or without the `node:` prefix. A call to `eval` or `new Function` is also a use. The diff lists the files that make a use in the new version but not in the previous one, and marks a use that is new to the package. A use counts as new to the package only when the gate read every script of the previous version.
- **New network hosts**. Hosts of `http` and `https` URLs in the string and template literals of the code. Hosts that are reserved for examples and tests, such as `localhost`, `example.com` and names that end in `.test`, don't count.
- **Obfuscated and native code**. New files that hold `_0x` identifiers, and new `.node` and `.wasm` files.

The gate reads the tarballs as data and runs no package code. It parses `.js`, `.cjs` and `.mjs` files with a JavaScript parser and writes nothing to disk. It checks each download against the `sha512` integrity hash in the manifest, never follows a redirect, and refuses a tarball that `registry.npmjs.org` doesn't host. It checks the declared download size before it reads the body, and it stops reading a body once it passes 50 MiB.

The gate checks only the packages that the lockfile resolves from `https://registry.npmjs.org/`. It lists any other package as not checked and sends nothing about it to the registry, so the name of a private package doesn't leave the repository. When the base lockfile resolved the previous version from another registry, the gate doesn't download that version and reports the move.

The npm diff covers at most 30 packages per pull request and reports the rest as not checked. It shares the five-minute limit with the other diffs. Once the limit has passed, the gate reads no lockfile and the job log says so. The gate doesn't read a tarball over 50 MiB, a script over 2 MiB, or a tarball with more than 20,000 entries or more than 100 MiB of files. The diff names each script whose uses it couldn't check because the script was too large to read. It also names each script of the new version that doesn't fully parse, except a script that failed to parse in the previous version too.

For a Dependabot pull request that updates Go modules, the gate reads `go.sum` at the base and at the head of the pull request through the GitHub API. It checks each module that a `go.sum` adds or moves to another version, not only the modules that Dependabot names. A module with no zip line in the base `go.sum` is new, as is every module of a `go.sum` that doesn't exist at the base. The diff lists every fact of a new module and always gives it a heading. For any other change, the diff compares the new version with the highest version that the base `go.sum` lists for the module. A version that the base `go.sum` lists is not a change, even when the head `go.sum` also lists a newer one. A pull request that changes `go.sum` files in several directories is read file by file, and a module that changes in more than one is checked once.

The gate reads at most 10 changed `go.sum` files per pull request, in path order. If a `go.sum` can't be read, isn't a text file (a directory or a submodule), is over 8 MiB, can't be parsed or is over the limit of 10, the gate checks no module for that file. The job log names each such file and says why.

The gate downloads only modules that it knows are public. A `github.com` or `gopkg.in` module is public when the GitHub API reports that its repository is public. Any other module is public when the first element of its path is one of `golang.org`, `google.golang.org`, `cloud.google.com`, `k8s.io`, `sigs.k8s.io`, `go.opentelemetry.io`, `go.uber.org`, `go.mongodb.org`, `go.yaml.in` or `go.etcd.io`. The repository of `github.com/<owner>/<repo>` is `<owner>/<repo>`, of `gopkg.in/<pkg>.vN` is `go-<pkg>/<pkg>`, and of `gopkg.in/<owner>/<pkg>.vN` is `<owner>/<pkg>`. The gate asks the API once for each repository. A repository that is private, missing or unreadable, or whose lookup fails, counts as private. The diff lists every module that isn't public as `Not checked, possibly private` and sends nothing about it to the module proxy, so the path of a private module doesn't leave the repository.

For each public module, the gate downloads the zip of the previous and of the new version from `proxy.golang.org` and compares them:

- **New capability uses**. A use is an import of a package that runs commands, loads code, reaches the network, or uses unsafe memory or native code: `os/exec`, `syscall` and the `unix`, `windows`, `plan9` and `execabs` packages of `golang.org/x/sys` (process), `plugin` (dynamic code), `unsafe` (unsafe memory), `C` (native code), and `net`, `net/http`, `net/rpc`, `net/smtp` and `crypto/tls` (network). A file that imports `os` and uses the name `StartProcess` outside comments and strings also makes a process use. The diff lists the files that make a use in the new version but not in the previous one, and marks a use that is new to the module. A use counts as new to the module only when the gate read every Go file of the previous version.
- **Startup code**. A new `init()` function, or a new package-level `var` set by a call, which Go runs on import, in a package where a file makes a process, dynamic code or native code use. A call sets the `var` at load when it goes through an imported package that runs commands, such as `exec.Command` or `os.StartProcess`, or when it calls a function literal in place.
- **Linker directives**. A new `//go:linkname` directive, which binds a name to a symbol in another package.
- **Native code**. New C, C++, assembly, Fortran, SWIG and prebuilt library files that Go builds or links, such as `.c`, `.s`, `.syso` and `.so`. A file in a `testdata` directory doesn't count, unless a file of the module imports that directory. A file whose name starts with `_` or `.` doesn't count either. The diff also lists a prebuilt `.syso`, `.so`, `.a`, `.dylib` or `.dll` file that both versions build and whose bytes differ as `Changed prebuilt binaries`, except for a module that is new to the lockfile. A change to source code such as `.s` or `.c` shows in the module's own diff, so the gate doesn't list it.
- **New network hosts**. Hosts of `http` and `https` URLs in the string literals of the code. Hosts that are reserved for examples and tests, such as `localhost`, `example.com` and names that end in `.test`, don't count.
- **Long base64 strings**. A new string literal that holds a run of 200 or more base64 characters.

The diff also gives the number of Go files and the zip size of each version.

The gate reads the zips as data and runs no module code and no `go` command. It reads one zip entry at a time in memory and writes nothing to disk. It checks each zip against the `h1:` hash in `go.sum` and reports a zip that doesn't match as not checked. It follows at most one redirect from the module proxy, and only to `storage.googleapis.com`. The gate doesn't read a zip over 100 MiB, or a zip with more than 100,000 entries or more than 500 MiB of uncompressed files, and it doesn't parse a Go file over 10 MiB. The diff names each file whose facts it couldn't check.

The gate skips `.go` files that end in `_test.go` or whose names start with `_` or `.`, and files in `testdata` directories that no build file imports. The Go parser can fail on valid code. The gate doesn't report a parse error as a fact, and it still finds the imports and the `init()` functions of a file that doesn't fully parse, and a package-level `var` set by a call on a single line that starts with `var`.

The Go diff covers at most 50 modules per pull request, public or not, and asks the GitHub API only about those. It reports the rest as not checked. It shares the five-minute limit with the other diffs. Once the limit has passed, the gate reads no `go.sum` and asks the API about no repository. The diff lists each module whose repository it didn't ask about as `Not checked, possibly private`.

For a Dependabot pull request that updates GitHub Actions, the gate reads the two refs that the workflow changes move each action between, as described in [GitHub Actions](#github-actions). It lists the files changed between the two refs, counts the files under `.github/` and names the others. When the new ref isn't ahead of the old one, as with a release branch, the gate also compares the refs in reverse, so the list holds every file that differs. For each subdirectory of the action that the workflows use, up to 3, the gate reads `action.yml`, or `action.yaml`, at both refs and reports:

- **Runtime**. A change to `runs.using`, such as `node20` to `node24` or a JavaScript action that becomes a Docker action.
- **Entry points**. A `pre`, `post`, `pre-entrypoint` or `post-entrypoint` that the new version adds. That code runs before or after the main step, with the same secrets.
- **Docker image**. A changed image, and an image from a registry that isn't pinned to a `sha256` digest. A `Dockerfile` in the action's repository counts as pinned, since it ships with the commit.
- **Nested actions**. The actions that the steps of a composite action add, and every nested action that isn't pinned to a commit SHA, new or not. A path in the same repository counts as pinned.
- **Token inputs**. An input that the new version makes default to `github.token`.

The Actions diff covers at most 10 actions per pull request and reports the rest as not checked. It reports an action without one ref pair as not checked. It shares the five-minute limit with the other diffs and reads nothing once the limit has passed. It names each subdirectory past the limit of 3 as not checked, and reads no `action.yml` for a reusable workflow. It doesn't parse an `action.yml` over 1 MiB, and it runs no action code.

The gate builds the diff after it posts a new result, so the diff never delays the result. A later run that finds no change builds the diff only when the result has none yet, for example because adding it failed. If the diff fails, the gate logs a warning and leaves the result as it is.

### Review Router workflow

The Review Router posts no `Bouncer` result and needs no gate trigger. Run it next to the gate: in a repository that runs only the gate, a Dependabot pull request that waits for a person shows only a pending check, with no label, routing or Slack message. For a Dependabot pull request it reads the gate's decision, without posting it, to decide whether the pull request needs a reviewer. The gate reads the repository activity feed, so the Review Router App needs the **Contents: read** permission.

The Gate App workflows that post the result are in [Run the gate under its own App](#run-the-gate-under-its-own-app).

### API budget

Every run of the Review Router App and the Gate App draws on the API budget of its installation. Each organization has its own budget, and GitHub sets it by plan. See the GitHub [rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) for the current values.

| Organization                                           | API calls per hour                                           |
| ------------------------------------------------------ | ------------------------------------------------------------ |
| 20 or fewer repositories and users                     | 5,000                                                        |
| More than 20 repositories or users, without Enterprise | 5,000, plus 50 per repository or user above 20, up to 12,500 |
| GitHub Enterprise Cloud                                | 15,000                                                       |

A scheduled run uses about 10 calls plus 10 per open pull request, and doesn't start when less than 20% of the budget remains. The Go diff adds up to 20 `go.sum` reads and up to 50 repository lookups to each pull request whose result is new. The OSV check looks up the repository of each Go dependency, up to 100, and shares the answers with the Go diff. Each GitHub Actions update adds about 13 calls per action, for at most 10 actions, on every run that evaluates it. The Actions diff adds about 3 calls per action, and at most 14, to each pull request whose result is new. A repository that appears more than once in a run costs one lookup. The gate sweep checks the budget again after every 25 pull requests and stops at the same threshold. It starts one batch further along each hour, so a pull request it skipped comes up within a few runs. Event-driven runs share the budget. The table shows how many open pull requests one hourly schedule handles. The estimates come from the code, not from measurements.

| Budget | Scheduled sweep alone | Leaving half of the budget for event-driven runs |
| ------ | --------------------- | ------------------------------------------------ |
| 5,000  | about 400             | about 250                                        |
| 12,500 | about 1,000           | about 600                                        |
| 15,000 | about 1,200           | about 750                                        |

If an organization outgrows its budget, lengthen the schedule. A second token doesn't add budget, because the installation owns it. The Gate App installation has its own budget, so the gate sweep doesn't draw on the Review Router's. Each scheduled run logs the calls it used.

## Run the gate under its own App

The Gate App posts `Bouncer`. Its key is a secret of an environment that only the default branch can read, and the ruleset requires `Bouncer` from the Gate App only. The Review Router key is an organization secret that a workflow in an enrolled repository can read, so the Review Router App never posts the check. A person who can push a workflow can't use that key to post a passing result.

The Gate App runs this action with `mode: gate`, so the decision logic stays in one place.

The Gate App posts results only for a repository that has joined the gate. [Enable the gate](#enable-the-gate) first: the default branch needs `.github/review-router.yml`, or a ruleset that requires `Bouncer`.

> [!IMPORTANT]
> An App's private key mints a token for every installation of that App. By default, create the Gate App in your own organization and install it on selected repositories, never on all, and only on repositories whose administrators you trust with the key. To share one App across organizations, one team must own it and enroll each repository itself. See [Choose who owns the Apps](repository-setup.md#choose-who-owns-the-apps).

### Create the Gate App

Create a GitHub App in your organization with these settings:

| Setting                | Value                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| Name                   | Any name, for example `Review Router Gate`.                                                 |
| Homepage URL           | Any URL, for example the page of this guide.                                                |
| Webhook                | Inactive.                                                                                   |
| Repository permissions | Checks: read and write. Pull requests: read-only. Contents: read-only. Metadata: read-only. |
| Where to install       | Only on this account.                                                                       |

Generate a private key and keep it in a password manager. Delete the downloaded file after you upload the key to your repositories. An organization owner installs the App on selected repositories, one for each repository that uses the gate. Note the **Client ID** and the **App ID** from the App's settings page.

### Store the key in an environment

An environment secret reaches only a job that declares the environment, and a deployment branch policy decides which branches may declare it. Create a `gate` environment in each repository, allow only the default branch, and store the App's identity in it. Run these commands as an organization owner, so a repository administrator never receives the key file. Use the Client ID, the App ID and the key file of your App:

```bash
REPO=OWNER/REPO
gh api -X PUT "repos/$REPO/environments/gate" \
  -F 'deployment_branch_policy[protected_branches]=false' \
  -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api -X POST "repos/$REPO/environments/gate/deployment-branch-policies" -f name=main
gh variable set GATE_APP_CLIENT_ID --env gate -R "$REPO" --body "Iv23liEXAMPLE"
gh variable set GATE_APP_ID --env gate -R "$REPO" --body "123456"
gh secret set GATE_APP_PRIVATE_KEY --env gate -R "$REPO" < private-key.pem
```

Replace `main` with the default branch. Don't add another branch to the environment, because every allowed branch can read the key.

The environment trusts the default branch, so a person who can push to it can read the key. Before you rely on the gate, require a pull request on the default branch and block direct pushes and force pushes. Private repositories need a GitHub plan that includes environments.

To rotate the key, generate a second key on the App's settings page, run the last command with the new file for each repository, then delete the old key. Both keys work in between.

### Add the workflows

Add two workflows on the default branch. The `pull_request_review` and `merge_group` events run the workflow file of the pull request or the queue entry, so a workflow that holds a secret can't listen to them. `Gate trigger` listens to those events with no secrets and no permissions. It starts `Gate` through `workflow_run`, which always runs the file on the default branch.

Create `.github/workflows/gate-trigger.yml`. The `workflow_run` event names this workflow, so keep the name:

```yaml
name: Gate trigger

on:
  pull_request_review:
    types: [submitted, dismissed]
  merge_group:
    types: [checks_requested]

permissions: {}

jobs:
  announce:
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - run: echo "event $GITHUB_EVENT_NAME"
```

Create `.github/workflows/gate.yml`. Replace `<COMMIT_SHA>` with the commit that the `v1` tag points to. The command is below the workflow.

```yaml
name: Gate

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_run:
    workflows: [Gate trigger]
    types: [completed]
  schedule:
    - cron: "17 3,9,15,21 * * 1-5"

permissions: {}

concurrency:
  group: gate-${{ github.event.pull_request.head.sha || github.event.workflow_run.head_sha || github.run_id }}
  cancel-in-progress: false

jobs:
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    environment: gate
    steps:
      - id: token
        uses: actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510 # v3.3.0
        with:
          client-id: ${{ vars.GATE_APP_CLIENT_ID }}
          private-key: ${{ secrets.GATE_APP_PRIVATE_KEY }}
          permission-checks: write
          permission-pull-requests: read
          permission-contents: read

      - uses: datarobot-oss/review-router@<COMMIT_SHA> # the commit that v1 pointed to
        with:
          mode: gate
          github-token: ${{ steps.token.outputs.token }}
          gate-app-id: ${{ vars.GATE_APP_ID }}
```

Keep these properties of `gate.yml`:

- `workflow_run` and `schedule` run the file on the default branch, and `pull_request_target` runs the file of the pull request's base branch. The gate handles pull requests into the default branch only. A pull request into another branch fails the job at the environment check, because the environment allows only the default branch.
- Don't add a `pull_request` trigger, a checkout, or a shell step. The job calls the API and never runs pull request code.
- `environment: gate` gives the job the key. A job on any other branch can't declare it.
- `Gate` runs after every completed run of `Gate trigger`, including a failed one, because a failed trigger must not skip the evaluation.
- The concurrency group serializes the event runs for one commit, so a run that read the pull request before an approval was dismissed can't post its result over a later block.
- The `schedule` trigger re-evaluates every open pull request into the default branch and fixes a result that no event updated. The sample cron runs four times a day on weekdays, so a result can stay out of date for up to three days after a policy change over a weekend. Use `17 * * * *` to sweep hourly, and see [API budget](#api-budget).
- `gate-app-id` must be the ID of the App behind the token. When it isn't, the action fails with `gate-app-id is N, but the check was created by App M`.

Pin the action to a commit, not to `v1`. The job holds the key that lets a pull request merge, and a floating tag moves without a review. Read the commit that `v1` points to, and move the pin in a pull request:

```bash
gh api repos/datarobot-oss/review-router/commits/v1 --jq .sha
```

Write a comment that names no branch. Workflow linters such as zizmor compare a branch name in a pin comment with the head of that branch, so a comment of `main` fails every pull request after the next merge into Review Router.

Workflow linters such as zizmor flag `pull_request_target` and `workflow_run` in `gate.yml`. The warning targets workflows that run pull request code. This one doesn't, so ignore it for this file only.

### Check the results

Check the result on a few pull requests, including one that waits for an approval, one with an approval, and one that goes through the merge queue. Set `HEAD_SHA` to the head commit of the pull request, or to the commit of the queue entry:

```bash
REPO=OWNER/REPO
HEAD_SHA=HEAD_COMMIT_SHA
gh api "repos/$REPO/commits/$HEAD_SHA/check-runs?check_name=Bouncer&filter=latest" \
  --jq '.check_runs[] | {app: .app.slug, status, conclusion, title: .output.title}'
```

Each commit shows one `Bouncer` run, from the Gate App. Then follow [Require the gate](#require-the-gate) and pin `Bouncer` to the Gate App.

## Require the gate

Report first. With the policy file in place and no ruleset change, the gate posts results and blocks nothing. Check the results on a few pull requests, then edit the ruleset of the default branch in one change:

1. Set required approvals to `0` and turn off code owner review.
2. Add `Bouncer` to the required status checks, pinned to the Gate App.
3. Require a merge queue. The queue evaluates the gate again for each entry, which covers the review events that a writer can suppress. See [Limits](#limits).

In the ruleset editor, choose the App as the source of the check. In the rulesets API, set `integration_id` on the check in `required_status_checks` to the App ID. A check with no source accepts a result from any App.

Pin the check in the same edit that sets the approvals to `0`. A check with no source and no approval requirement accepts a result from any App that can post checks.

To roll back, restore the required approvals and remove the check from the ruleset. The gate keeps posting and blocks nothing.

## Limits

- A workflow on a branch can't read the Gate key. It can read the Review Router key and the other organization secrets, and post a `Bouncer` result with the Review Router key. The ruleset doesn't count that result, because the required check names the Gate App.
- A person with write access controls the copy of `Gate trigger` that runs on the review events of their own pull request. They can delete it or make it fail, so a dismissal or a change request starts no re-evaluation, and the last result stands until the next scheduled run. A merge queue closes the gap: each entry runs `merge_group`, which gives the queue commit a fresh result, and an entry with no result fails when the check timeout ends, without merging. The entry holds the queue until then. Require a merge queue, and sweep hourly to shorten the window.
- The Gate App doesn't stop an administrator, who can bypass the ruleset or change the `gate` environment, or two people with write access who approve each other's pull requests. Treat administrators and colluding writers as the remaining risk.
- The gate posts nothing between a push and the first run, so a new commit shows the required check as expected, with no link, until the run posts.
- A pending run stays until a person approves or the next push.
- The Review Router reads the gate's decision for a Dependabot pull request when it opens, when it gets a push, and on the scheduled run. The scheduled run routes only a pull request with no review label and no ownership comment, so a label someone removed stays removed. A pull request whose approval is dismissed after routing isn't routed again. Add the `Ready for Review` label by hand.
- A pull request from a fork whose push history the App can't read, such as a private fork, stays blocked. Merge it through a branch of the repository instead.
- Dependabot lists no update type for indirect dependencies and some security updates. The gate derives it from the two versions, which needs a version number that starts with digits. Date-based versions count as comparable numbers.
- A `Co-authored-by` trailer doesn't count as authorship, because anyone can write one. A person with write access who appears only in a trailer can approve the pull request.
- A pull request with more than 250 commits, 3000 changed files, or 100 pushes to its branch fails closed.
