import * as core from "@actions/core";

jest.mock("@actions/core");
jest.mock("@actions/github", () => ({
  context: mockContext,
  getOctokit: jest.fn(() => ({})),
}));
jest.mock("../src/router");
jest.mock("../src/config");
jest.mock("../src/auth");
jest.mock("../src/reminders");
jest.mock("../src/approved");
jest.mock("../src/reconcile");
jest.mock("../src/ai-review");
jest.mock("../src/gate/run");
jest.mock("../src/unmapped");

const mockContext = {
  eventName: "pull_request_target",
  repo: { owner: "acme", repo: "api" },
  serverUrl: "https://github.com",
  runId: 1,
  payload: {} as Record<string, unknown>,
};

const teamsConfig = { teams: {} };

/** Loads the action entry point, which runs on import, and waits for it to finish. */
async function runAction(
  action: string,
  options: {
    token?: string;
    pullRequest?: object;
    gateDecision?: object | null;
    inputs?: Record<string, string>;
    payload?: object;
    firstOfReview?: boolean;
  } = {}
): Promise<jest.Mocked<typeof import("../src/router")>> {
  jest.resetModules();
  const coreMock = jest.requireMock<jest.Mocked<typeof core>>("@actions/core");
  coreMock.getInput.mockImplementation((name: string) =>
    name === "github-token" ? (options.token ?? "tok") : (options.inputs?.[name] ?? "")
  );
  mockContext.payload = {
    action,
    pull_request: {
      number: 7,
      head: { sha: "newhead" },
      base: { ref: "main" },
      ...options.pullRequest,
    },
    ...options.payload,
  };
  jest
    .requireMock<jest.Mocked<typeof import("../src/gate/run")>>("../src/gate/run")
    .runGate.mockResolvedValue((options.gateDecision ?? null) as never);
  const router = jest.requireMock<jest.Mocked<typeof import("../src/router")>>("../src/router");
  router.isFirstCommentOfReview.mockResolvedValue(options.firstOfReview ?? true);
  jest
    .requireMock<jest.Mocked<typeof import("../src/config")>>("../src/config")
    .loadTeamsConfigForOrg.mockResolvedValue(teamsConfig as never);
  await import("../src/index");
  await new Promise((resolve) => setImmediate(resolve));
  return router;
}

describe("pull request events that change the head commit", () => {
  it.each(["synchronize", "reopened"])(
    "refreshes the Review Router check on the new head after %s",
    async (action) => {
      const router = await runAction(action);
      expect(router.syncReviewCheck).toHaveBeenCalledTimes(1);
      expect(router.syncReviewCheck).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          owner: "acme",
          repo: "api",
          prNumber: 7,
          headSha: "newhead",
          teamsConfig,
        })
      );
    }
  );

  it("still reaches the existing handlers, so the harness is not vacuous", async () => {
    const router = await runAction("ready_for_review");
    expect(router.handleReadyForReview).toHaveBeenCalledTimes(1);
    expect(router.syncReviewCheck).not.toHaveBeenCalled();
  });

  it("hands the label names of the PR to the ready for review handler", async () => {
    const router = await runAction("ready_for_review", {
      pullRequest: { labels: [{ name: "go" }, { name: "Ready for Review" }] },
    });
    expect(router.handleReadyForReview).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ labels: ["go", "Ready for Review"] })
    );
  });

  it("leaves the check alone for an unrelated PR action", async () => {
    const router = await runAction("edited");
    expect(router.syncReviewCheck).not.toHaveBeenCalled();
  });

  it("does nothing without a token, as on a fork PR run with no secrets", async () => {
    const router = await runAction("synchronize", { token: "" });
    expect(router.syncReviewCheck).not.toHaveBeenCalled();
  });
});

