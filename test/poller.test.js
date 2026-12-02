const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");

// Test the real compiled poller with only its external dependencies stubbed.
const savedModules = new Map();
function stubModule(name, exports) {
  const filename = require.resolve(name);
  savedModules.set(filename, require.cache[filename]);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
let config;
let configError;
let octokit;
let fetchPr;
let route;
let cursors;
let writes;
let pages;
let requests;
let routed;
stubModule("../dist/github/api", {
  getOctokit: () => octokit,
  getPullRequest: (...args) => fetchPr(...args),
});
stubModule("../dist/config", {
  getConfig: () => {
    if (configError) throw configError;
    return config;
  },
});
stubModule("../dist/state", {
  getLastEventId: (repo) => cursors.get(repo),
  setLastEventId: (repo, id) => {
    writes.push({ repo, id });
    cursors.set(repo, id);
  },
});
stubModule("../dist/handlers", {
  routeEvent: (...args) => route(...args),
});
const { GitHubEventPoller } = require("../dist/github/poller");

after(() => {
  delete require.cache[require.resolve("../dist/github/poller")];
  for (const [filename, previous] of savedModules) {
    if (previous) require.cache[filename] = previous;
    else delete require.cache[filename];
  }
});

beforeEach((t) => {
  config = {
    github: { polling_enabled: true, polling_interval: 60 },
    subscriptions: [{ repo: "owner/repo" }],
  };
  configError = null;
  cursors = new Map([["owner/repo", "baseline"]]);
  writes = [];
  requests = [];
  routed = [];
  pages = { 1: [event("baseline")] };
  route = async (type, payload, bot) => { routed.push({ type, payload, bot }); };
  fetchPr = async () => ({ title: "Recovered PR", number: 7 });
  octokit = {
    activity: {
      listRepoEvents: async (params) => {
        requests.push(params);
        return { data: pages[params.page || 1] || [] };
      },
    },
    repos: {
      compareCommitsWithBasehead: async () => ({ data: { total_commits: 1, commits: [restCommit("head")] } }),
      getCommit: async () => ({ data: restCommit("head") }),
    },
  };
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
});

function event(id, type = "WatchEvent", payload = { marker: id }) {
  return { id, type, payload };
}
function restCommit(sha) {
  return { sha, commit: { message: "Recovered push", author: { name: "Author" } }, author: { login: "octocat" } };
}
function markers() {
  return routed.map(({ payload }) => payload.marker);
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function fakeTimers(t) {
  const timers = [];
  const cleared = [];
  t.mock.method(global, "setInterval", (callback, interval) => {
    const timer = { callback, interval };
    timers.push(timer);
    return timer;
  });
  t.mock.method(global, "clearInterval", (timer) => { cleared.push(timer); });
  return { timers, cleared };
}

test("pollRepo stops after the cursor page and treats IDs as opaque strings", async () => {
  const bot = {};
  const poller = new GitHubEventPoller(bot);
  cursors.set("owner/repo", "999999999999999999999999");
  pages[1] = [event("1"), event("999999999999999999999999"), ...Array.from({ length: 98 }, (_, i) => event(`older-${i}`))];
  await poller.pollRepo("owner/repo");
  assert.deepEqual(requests.map((request) => request.page), [1]);
  assert.deepEqual(markers(), ["1"]);
  assert.equal(routed[0].bot, bot);
  assert.equal(cursors.get("owner/repo"), "1");
});

test("cursor on page two stops pagination and overlapping event IDs are deduplicated", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = Array.from({ length: 100 }, (_, i) => event(`new-${i}`));
  pages[2] = [event("new-99"), event("new-100"), event("baseline"), ...Array.from({ length: 97 }, (_, i) => event(`older-${i}`))];
  await poller.pollRepo("owner/repo");
  assert.deepEqual(requests.map((request) => request.page), [1, 2]);
  assert.equal(routed.length, 101);
  assert.equal(markers()[0], "new-100");
  assert.equal(markers().at(-1), "new-0");
  assert.equal(markers().filter((marker) => marker === "new-99").length, 1);
  assert.deepEqual(writes, [{ repo: "owner/repo", id: "new-0" }]);
});

test("fetchRepoEvents can find a cursor on page three but never reads page four", async () => {
  const poller = new GitHubEventPoller({});
  for (let page = 1; page <= 3; page++) {
    pages[page] = Array.from({ length: 100 }, (_, i) => event(`${page}-${i}`));
  }
  pages[3][99] = event("baseline");
  const events = await poller.fetchRepoEvents("owner", "repo", "baseline");
  assert.equal(events.length, 300);
  assert.equal(events.at(-1).id, "baseline");
  assert.deepEqual(requests.map((request) => request.page), [1, 2, 3]);
});

test("missing cursor in the 300-event window warns and resets baseline without replay", async () => {
  const poller = new GitHubEventPoller({});
  for (let page = 1; page <= 3; page++) {
    pages[page] = Array.from({ length: 100 }, (_, i) => event(`${page}-${i}`));
  }
  await poller.pollRepo("owner/repo");
  assert.deepEqual(requests.map((request) => request.page), [1, 2, 3]);
  assert.equal(routed.length, 0);
  assert.equal(cursors.get("owner/repo"), "1-0");
  assert.match(console.warn.mock.calls[0].arguments[0], /lastId #baseline not found/);
});

test("no cursor sets a baseline from page one and never forwards historical events", async () => {
  const poller = new GitHubEventPoller({});
  cursors.clear();
  pages[1] = Array.from({ length: 100 }, (_, i) => event(`old-${i}`));
  await poller.pollRepo("owner/repo");
  assert.deepEqual(requests.map((request) => request.page), [1]);
  assert.equal(cursors.get("owner/repo"), "old-0");
  assert.equal(routed.length, 0);
});

test("a route failure stops at the first failed event and retries without replaying successes", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [event("latest"), event("failed"), event("first"), event("baseline")];
  let fail = true;
  route = async (type, payload) => {
    routed.push({ type, payload });
    if (fail && payload.marker === "failed") throw new Error("delivery failed");
  };
  await poller.pollRepo("owner/repo");
  assert.deepEqual(markers(), ["first", "failed"]);
  assert.deepEqual(writes, [{ repo: "owner/repo", id: "first" }]);
  fail = false;
  await poller.pollRepo("owner/repo");
  assert.deepEqual(markers(), ["first", "failed", "failed", "latest"]);
  assert.equal(cursors.get("owner/repo"), "latest");
  await poller.pollRepo("owner/repo");
  assert.equal(routed.length, 4);
});

test("a failure on the oldest new event leaves the original cursor unchanged", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [event("later"), event("failed"), event("baseline")];
  route = async (type, payload) => {
    routed.push({ type, payload });
    throw new Error("delivery failed");
  };
  await poller.pollRepo("owner/repo");
  assert.deepEqual(markers(), ["failed"]);
  assert.deepEqual(writes, []);
  assert.equal(cursors.get("owner/repo"), "baseline");
});

