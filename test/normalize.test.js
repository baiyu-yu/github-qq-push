const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");

// Keep normalization tests offline and independent of config/state/Chromium.
const savedModules = new Map();
function stubModule(name, exports) {
  const filename = require.resolve(name);
  savedModules.set(filename, require.cache[filename]);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
let octokit;
let fetchPr;
let calls;
stubModule("../dist/github/api", {
  getOctokit: () => octokit,
  getPullRequest: (...args) => fetchPr(...args),
});
stubModule("../dist/config", { getConfig: () => ({}) });
stubModule("../dist/state", {});
stubModule("../dist/handlers", {});
const { normalizeEventPayload } = require("../dist/github/poller");

after(() => {
  delete require.cache[require.resolve("../dist/github/poller")];
  for (const [filename, previous] of savedModules) {
    if (previous) require.cache[filename] = previous;
    else delete require.cache[filename];
  }
});

beforeEach((t) => {
  calls = [];
  octokit = {
    repos: {
      compareCommitsWithBasehead: async (params) => {
        calls.push({ method: "compare", ...params });
        return { data: { commits: [restCommit("recovered")], total_commits: 1 } };
      },
      getCommit: async (params) => {
        calls.push({ method: "getCommit", ...params });
        return { data: restCommit(params.ref) };
      },
    },
  };
  fetchPr = async (...args) => {
    calls.push({ method: "getPullRequest", args });
    return { number: 7, title: "Recovered title", body: "Recovered body", merged: true, state: "open" };
  };
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
});

function restCommit(sha) {
  return {
    sha,
    html_url: `https://github.com/owner/repo/commit/${sha}`,
    commit: { message: `message ${sha}`, author: { name: "Commit Author", email: "author@example.com", date: "2026-01-01T00:00:00Z" } },
    author: { login: "octocat" },
  };
}
function push(payload) {
  return { type: "PushEvent", payload };
}

test("PushEvent commits map sha -> id (Events API has no id)", async () => {
  const payload = await normalizeEventPayload(
    {
      type: "PushEvent",
      payload: {
        ref: "main",
        before: "aaaaaaaaaaaa",
        head: "bbbbbbbbbbbb",
        commits: [{ sha: "abc1234", message: "m" }],
      },
      actor: { login: "octocat" },
      created_at: "2026-01-01T00:00:00Z",
    },
    "owner/repo"
  );
  assert.equal(payload.commits[0].id, "abc1234");
  assert.equal(payload.ref, "refs/heads/main");
  assert.equal(payload.repository.full_name, "owner/repo");
  assert.equal(payload.sender.login, "octocat");
  assert.equal(payload.created_at, "2026-01-01T00:00:00Z");
  assert.equal(payload.after, "bbbbbbbbbbbb");
  assert.equal(payload.compare, "https://github.com/owner/repo/compare/aaaaaaaaaaaa...bbbbbbbbbbbb");
  assert.equal(calls.length, 0);
});

test("PushEvent keeps an existing commit id", async () => {
  const payload = await normalizeEventPayload(
    push({ commits: [{ id: "webhook-id", sha: "abc1234" }] }), "owner/repo"
  );
  assert.equal(payload.commits[0].id, "webhook-id");
  assert.equal(payload.compare, undefined);
  assert.equal(calls.length, 0);
});

test("IssueCommentEvent gets issue/comment defaults", async () => {
  const payload = await normalizeEventPayload(
    { type: "IssueCommentEvent", payload: {} }, "owner/repo"
  );
  assert.ok(payload.issue);
  assert.ok(payload.comment);
});

test("missing PushEvent commits are recovered by compare with webhook commit fields", async () => {
  const payload = await normalizeEventPayload(
    push({ before: "base", head: "head", after: "stale", ref: "refs/heads/main" }), "owner/repo"
  );
  assert.deepEqual(calls, [{ method: "compare", owner: "owner", repo: "repo", basehead: "base...head", per_page: 100, page: 1 }]);
  assert.equal(payload.after, "head");
  assert.equal(payload.commits[0].id, "recovered");
  assert.equal(payload.commits[0].message, "message recovered");
  assert.equal(payload.commits[0].author.name, "Commit Author");
  assert.equal(payload.commits[0].author.username, "octocat");
  assert.equal(payload.commits[0].author.email, "author@example.com");
  assert.equal(payload.commits[0].url, "https://github.com/owner/repo/commit/recovered");
});

test("compare paginates 100 commits at a time and stops on the last page", async () => {
  octokit.repos.compareCommitsWithBasehead = async (params) => {
    calls.push(params);
    const count = params.page === 3 ? 1 : 100;
    return { data: { total_commits: 201, commits: Array.from({ length: count }, (_, i) => restCommit(`${params.page}-${i}`)) } };
  };
  const payload = await normalizeEventPayload(push({ before: "base", head: "head" }), "owner/repo");
  assert.equal(payload.commits.length, 201);
  assert.deepEqual(calls.map((call) => call.page), [1, 2, 3]);
  assert.ok(calls.every((call) => call.per_page === 100 && call.basehead === "base...head"));
});

test("compare does not request another page when total_commits is exactly 100", async () => {
  octokit.repos.compareCommitsWithBasehead = async (params) => {
    calls.push(params);
    return { data: { total_commits: 100, commits: Array.from({ length: 100 }, (_, i) => restCommit(String(i))) } };
  };
  const payload = await normalizeEventPayload(push({ before: "base", head: "head" }), "owner/repo");
  assert.equal(payload.commits.length, 100);
  assert.equal(calls.length, 1);
});

test("compare recovery is capped at 300 commits and warns about truncation", async () => {
  octokit.repos.compareCommitsWithBasehead = async (params) => {
    calls.push(params);
    return { data: { total_commits: 350, commits: Array.from({ length: 100 }, (_, i) => restCommit(`${params.page}-${i}`)) } };
  };
  const payload = await normalizeEventPayload(push({ before: "base", head: "head" }), "owner/repo");
  assert.equal(payload.commits.length, 300);
  assert.equal(calls.length, 3);
  assert.match(console.warn.mock.calls[0].arguments[0], /capped at 300/);
});

test("missing before uses getCommit(head) and does not invent a compare URL", async () => {
  const payload = await normalizeEventPayload(push({ head: "head", commits: null }), "owner/repo");
  assert.deepEqual(calls, [{ method: "getCommit", owner: "owner", repo: "repo", ref: "head" }]);
  assert.equal(payload.commits[0].id, "head");
  assert.equal(payload.after, "head");
  assert.equal(payload.compare, undefined);
});

test("an all-zero before uses head recovery instead of an invalid base comparison", async () => {
  const payload = await normalizeEventPayload(push({ before: "0".repeat(40), head: "head" }), "owner/repo");
  assert.equal(calls[0].method, "getCommit");
  assert.equal(payload.commits[0].id, "head");
});

test("after is used when head is absent and an existing compare URL is preserved", async () => {
  const payload = await normalizeEventPayload(push({ after: "head", compare: "existing" }), "owner/repo");
  assert.equal(calls[0].ref, "head");
  assert.equal(payload.after, "head");
  assert.equal(payload.compare, "existing");
});

test("REST commits keep the commit author when no GitHub user is associated", async () => {
  octokit.repos.getCommit = async () => ({ data: { ...restCommit("head"), author: null } });
  const payload = await normalizeEventPayload(push({ head: "head" }), "owner/repo");
  assert.equal(payload.commits[0].author.name, "Commit Author");
  assert.equal(payload.commits[0].author.username, undefined);
});

for (const [name, fields] of [
  ["explicit empty commit list", { before: "base", head: "head", commits: [] }],
  ["deleted branch with zero head", { before: "base", head: "0".repeat(40) }],
  ["deleted branch with zero after", { before: "base", after: "0".repeat(40) }],
  ["explicit deletion flag", { before: "base", head: "head", deleted: true }],
  ["missing head and after", { before: "base" }],
]) {
  test(`PushEvent ${name} does not request commit recovery`, async () => {
    const payload = await normalizeEventPayload(push(fields), "owner/repo");
    assert.deepEqual(payload.commits, []);
    assert.equal(calls.length, 0);
    if (fields.head) assert.equal(payload.after, fields.head);
    if (!fields.head && !fields.after) assert.equal(payload.compare, undefined);
  });
}

test("failed compare throws and the same event can be recovered on retry", async () => {
  const event = push({ before: "base", head: "head" });
  const compare = octokit.repos.compareCommitsWithBasehead;
  octokit.repos.compareCommitsWithBasehead = async () => { throw new Error("compare unavailable"); };
  await assert.rejects(normalizeEventPayload(event, "owner/repo"), /compare unavailable/);
  assert.equal(event.payload.commits, undefined);
  octokit.repos.compareCommitsWithBasehead = compare;
  const payload = await normalizeEventPayload(event, "owner/repo");
  assert.equal(payload.commits[0].id, "recovered");
});

test("a later compare page failure does not leave partially recovered commits", async () => {
  const event = push({ before: "base", head: "head" });
  let fail = true;
  octokit.repos.compareCommitsWithBasehead = async (params) => {
    calls.push(params.page);
    if (fail && params.page === 2) throw new Error("page unavailable");
    return { data: { total_commits: 101, commits: Array.from({ length: params.page === 1 ? 100 : 1 }, (_, i) => restCommit(`${params.page}-${i}`)) } };
  };
  await assert.rejects(normalizeEventPayload(event, "owner/repo"), /page unavailable/);
  assert.equal(event.payload.commits, undefined);
  fail = false;
  const payload = await normalizeEventPayload(event, "owner/repo");
  assert.equal(payload.commits.length, 101);
  assert.deepEqual(calls, [1, 2, 1, 2]);
});

test("failed getCommit throws instead of silently consuming a push", async () => {
  octokit.repos.getCommit = async () => { throw new Error("commit unavailable"); };
  await assert.rejects(normalizeEventPayload(push({ head: "head" }), "owner/repo"), /commit unavailable/);
});

for (const type of ["PullRequestEvent", "PullRequestReviewEvent", "PullRequestReviewCommentEvent"]) {
  test(`${type} recovers missing PR fields without overwriting valid event fields`, async () => {
    const head = { sha: "event-time-head" };
    const payload = await normalizeEventPayload(
      { type, payload: { pull_request: { number: 7, title: "", body: null, merged: false, state: "closed", head } } },
      "owner/repo"
    );
    assert.deepEqual(calls, [{ method: "getPullRequest", args: ["owner", "repo", 7] }]);
    assert.equal(payload.pull_request.title, "Recovered title");
    assert.equal(payload.pull_request.body, "Recovered body");
    assert.equal(payload.pull_request.merged, false);
    assert.equal(payload.pull_request.state, "closed");
    assert.equal(payload.pull_request.head, head);
  });

  test(`${type} PR detail failure throws and can be retried`, async () => {
    const event = { type, payload: { pull_request: { number: 7 } } };
    const recover = fetchPr;
    fetchPr = async () => { throw new Error("PR unavailable"); };
    await assert.rejects(normalizeEventPayload(event, "owner/repo"), /PR unavailable/);
    fetchPr = recover;
    const payload = await normalizeEventPayload(event, "owner/repo");
    assert.equal(payload.pull_request.title, "Recovered title");
  });
}

test("PR details are not fetched when an event already has a title", async () => {
  const payload = await normalizeEventPayload(
    { type: "PullRequestEvent", payload: { pull_request: { number: 7, title: "Event title" } } }, "owner/repo"
  );
  assert.equal(payload.pull_request.title, "Event title");
  assert.equal(calls.length, 0);
});

test("PullRequestEvent recovers details using the top-level PR number", async () => {
  const payload = await normalizeEventPayload(
    { type: "PullRequestEvent", payload: { number: 7 } }, "owner/repo"
  );
  assert.equal(payload.pull_request.title, "Recovered title");
  assert.equal(payload.pull_request.number, 7);
});