describe("review requests", () => {
  const pullRequest = { html_url: "https://github.com/acme/api/pull/7", body: "desc" };

  it("tells a requested person who asked", async () => {
    const router = await runAction("review_requested", {
      pullRequest,
      payload: {
        requested_reviewer: { login: "carol" },
        sender: { login: "bob", type: "User" },
      },
    });

    expect(router.handleReviewRequested).toHaveBeenCalledTimes(1);
    expect(router.handleReviewRequested).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: "acme",
        repo: "api",
        prNumber: 7,
        prUrl: "https://github.com/acme/api/pull/7",
        requester: "bob",
        reviewer: "carol",
        teamsConfig,
      })
    );
  });

  it("ignores a request for a team, which the Router and the channel post already cover", async () => {
    const router = await runAction("review_requested", {
      pullRequest,
      payload: { requested_team: { slug: "labs" }, sender: { login: "bob", type: "User" } },
    });

    expect(router.handleReviewRequested).not.toHaveBeenCalled();
  });

  it("ignores a request that a bot made", async () => {
    const router = await runAction("review_requested", {
      pullRequest,
      payload: {
        requested_reviewer: { login: "carol" },
        sender: { login: "dependabot[bot]", type: "Bot" },
      },
    });

    expect(router.handleReviewRequested).not.toHaveBeenCalled();
  });

  it("does nothing without a token, as on a fork PR run with no secrets", async () => {
    const router = await runAction("review_requested", {
      token: "",
      pullRequest,
      payload: {
        requested_reviewer: { login: "carol" },
        sender: { login: "bob", type: "User" },
      },
    });

    expect(router.handleReviewRequested).not.toHaveBeenCalled();
  });
});

describe("description mentions", () => {
  const pullRequest = {
    html_url: "https://github.com/acme/api/pull/7",
    body: "@carol please look",
    user: { login: "bob" },
  };

  it("tells the people named in the description of a new PR", async () => {
    const router = await runAction("opened", {
      pullRequest,
      payload: { sender: { login: "bob", type: "User" } },
    });

    expect(router.handleDescriptionMentions).toHaveBeenCalledTimes(1);
    expect(router.handleDescriptionMentions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: "acme",
        repo: "api",
        prNumber: 7,
        prBody: "@carol please look",
        prUrl: "https://github.com/acme/api/pull/7",
        author: "bob",
        teamsConfig,
      })
    );
  });

  it("ignores a PR that a bot opened", async () => {
    const router = await runAction("opened", {
      pullRequest: { ...pullRequest, user: { login: "dependabot[bot]" } },
      payload: { sender: { login: "dependabot[bot]", type: "Bot" } },
    });

    expect(router.handleDescriptionMentions).not.toHaveBeenCalled();
  });

  it("does not run again when the description is edited", async () => {
    const router = await runAction("edited", { pullRequest });

    expect(router.handleDescriptionMentions).not.toHaveBeenCalled();
  });

  it("does nothing without a token, as on a fork PR run with no secrets", async () => {
    const router = await runAction("opened", {
      token: "",
      pullRequest,
      payload: { sender: { login: "bob", type: "User" } },
    });

    expect(router.handleDescriptionMentions).not.toHaveBeenCalled();
  });
});

describe("assignments", () => {
  const pullRequest = { html_url: "https://github.com/acme/api/pull/7", body: "desc" };

  it("tells an assigned person who assigned them", async () => {
    const router = await runAction("assigned", {
      pullRequest,
      payload: { assignee: { login: "carol" }, sender: { login: "bob", type: "User" } },
    });

    expect(router.handleAssigned).toHaveBeenCalledTimes(1);
    expect(router.handleAssigned).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: "acme",
        repo: "api",
        prNumber: 7,
        prUrl: "https://github.com/acme/api/pull/7",
        assigner: "bob",
        assignee: "carol",
        teamsConfig,
      })
    );
  });

  it("ignores an assignment that a bot made", async () => {
    const router = await runAction("assigned", {
      pullRequest,
      payload: {
        assignee: { login: "carol" },
        sender: { login: "dependabot[bot]", type: "Bot" },
      },
    });

    expect(router.handleAssigned).not.toHaveBeenCalled();
  });

  it("ignores an event with no assignee", async () => {
    const router = await runAction("assigned", {
      pullRequest,
      payload: { sender: { login: "bob", type: "User" } },
    });

    expect(router.handleAssigned).not.toHaveBeenCalled();
  });

  it("does nothing without a token, as on a fork PR run with no secrets", async () => {
    const router = await runAction("assigned", {
      token: "",
      pullRequest,
      payload: { assignee: { login: "carol" }, sender: { login: "bob", type: "User" } },
    });

    expect(router.handleAssigned).not.toHaveBeenCalled();
  });
});