test("push normalization failure persists prior progress and retries before later events", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [event("later"), event("push", "PushEvent", { marker: "push", before: "base", head: "head" }), event("first"), event("baseline")];
  const compare = octokit.repos.compareCommitsWithBasehead;
  octokit.repos.compareCommitsWithBasehead = async () => { throw new Error("compare failed"); };
  await poller.pollRepo("owner/repo");
  assert.deepEqual(markers(), ["first"]);
  assert.equal(cursors.get("owner/repo"), "first");
  octokit.repos.compareCommitsWithBasehead = compare;
  await poller.pollRepo("owner/repo");
  assert.deepEqual(markers(), ["first", "push", "later"]);
  assert.equal(routed[1].payload.commits[0].id, "head");
  assert.equal(routed[1].payload.after, "head");
  assert.equal(cursors.get("owner/repo"), "later");
});

test("PR detail failure retains the cursor and recovered PR is delivered on the next round", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [event("later"), event("pr", "PullRequestEvent", { marker: "pr", pull_request: { number: 7, merged: false } }), event("baseline")];
  const recover = fetchPr;
  fetchPr = async () => { throw new Error("PR failed"); };
  await poller.pollRepo("owner/repo");
  assert.equal(routed.length, 0);
  assert.deepEqual(writes, []);
  fetchPr = recover;
  await poller.pollRepo("owner/repo");
  assert.deepEqual(markers(), ["pr", "later"]);
  assert.equal(routed[0].payload.pull_request.title, "Recovered PR");
  assert.equal(routed[0].payload.pull_request.merged, false);
  assert.equal(cursors.get("owner/repo"), "later");
});