describe("merge queue removals", () => {
  const pullRequest = {
    html_url: "https://github.com/acme/api/pull/7",
    body: "desc",
    user: { login: "carol" },
  };

  it("tells the author why the PR left the queue", async () => {
    const router = await runAction("dequeued", {
      pullRequest,
      payload: { reason: "CI_FAILURE", sender: { login: "github-merge-queue[bot]", type: "Bot" } },
    });

    expect(router.handleDequeued).toHaveBeenCalledTimes(1);
    expect(router.handleDequeued).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: "acme",
        repo: "api",
        prNumber: 7,
        prUrl: "https://github.com/acme/api/pull/7",
        author: "carol",
        remover: "github-merge-queue[bot]",
        reason: "CI_FAILURE",
        teamsConfig,
      })
    );
  });

  it("passes on a removal with no reason as unknown", async () => {
    const router = await runAction("dequeued", {
      pullRequest,
      payload: { sender: { login: "bob", type: "User" } },
    });

    expect(router.handleDequeued).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "UNKNOWN_REMOVAL_REASON" })
    );
  });

  it("does nothing without a token, as on a fork PR run with no secrets", async () => {
    const router = await runAction("dequeued", {
      token: "",
      pullRequest,
      payload: { reason: "CI_FAILURE", sender: { login: "bob", type: "User" } },
    });

    expect(router.handleDequeued).not.toHaveBeenCalled();
  });
});

describe("pushes after a review", () => {
  const pullRequest = {
    html_url: "https://github.com/acme/api/pull/7",
    body: "desc",
    user: { login: "bob" },
  };

  it("tells the reviewers who asked for changes that the head moved", async () => {
    const router = await runAction("synchronize", {
      pullRequest,
      payload: { before: "oldhead", sender: { login: "bob", type: "User" } },
    });

    expect(router.handleReviewedPush).toHaveBeenCalledTimes(1);
    expect(router.handleReviewedPush).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: "acme",
        repo: "api",
        prNumber: 7,
        prUrl: "https://github.com/acme/api/pull/7",
        author: "bob",
        pusher: "bob",
        before: "oldhead",
        teamsConfig,
      })
    );
  });

  it("ignores a reopened PR, whose head did not move", async () => {
    const router = await runAction("reopened", {
      pullRequest,
      payload: { before: "oldhead", sender: { login: "bob", type: "User" } },
    });

    expect(router.handleReviewedPush).not.toHaveBeenCalled();
  });

  it("ignores a push that a bot made", async () => {
    const router = await runAction("synchronize", {
      pullRequest,
      payload: { before: "oldhead", sender: { login: "dependabot[bot]", type: "Bot" } },
    });

    expect(router.handleReviewedPush).not.toHaveBeenCalled();
  });

  it("ignores an event with no previous head", async () => {
    const router = await runAction("synchronize", {
      pullRequest,
      payload: { sender: { login: "bob", type: "User" } },
    });

    expect(router.handleReviewedPush).not.toHaveBeenCalled();
  });

  it("still refreshes the Review Router check after the notification", async () => {
    const router = await runAction("synchronize", {
      pullRequest,
      payload: { before: "oldhead", sender: { login: "bob", type: "User" } },
    });

    expect(router.syncReviewCheck).toHaveBeenCalledTimes(1);
  });
});

describe("inline review comments", () => {
  const pullRequest = {
    html_url: "https://github.com/acme/api/pull/7",
    title: "Add retry",
    body: "desc",
    user: { login: "alice" },
    assignees: [{ login: "carol" }],
  };
  const payload = {
    comment: {
      id: 11,
      pull_request_review_id: 500,
      body: "nit",
      html_url: "https://github.com/acme/api/pull/7#discussion_r11",
      user: { login: "bob" },
    },
    sender: { login: "bob", type: "User" },
  };

  async function runComment(isFirst: boolean) {
    mockContext.eventName = "pull_request_review_comment";
    const result = await runAction("created", {
      pullRequest,
      payload,
      firstOfReview: isFirst,
    });
    mockContext.eventName = "pull_request_target";
    return result;
  }

  it("tells the author and the assignees about the first comment of a review", async () => {
    const router = await runComment(true);

    expect(router.handleComment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "review_comment", mentionsOnly: false })
    );
  });

  it("tells only the mentioned people about a later comment of the same review", async () => {
    const router = await runComment(false);

    expect(router.handleComment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "review_comment", mentionsOnly: true })
    );
  });

  it("looks up the comment among the comments of its own review", async () => {
    const router = await runComment(true);

    expect(router.isFirstCommentOfReview).toHaveBeenCalledWith(expect.anything(), {
      owner: "acme",
      repo: "api",
      prNumber: 7,
      reviewId: 500,
      commentId: 11,
    });
  });
});

describe("the report of logins without a Slack user", () => {
  it("is added to the run once the event is handled", async () => {
    await runAction("ready_for_review");

    const unmapped = jest.requireMock<typeof import("../src/unmapped")>("../src/unmapped");
    expect(unmapped.reportUnmapped).toHaveBeenCalledTimes(1);
  });
});

describe("the gate", () => {
  async function runEvent(eventName: string, action: string) {
    mockContext.eventName = eventName;
    try {
      const router = await runAction(action);
      const gate =
        jest.requireMock<jest.Mocked<typeof import("../src/gate/run")>>("../src/gate/run");
      return { router, gate };
    } finally {
      mockContext.eventName = "pull_request_target";
    }
  }

  it("runs on a pull request event, before the Review Router handles it", async () => {
    const { router, gate } = await runEvent("pull_request_target", "synchronize");
    expect(gate.runGate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventName: "pull_request_target", action: "synchronize" }),
      expect.objectContaining({ owner: "acme", repo: "api" }),
      expect.any(Function)
    );
    expect(router.syncReviewCheck).toHaveBeenCalledTimes(1);
  });

  it("is the only work for a merge queue event", async () => {
    const { router, gate } = await runEvent("merge_group", "checks_requested");
    expect(gate.runGate).toHaveBeenCalledTimes(1);
    expect(router.syncReviewCheck).not.toHaveBeenCalled();
  });
});