test("unhandled events, missing payloads and intentional empty pushes are consumed", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [
    event("unknown", "CreateEvent"),
    { id: "no-payload", type: "WatchEvent" },
    event("empty-push", "PushEvent", { commits: [], head: "head" }),
    event("baseline"),
  ];
  octokit.repos.compareCommitsWithBasehead = async () => { throw new Error("unexpected recovery"); };
  await poller.pollRepo("owner/repo");
  assert.equal(routed.length, 2);
  assert.equal(routed[0].type, "push");
  assert.deepEqual(routed[0].payload.commits, []);
  assert.equal(routed[1].payload.action, "created");
  assert.equal(cursors.get("owner/repo"), "unknown");
  await poller.pollRepo("owner/repo");
  assert.equal(routed.length, 2);
});

test("a round containing only unhandled events still advances its cursor", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [event("unknown", "DeleteEvent"), event("baseline")];
  await poller.pollRepo("owner/repo");
  assert.deepEqual(writes, [{ repo: "owner/repo", id: "unknown" }]);
  assert.equal(routed.length, 0);
});

test("empty event responses and fetch failures never change a cursor", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [];
  await poller.pollRepo("owner/repo");
  octokit.activity.listRepoEvents = async () => { throw new Error("API unavailable"); };
  await assert.rejects(poller.pollRepo("owner/repo"), /API unavailable/);
  assert.deepEqual(writes, []);
  assert.equal(cursors.get("owner/repo"), "baseline");
});

test("pollAll releases isPolling after a config exception and works on the next call", async () => {
  const poller = new GitHubEventPoller({});
  configError = new Error("config unavailable");
  await assert.rejects(poller.pollAll(), /config unavailable/);
  assert.equal(poller.isPolling, false);
  configError = null;
  pages[1] = [event("new"), event("baseline")];
  await poller.pollAll();
  assert.deepEqual(markers(), ["new"]);
  assert.equal(poller.isPolling, false);
});

test("pollAll releases isPolling after repository collection throws", async () => {
  const poller = new GitHubEventPoller({});
  config.subscriptions = null;
  await assert.rejects(poller.pollAll());
  assert.equal(poller.isPolling, false);
  config.subscriptions = [{ repo: "owner/repo" }];
  await poller.pollAll();
  assert.equal(requests.length, 1);
});

test("disabled polling and empty subscriptions both release isPolling", async () => {
  const poller = new GitHubEventPoller({});
  config.github.polling_enabled = false;
  await poller.pollAll();
  assert.equal(poller.isPolling, false);
  config.github.polling_enabled = true;
  config.subscriptions = [];
  await poller.pollAll();
  assert.equal(poller.isPolling, false);
  assert.equal(requests.length, 0);
});

test("pollAll prevents concurrent rounds and skips duplicate or wildcard repositories", async () => {
  const poller = new GitHubEventPoller({});
  config.subscriptions.push({ repo: "owner/repo" }, { repo: "owner/*" });
  const response = deferred();
  octokit.activity.listRepoEvents = async (params) => {
    requests.push(params);
    return response.promise;
  };
  const first = poller.pollAll();
  await poller.pollAll();
  assert.equal(requests.length, 1);
  response.resolve({ data: [event("baseline")] });
  await first;
  assert.equal(poller.isPolling, false);
});

test("a rate limit stops remaining repositories and releases isPolling", async () => {
  const poller = new GitHubEventPoller({});
  config.subscriptions.push({ repo: "owner/other" });
  octokit.activity.listRepoEvents = async (params) => {
    requests.push(params);
    throw Object.assign(new Error("forbidden"), { status: 403 });
  };
  await poller.pollAll();
  assert.equal(requests.length, 1);
  assert.deepEqual(writes, []);
  assert.equal(poller.isPolling, false);
});

test("start immediately polls after initializing a baseline instead of waiting an interval", async (t) => {
  const poller = new GitHubEventPoller({});
  cursors.clear();
  const { timers, cleared } = fakeTimers(t);
  octokit.activity.listRepoEvents = async (params) => {
    requests.push(params);
    return { data: params.per_page === 1 ? [event("baseline")] : [event("new"), event("baseline")] };
  };
  await poller.start();
  assert.deepEqual(requests.map((request) => request.per_page), [1, 100]);
  assert.deepEqual(markers(), ["new"]);
  assert.equal(cursors.get("owner/repo"), "new");
  assert.equal(timers.length, 1);
  assert.equal(timers[0].interval, 60000);
  poller.stop();
  assert.deepEqual(cleared, timers);
  assert.equal(poller.timer, null);
});

test("start with a saved cursor immediately catches up without initializing over it", async (t) => {
  const poller = new GitHubEventPoller({});
  const { timers } = fakeTimers(t);
  pages[1] = [event("new"), event("baseline")];
  await poller.start();
  assert.deepEqual(requests.map((request) => request.per_page), [100]);
  assert.deepEqual(markers(), ["new"]);
  assert.equal(timers.length, 1);
  poller.stop();
});