describe("the gate mode", () => {
  const gateInputs = { mode: "gate", "gate-app-id": "4242" };
  const gateModule = () =>
    jest.requireMock<jest.Mocked<typeof import("../src/gate/run")>>("../src/gate/run");
  const coreModule = () => jest.requireMock<jest.Mocked<typeof core>>("@actions/core");

  it("runs only the gate, under the App named by gate-app-id", async () => {
    const router = await runAction("synchronize", { inputs: gateInputs });
    expect(gateModule().runGate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventName: "pull_request_target", action: "synchronize" }),
      expect.objectContaining({ owner: "acme", repo: "api", appId: 4242 }),
      expect.any(Function)
    );
    expect(router.syncReviewCheck).not.toHaveBeenCalled();
    expect(router.handleDependabotPush).not.toHaveBeenCalled();
  });

  it("does not load the team config, which the gate never reads", async () => {
    await runAction("opened", { inputs: gateInputs });
    const config = jest.requireMock<jest.Mocked<typeof import("../src/config")>>("../src/config");
    expect(config.loadTeamsConfigForOrg).not.toHaveBeenCalled();
  });

  it.each(["", "0", "-5", "4242.5", "abc"])(
    "fails without running anything when gate-app-id is %j",
    async (id) => {
      const router = await runAction("synchronize", {
        inputs: { mode: "gate", "gate-app-id": id },
      });
      expect(coreModule().setFailed).toHaveBeenCalledWith(expect.stringContaining("gate-app-id"));
      expect(gateModule().runGate).not.toHaveBeenCalled();
      expect(router.syncReviewCheck).not.toHaveBeenCalled();
    }
  );

  it("fails on a mode it doesn't know", async () => {
    const router = await runAction("synchronize", { inputs: { mode: "gaet" } });
    expect(coreModule().setFailed).toHaveBeenCalledWith(expect.stringContaining('"gaet"'));
    expect(gateModule().runGate).not.toHaveBeenCalled();
    expect(router.syncReviewCheck).not.toHaveBeenCalled();
  });

  it("still does nothing without a token, as for a fork run with no secrets", async () => {
    await runAction("synchronize", { token: "", inputs: gateInputs });
    expect(gateModule().runGate).not.toHaveBeenCalled();
    expect(coreModule().setFailed).not.toHaveBeenCalled();
  });

  it("passes no dry run to the gate, since it posts the result", async () => {
    await runAction("synchronize", { inputs: gateInputs });
    expect(gateModule().runGate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ dryRun: expect.anything() }),
      expect.any(Function)
    );
  });

  it("no longer accepts the removed all mode", async () => {
    const router = await runAction("synchronize", { inputs: { mode: "all" } });
    expect(coreModule().setFailed).toHaveBeenCalledWith(expect.stringContaining('"all"'));
    expect(gateModule().runGate).not.toHaveBeenCalled();
    expect(router.syncReviewCheck).not.toHaveBeenCalled();
  });
});

describe("the router mode, which is the default", () => {
  const gateModule = () =>
    jest.requireMock<jest.Mocked<typeof import("../src/gate/run")>>("../src/gate/run");
  const coreModule = () => jest.requireMock<jest.Mocked<typeof core>>("@actions/core");

  it("keeps routing, and evaluates the gate only for Dependabot without posting it", async () => {
    const router = await runAction("synchronize");
    expect(gateModule().runGate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ dryRun: { onlyAuthor: "dependabot[bot]" } }),
      expect.any(Function)
    );
    expect(router.syncReviewCheck).toHaveBeenCalledTimes(1);
  });

  it("behaves the same when mode names it", async () => {
    await runAction("synchronize", { inputs: { mode: "router" } });
    expect(gateModule().runGate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ dryRun: { onlyAuthor: "dependabot[bot]" } }),
      expect.any(Function)
    );
  });

  it("needs no gate-app-id, since it posts nothing", async () => {
    await runAction("synchronize");
    expect(coreModule().setFailed).not.toHaveBeenCalled();
  });

  it("ignores gate-app-id, so the Router never treats an App's results as its own", async () => {
    await runAction("synchronize", { inputs: { "gate-app-id": "4242" } });
    expect(gateModule().runGate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ appId: expect.anything() }),
      expect.any(Function)
    );
  });
});

describe("scheduled runs", () => {
  function octokitWith(quota?: { remaining: number; limit: number }, policy?: string) {
    return {
      rest: {
        ...(quota
          ? { rateLimit: { get: jest.fn(async () => ({ data: { resources: { core: quota } } })) } }
          : {}),
        repos: {
          getContent: jest.fn(async () => {
            if (policy === undefined) throw Object.assign(new Error("none"), { status: 404 });
            return { data: { type: "file", content: Buffer.from(policy).toString("base64") } };
          }),
        },
      },
    };
  }

  async function runSchedule(
    octokit: ReturnType<typeof octokitWith>,
    swept: object[] = [],
    firstRouteFails = false
  ) {
    mockContext.eventName = "schedule";
    try {
      jest.resetModules();
      if (firstRouteFails) {
        jest
          .requireMock<jest.Mocked<typeof import("../src/router")>>("../src/router")
          .handleDependabotPush.mockRejectedValueOnce(new Error("403"));
      }
      const coreMock = jest.requireMock<jest.Mocked<typeof core>>("@actions/core");
      coreMock.getInput.mockImplementation((name: string) =>
        name === "github-token" ? "tok" : ""
      );
      mockContext.payload = { repository: { default_branch: "trunk" } };
      jest
        .requireMock<jest.Mocked<typeof import("../src/gate/run")>>("../src/gate/run")
        .runGate.mockImplementation(async (_octokit, _event, _ref, onSweepDecision) => {
          swept.forEach((decided) => onSweepDecision?.(decided as never));
          return null;
        });
      jest
        .requireMock<jest.Mocked<typeof import("../src/config")>>("../src/config")
        .loadTeamsConfigForOrg.mockResolvedValue(teamsConfig as never);
      jest
        .requireMock<{ getOctokit: jest.Mock }>("@actions/github")
        .getOctokit.mockReturnValue(octokit);
      await import("../src/index");
      await new Promise((resolve) => setImmediate(resolve));
      return {
        core: coreMock,
        gate: jest.requireMock<jest.Mocked<typeof import("../src/gate/run")>>("../src/gate/run"),
        reconcile:
          jest.requireMock<jest.Mocked<typeof import("../src/reconcile")>>("../src/reconcile"),
        reminders:
          jest.requireMock<jest.Mocked<typeof import("../src/reminders")>>("../src/reminders"),
        approved:
          jest.requireMock<jest.Mocked<typeof import("../src/approved")>>("../src/approved"),
        router: jest.requireMock<jest.Mocked<typeof import("../src/router")>>("../src/router"),
      };
    } finally {
      mockContext.eventName = "pull_request_target";
    }
  }

  describe("routing a Dependabot pull request the sweep finds blocked", () => {
    const quota = { remaining: 4000, limit: 5000 };
    const decision = { conclusion: "action_required", reason: "needs-approval" };
    const swept = (number: number) => ({
      number,
      author: "dependabot[bot]",
      labels: ["dependencies"],
      decision,
    });

    it("hands each swept decision to the push handler, for pull requests never routed", async () => {
      const { router } = await runSchedule(octokitWith(quota), [swept(5)]);
      expect(router.handleDependabotPush).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          owner: "acme",
          repo: "api",
          prNumber: 5,
          author: "dependabot[bot]",
          labels: ["dependencies"],
          gateDecision: decision,
          unroutedOnly: true,
          teamsConfig,
        })
      );
    });

    it("routes nothing when the sweep decided nothing", async () => {
      const { router } = await runSchedule(octokitWith(quota));
      expect(router.handleDependabotPush).not.toHaveBeenCalled();
    });

    it("routes the other pull requests and still runs the reminders when one fails", async () => {
      const {
        router,
        core: coreMock,
        reminders,
      } = await runSchedule(octokitWith(quota), [swept(5), swept(6)], true);
      expect(router.handleDependabotPush).toHaveBeenCalledTimes(2);
      expect(coreMock.warning).toHaveBeenCalledWith(expect.stringContaining("#5"));
      expect(reminders.handleSchedule).toHaveBeenCalledTimes(1);
    });
  });

  it("does no work when less than 20 percent of the API budget remains", async () => {
    const {
      core: coreMock,
      gate,
      reconcile,
      reminders,
      approved,
    } = await runSchedule(octokitWith({ remaining: 900, limit: 5000 }));
    expect(gate.runGate).not.toHaveBeenCalled();
    expect(reconcile.reconcileOpenPulls).not.toHaveBeenCalled();
    expect(reminders.handleSchedule).not.toHaveBeenCalled();
    expect(approved.handleApprovedNudges).not.toHaveBeenCalled();
    expect(coreMock.warning).toHaveBeenCalledWith(expect.stringContaining("API budget"));
  });

  it("runs the gate, the reconcile and the reminders with enough budget", async () => {
    const { gate, reconcile, reminders } = await runSchedule(
      octokitWith({ remaining: 4000, limit: 5000 })
    );
    expect(gate.runGate).toHaveBeenCalledTimes(1);
    expect(reconcile.reconcileOpenPulls).toHaveBeenCalledTimes(1);
    expect(reminders.handleSchedule).toHaveBeenCalledTimes(1);
  });

  it("runs the approved PR nudge after the reminders, with the repo reminders block", async () => {
    const { reminders, approved } = await runSchedule(
      octokitWith({ remaining: 4000, limit: 5000 }, "reminders:\n  interval_hours: 6\n")
    );
    expect(approved.handleApprovedNudges).toHaveBeenCalledTimes(1);
    expect(approved.handleApprovedNudges).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ repoReminders: { interval_hours: 6 } })
    );
    expect(approved.handleApprovedNudges.mock.invocationCallOrder[0]).toBeGreaterThan(
      reminders.handleSchedule.mock.invocationCallOrder[0]
    );
  });

  it("runs when the budget can't be read", async () => {
    const { gate, reminders } = await runSchedule(octokitWith(undefined));
    expect(gate.runGate).toHaveBeenCalledTimes(1);
    expect(reminders.handleSchedule).toHaveBeenCalledTimes(1);
  });

  it("passes the reminders block of the repo policy file to the reminders", async () => {
    const { reminders } = await runSchedule(
      octokitWith({ remaining: 4000, limit: 5000 }, "reminders:\n  interval_hours: 6\n")
    );
    expect(reminders.handleSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ repoReminders: { interval_hours: 6 } })
    );
  });

  it("logs the API calls the run used", async () => {
    const octokit = octokitWith({ remaining: 4000, limit: 5000 });
    octokit.rest
      .rateLimit!.get.mockResolvedValueOnce({
        data: { resources: { core: { remaining: 4000, limit: 5000 } } },
      })
      .mockResolvedValueOnce({ data: { resources: { core: { remaining: 3970, limit: 5000 } } } });
    const { core: coreMock } = await runSchedule(octokit);
    expect(coreMock.info).toHaveBeenCalledWith(expect.stringContaining("about 30 API calls"));
  });
});