test("stop during async initialization prevents stale state writes and timer recreation", async (t) => {
  const poller = new GitHubEventPoller({});
  cursors.clear();
  const { timers } = fakeTimers(t);
  const response = deferred();
  octokit.activity.listRepoEvents = async () => response.promise;
  const starting = poller.start();
  poller.stop();
  response.resolve({ data: [event("stale-baseline")] });
  await starting;
  assert.equal(timers.length, 0);
  assert.equal(poller.timer, null);
  assert.equal(poller.hasInitialized, false);
  assert.deepEqual(writes, []);
});

test("restart during initialization creates only the current generation's timer", async (t) => {
  const poller = new GitHubEventPoller({});
  cursors.clear();
  const staleResponse = deferred();
  const timerCreated = deferred();
  const timers = [];
  t.mock.method(global, "setInterval", (callback, interval) => {
    const timer = { callback, interval };
    timers.push(timer);
    timerCreated.resolve();
    return timer;
  });
  t.mock.method(global, "clearInterval", () => {});
  let initializationCalls = 0;
  octokit.activity.listRepoEvents = async (params) => {
    requests.push(params);
    if (params.per_page === 1 && ++initializationCalls === 1) return staleResponse.promise;
    return { data: [event("current-baseline")] };
  };
  const oldStart = poller.start();
  poller.restart();
  await timerCreated.promise;
  staleResponse.resolve({ data: [event("stale-baseline")] });
  await oldStart;
  assert.equal(timers.length, 1);
  assert.equal(poller.timer, timers[0]);
  assert.equal(cursors.get("owner/repo"), "current-baseline");
  assert.deepEqual(writes, [{ repo: "owner/repo", id: "current-baseline" }]);
  poller.stop();
});

test("stop during the immediate first poll also prevents timer recreation", async (t) => {
  const poller = new GitHubEventPoller({});
  const { timers } = fakeTimers(t);
  const enteredPoll = deferred();
  const response = deferred();
  octokit.activity.listRepoEvents = async () => {
    enteredPoll.resolve();
    return response.promise;
  };
  const starting = poller.start();
  await enteredPoll.promise;
  poller.stop();
  response.resolve({ data: [event("baseline")] });
  await starting;
  assert.equal(poller.isPolling, false);
  assert.equal(timers.length, 0);
  assert.equal(poller.timer, null);
});

test("a permanently failing event is skipped after the attempt cap so later events flow", async () => {
  const { MAX_EVENT_ATTEMPTS } = require("../dist/github/poller");
  const poller = new GitHubEventPoller({});
  pages[1] = [event("later"), event("broken"), event("baseline")];
  route = async (type, payload) => {
    routed.push({ type, payload });
    if (payload.marker === "broken") throw new Error("this target will never recover");
  };

  for (let round = 1; round <= MAX_EVENT_ATTEMPTS; round++) {
    await poller.pollRepo("owner/repo");
    if (round < MAX_EVENT_ATTEMPTS) {
      // Still retrying: the failed event blocks the cursor but not for long.
      assert.equal(cursors.get("owner/repo"), "baseline");
    }
  }

  // Retried exactly MAX_EVENT_ATTEMPTS times, then dropped so later events run.
  assert.equal(markers().filter((marker) => marker === "broken").length, MAX_EVENT_ATTEMPTS);
  assert.deepEqual(markers().filter((marker) => marker === "later"), ["later"]);
  assert.equal(cursors.get("owner/repo"), "later");
  assert.equal(poller.eventFailures.size, 0);
  assert.ok(
    console.error.mock.calls.some((call) => /Giving up on event/.test(String(call.arguments[0]))),
    "expected a visible give-up log"
  );
});

test("a successful delivery clears the event failure counter", async () => {
  const poller = new GitHubEventPoller({});
  pages[1] = [event("flaky"), event("baseline")];
  let attempts = 0;
  route = async (type, payload) => {
    routed.push({ type, payload });
    if (++attempts <= 2) throw new Error("temporary outage");
  };

  await poller.pollRepo("owner/repo");
  await poller.pollRepo("owner/repo");
  assert.equal(poller.eventFailures.size, 1);
  assert.equal(cursors.get("owner/repo"), "baseline");

  await poller.pollRepo("owner/repo");
  assert.equal(cursors.get("owner/repo"), "flaky");
  assert.equal(poller.eventFailures.size, 0);
  assert.equal(routed.length, 3);
});