describe("the gate's decision reaches the routing of a Dependabot pull request", () => {
  const decision = { conclusion: "success", reason: "dependabot", title: "t", summary: "s" };
  const dependabot = {
    user: { login: "dependabot[bot]" },
    labels: [{ name: "dependencies" }],
  };

  it("hands the decision to the opened handler", async () => {
    const router = await runAction("opened", { pullRequest: dependabot, gateDecision: decision });
    expect(router.handleOpened).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ author: "dependabot[bot]", gateDecision: decision })
    );
  });

  it.each(["synchronize", "reopened"])(
    "hands the decision and the label names to the push handler after %s",
    async (action) => {
      const router = await runAction(action, { pullRequest: dependabot, gateDecision: decision });
      expect(router.handleDependabotPush).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          prNumber: 7,
          author: "dependabot[bot]",
          labels: ["dependencies"],
          gateDecision: decision,
        })
      );
    }
  );

  it("passes no decision when the repository has no gate", async () => {
    const router = await runAction("synchronize", { pullRequest: dependabot });
    expect(router.handleDependabotPush).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ gateDecision: null })
    );
  });

  it("copes with a payload that has no labels", async () => {
    const router = await runAction("synchronize");
    expect(router.handleDependabotPush).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ labels: [] })
    );
  });
});
