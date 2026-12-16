import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";

import {
  importAccounts,
  loadModelsDev,
  readModelIds,
  readQuotaCached,
  requestJson,
  usageFromQuota,
} from "../lib.mjs";

const SOURCE = "https://models.opencode.ai/models.json";
const NOW = Date.parse("2026-11-23T02:00:00Z");
const CATALOG = {
  "deepseek/fixture-model": {
    name: "Fixture Model",
    limit: { context: 4096, output: 1024 },
    modalities: { input: ["text"], output: ["text"] },
  },
};

function quota(remaining = 98.4) {
  return {
    user: {
      job_id: "UT000001",
      email: "fixture@example.com",
      display_name: "Fixture User",
    },
    groups: [{
      key: "domestic",
      models: ["fixture-model"],
      remaining_daily_percent: remaining,
      remaining_monthly_percent: remaining,
    }],
  };
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

function nextTurn() {
  return timers.setImmediate();
}

async function cacheFileFor(context, contents) {
  const folder = await mkdtemp(join(tmpdir(), "magpie-uniontech-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const cacheFile = join(folder, "models-dev.json");
  if (contents) await writeFile(cacheFile, JSON.stringify(contents));
  return cacheFile;
}

function mockRequestTimers(context) {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  let elapsed = 0;
  context.mock.method(performance, "now", () => elapsed);
  context.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    setTimeout(() => {
      const error = new Error("Request deadline reached");
      error.name = "TimeoutError";
      controller.abort(error);
    }, ms);
    return controller.signal;
  });
  return (ms) => {
    elapsed += ms;
    context.mock.timers.tick(ms);
  };
}

test("cancelling the first quota reader leaves the second reader running", async () => {
  const response = deferred();
  const controller = new AbortController();
  const reason = new Error("First reader cancelled");
  let requests = 0;
  let transportSignal;
  const fetchImpl = async (_url, { signal }) => {
    requests += 1;
    transportSignal = signal;
    return response.promise;
  };

  const first = readQuotaCached("first-reader-cancelled", {
    signal: controller.signal,
    fetchImpl,
  });
  const firstFailure = assert.rejects(first, (error) => error === reason);
  const second = readQuotaCached("first-reader-cancelled", { fetchImpl });
  controller.abort(reason);
  await firstFailure;

  assert.equal(requests, 1);
  assert.equal(transportSignal.aborted, false);
  response.resolve(jsonResponse(quota()));
  const data = await second;
  assert.deepEqual(data, quota());
  assert.equal(await readQuotaCached("first-reader-cancelled", { fetchImpl }), data);
  assert.equal(requests, 1);
});

test("cancelling a later quota reader does not cancel the first reader", async () => {
  const response = deferred();
  const controller = new AbortController();
  const reason = new Error("Second reader cancelled");
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return response.promise;
  };

  const first = readQuotaCached("second-reader-cancelled", { fetchImpl });
  const second = readQuotaCached("second-reader-cancelled", {
    signal: controller.signal,
    fetchImpl,
  });
  const secondFailure = assert.rejects(second, (error) => error === reason);
  controller.abort(reason);
  await secondFailure;
  response.resolve(jsonResponse(quota()));
  assert.deepEqual(await first, quota());
  assert.equal(requests, 1);
});

test("an already cancelled quota reader starts no request", async () => {
  const controller = new AbortController();
  const reason = new Error("Already cancelled");
  controller.abort(reason);
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return jsonResponse(quota());
  };

  await assert.rejects(readQuotaCached("already-cancelled", {
    signal: controller.signal,
    fetchImpl,
  }), (error) => error === reason);
  assert.equal(requests, 0);
});

test("cancelling every shared quota reader aborts the underlying request", async () => {
  const response = deferred();
  const reasons = [new Error("First reader cancelled"), new Error("Second reader cancelled")];
  let requests = 0;
  let transportSignal;
  const fetchImpl = async (_url, { signal }) => {
    requests += 1;
    transportSignal = signal;
    return response.promise;
  };

  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = readQuotaCached("all-readers-cancelled", {
    signal: firstController.signal,
    fetchImpl,
  });
  const second = readQuotaCached("all-readers-cancelled", {
    signal: secondController.signal,
    fetchImpl,
  });
  const failures = Promise.all([
    assert.rejects(first, (error) => error === reasons[0]),
    assert.rejects(second, (error) => error === reasons[1]),
  ]);
  await nextTurn();
  firstController.abort(reasons[0]);
  secondController.abort(reasons[1]);
  await failures;

  assert.equal(requests, 1);
  assert.equal(transportSignal.aborted, true);
});

test("different accounts read their own raw quota concurrently", async () => {
  const response = deferred();
  const authorizations = [];
  const fetchImpl = async (_url, { headers }) => {
    authorizations.push(headers.Authorization);
    await response.promise;
    return jsonResponse(quota(headers.Authorization.endsWith("account-a") ? 80 : 60));
  };

  const first = readQuotaCached("parallel-account-a", { fetchImpl });
  const second = readQuotaCached("parallel-account-b", { fetchImpl });
  assert.deepEqual(authorizations, [
    "Bearer parallel-account-a",
    "Bearer parallel-account-b",
  ]);
  response.resolve();
  const [firstQuota, secondQuota] = await Promise.all([first, second]);
  assert.deepEqual(firstQuota, quota(80));
  assert.deepEqual(secondQuota, quota(60));
});

for (const accountCount of [17, 128]) {
  test(`${accountCount} accounts retain their own raw quota for the full cache lifetime`, async (context) => {
    let now = NOW;
    let requests = 0;
    context.mock.method(Date, "now", () => now);
    const tokens = Array.from({ length: accountCount }, (_value, index) =>
      `retained-${accountCount}-account-${index}`
    );
    const fetchImpl = async (_url, { headers }) => {
      requests += 1;
      const data = quota();
      data.user.job_id = headers.Authorization.slice("Bearer ".length);
      return jsonResponse(data);
    };

    const snapshots = await Promise.all(tokens.map((token) => readQuotaCached(token, { fetchImpl })));
    assert.equal(requests, accountCount);
    assert.equal(new Set(snapshots).size, accountCount);
    now += 29_999;
    const cached = await Promise.all(tokens.map((token) => readQuotaCached(token, { fetchImpl })));
    assert.equal(requests, accountCount);
    for (const [index, data] of cached.entries()) {
      assert.equal(data, snapshots[index]);
      assert.equal(data.user.job_id, tokens[index]);
    }

    now += 1;
    const fresh = await Promise.all(tokens.map((token) => readQuotaCached(token, { fetchImpl })));
    assert.equal(requests, accountCount * 2);
    for (const [index, data] of fresh.entries()) {
      assert.notEqual(data, snapshots[index]);
      assert.equal(data.user.job_id, tokens[index]);
      assert.equal(await readQuotaCached(tokens[index], { fetchImpl }), data);
    }
    assert.equal(requests, accountCount * 2);
  });
}

test("each account reuses only its latest raw quota without changing older snapshots", async (context) => {
  let now = NOW;
  let requests = 0;
  context.mock.method(Date, "now", () => now);
  const token = "latest-raw-quota-only";
  const fetchImpl = async () => {
    requests += 1;
    return jsonResponse(quota(requests === 1 ? 80 : 60));
  };

  const first = await readQuotaCached(token, { fetchImpl });
  now += 5_000;
  const latest = await readQuotaCached(token, { fetchImpl, force: true });
  assert.notEqual(latest, first);
  assert.deepEqual(first, quota(80));
  assert.deepEqual(latest, quota(60));
  now += 29_999;
  assert.equal(await readQuotaCached(token, { fetchImpl }), latest);
  assert.equal(requests, 2);
  now += 1;
  const fresh = await readQuotaCached(token, { fetchImpl });
  assert.notEqual(fresh, latest);
  assert.equal(await readQuotaCached(token, { fetchImpl }), fresh);
  assert.equal(requests, 3);
  assert.deepEqual(first, quota(80));
});

test("quota cache honors an explicit ttl longer than the default", async (context) => {
  let now = NOW;
  context.mock.method(Date, "now", () => now);
  let requests = 0;
  const token = "long-lived-quota-cache";
  const fetchImpl = async () => {
    requests += 1;
    return jsonResponse(quota(requests === 1 ? 80 : 60));
  };

  const first = await readQuotaCached(token, { fetchImpl, ttlMs: 60_000 });
  now += 45_000;
  assert.equal(await readQuotaCached(token, { fetchImpl, ttlMs: 60_000 }), first);
  assert.equal(requests, 1);

  now += 15_000;
  const fresh = await readQuotaCached(token, { fetchImpl, ttlMs: 60_000 });
  assert.notEqual(fresh, first);
  assert.deepEqual(fresh, quota(60));
  assert.equal(requests, 2);
});

for (const responseDelay of [10_000, 14_999]) {
  test(`a quota response taking ${responseDelay}ms succeeds once for shared readers within the total budget`, async (context) => {
    const tick = mockRequestTimers(context);
    let requests = 0;
    let transportSignal;
    let completed;
    let failure;
    const token = `slow-successful-quota-${responseDelay}`;
    const fetchImpl = async (_url, { signal }) => {
      requests += 1;
      transportSignal = signal;
      await timers.setTimeout(responseDelay, undefined, { signal });
      return jsonResponse(quota());
    };
    const pending = Promise.all([
      readQuotaCached(token, { fetchImpl }),
      readQuotaCached(token, { fetchImpl }),
    ]).then(
      (values) => { completed = values; },
      (error) => { failure = error; },
    );

    tick(9_000);
    await nextTurn();
    const abortedAtNineSeconds = transportSignal.aborted;
    tick(responseDelay - 9_000);
    await nextTurn();
    const completedOnTime = completed;
    tick(15_000 - responseDelay);
    await pending;

    assert.equal(abortedAtNineSeconds, false);
    assert.equal(failure, undefined);
    assert.deepEqual(completedOnTime[0], quota());
    assert.equal(completedOnTime[0], completedOnTime[1]);
    assert.equal(await readQuotaCached(token, { fetchImpl }), completedOnTime[0]);
    assert.equal(requests, 1);
  });
}

test("a slow retry uses the remaining total budget after a fast network failure", async (context) => {
  const tick = mockRequestTimers(context);
  let requests = 0;
  const fetchImpl = async (_url, { signal }) => {
    requests += 1;
    if (requests === 1) throw new Error("Temporary connection failure");
    await timers.setTimeout(14_000, undefined, { signal });
    return jsonResponse(quota());
  };
  const task = requestJson("/api/me/quota", {}, { fetchImpl }).then(
    (data) => ({ data }),
    (error) => ({ error }),
  );
  await nextTurn();
  tick(249);
  await nextTurn();
  assert.equal(requests, 1);
  tick(1);
  await nextTurn();
  assert.equal(requests, 2);
  tick(14_000);
  const result = await task;
  assert.equal(result.error, undefined);
  assert.deepEqual(result.data, quota());
  assert.equal(requests, 2);
});

test("a hung first attempt can wait for the full budget but cannot retry beyond it", async (context) => {
  const tick = mockRequestTimers(context);
  let requests = 0;
  let finished = false;
  const fetchImpl = async (_url, { signal }) => {
    requests += 1;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const task = requestJson("/api/me/quota", {}, { fetchImpl }).finally(() => { finished = true; });
  const failure = assert.rejects(task, { name: "TimeoutError" });
  tick(14_999);
  await nextTurn();
  const finishedEarly = finished;
  tick(1);
  await failure;
  assert.equal(finishedEarly, false);
  assert.equal(requests, 1);
});

test("a slow response body shares the full request budget without a shorter timeout", async (context) => {
  const tick = mockRequestTimers(context);
  const fetchImpl = async (_url, { signal }) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => {
      await timers.setTimeout(10_000, undefined, { signal });
      return JSON.stringify(quota());
    },
  });
  const task = requestJson("/api/me/quota", {}, { fetchImpl, attempts: 1 }).then(
    (data) => ({ data }),
    (error) => ({ error }),
  );
  await nextTurn();
  tick(10_000);
  const result = await task;
  assert.equal(result.error, undefined);
  assert.deepEqual(result.data, quota());
});

test("Retry-After is respected and retry attempts share a 15-second deadline", async (context) => {
  const tick = mockRequestTimers(context);
  let requests = 0;
  const fetchImpl = async (_url, { signal }) => {
    requests += 1;
    if (requests === 1) {
      await timers.setTimeout(8_000);
      return jsonResponse({ detail: "busy" }, 503, { "retry-after": "5" });
    }
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };

  const task = requestJson("/api/me/quota", {}, { fetchImpl });
  const failure = assert.rejects(task, { name: "TimeoutError" });
  tick(8_000);
  await nextTurn();
  assert.equal(requests, 1);
  tick(4_999);
  await nextTurn();
  assert.equal(requests, 1);
  tick(1);
  await nextTurn();
  assert.equal(requests, 2);
  tick(2_000);
  await failure;
  assert.equal(requests, 2);
});

test("a Retry-After beyond the remaining budget returns the HTTP error without retrying", async (context) => {
  const tick = mockRequestTimers(context);
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    await timers.setTimeout(8_000);
    return jsonResponse({ detail: "limited" }, 429, { "retry-after": "12" });
  };

  const task = requestJson("/api/me/quota", { Authorization: "Bearer long-backoff-fixture" }, { fetchImpl });
  const failure = assert.rejects(task, { status: 429 });
  tick(8_000);
  await failure;
  assert.equal(requests, 1);
});

test("Retry-After blocks later quota calls until expiry without blocking other accounts or endpoints", async (context) => {
  const tick = mockRequestTimers(context);
  const token = "rate-limited-account";
  const requests = [];
  const fetchImpl = async (url, { headers }) => {
    requests.push(url);
    if (requests.length === 1) {
      return jsonResponse({ detail: "limited" }, 429, { "retry-after": "30" });
    }
    if (url.endsWith("/v1/models")) return jsonResponse({ data: [] });
    return jsonResponse(quota(headers.Authorization === `Bearer ${token}` ? 80 : 60));
  };

  await assert.rejects(readQuotaCached(token, { fetchImpl }), { status: 429 });
  await assert.rejects(readQuotaCached(token, { fetchImpl, force: true }), {
    status: 429,
    message: /30 秒后重试/,
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(await readQuotaCached("unlimited-account", { fetchImpl }), quota(60));
  assert.deepEqual((await readModelIds("UT000001", token, { fetchImpl })).ids, []);

  tick(29_999);
  await assert.rejects(readQuotaCached(token, { fetchImpl }), { status: 429 });
  assert.equal(requests.length, 3);
  tick(1);
  assert.deepEqual(await readQuotaCached(token, { fetchImpl }), quota(80));
  assert.equal(requests.length, 4);
});

test("Retry-After from the last attempt remains in effect for the next call", async (context) => {
  const tick = mockRequestTimers(context);
  const headers = { Authorization: "Bearer last-attempt-backoff-fixture" };
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    if (requests === 1) return jsonResponse({}, 503);
    if (requests === 2) {
      return jsonResponse({}, 429, { "retry-after": new Date(NOW + 5_000).toUTCString() });
    }
    return jsonResponse(quota());
  };
  const failure = assert.rejects(requestJson("/api/me/quota", headers, { fetchImpl }), { status: 429 });
  await nextTurn();
  tick(250);
  await failure;
  await assert.rejects(requestJson("/api/me/quota", headers, { fetchImpl }), { status: 429 });
  assert.equal(requests, 2);
  tick(4_750);
  assert.deepEqual(await requestJson("/api/me/quota", headers, { fetchImpl }), quota());
  assert.equal(requests, 3);
});

test("Retry-After also accepts HTTP dates", async (context) => {
  const tick = mockRequestTimers(context);
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return requests === 1
      ? jsonResponse({ detail: "busy" }, 503, {
        "retry-after": new Date(NOW + 7_000).toUTCString(),
      })
      : jsonResponse(quota());
  };

  const task = requestJson("/api/me/quota", {}, { fetchImpl });
  await nextTurn();
  tick(6_999);
  await nextTurn();
  assert.equal(requests, 1);
  tick(1);
  assert.deepEqual(await task, quota());
  assert.equal(requests, 2);
});

test("cancellation during retry backoff stops waiting immediately", async (context) => {
  const tick = mockRequestTimers(context);
  const controller = new AbortController();
  const reason = new Error("Backoff cancelled");
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return jsonResponse({ detail: "busy" }, 503, { "retry-after": "10" });
  };

  const task = requestJson("/api/me/quota", { Authorization: "Bearer cancelled-backoff-fixture" }, {
    signal: controller.signal,
    fetchImpl,
  });
  const failure = assert.rejects(task, (error) => error === reason || error.cause === reason);
  await nextTurn();
  controller.abort(reason);
  await failure;
  tick(10_000);
  assert.equal(requests, 1);
});

test("an already cancelled JSON request does not call fetch", async () => {
  const controller = new AbortController();
  const reason = new Error("Request cancelled");
  controller.abort(reason);
  let requests = 0;

  await assert.rejects(requestJson("/api/me/quota", {}, {
    signal: controller.signal,
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(quota());
    },
  }), (error) => error === reason);
  assert.equal(requests, 0);
});

for (const [period, boundary] of [
  ["day", "2026-11-23T16:00:00Z"],
  ["month", "2026-11-30T16:00:00Z"],
]) {
  test(`quota cache expires at the Shanghai ${period} boundary`, async (context) => {
    const resetAt = Date.parse(boundary);
    let now = resetAt - 5_000;
    let requests = 0;
    const systemToken = `cache-${period}-boundary`;
    context.mock.method(Date, "now", () => now);
    const fetchImpl = async () => {
      requests += 1;
      return jsonResponse(quota(requests === 1 ? 98.4 : 100));
    };

    const first = await readQuotaCached(systemToken, { fetchImpl });
    now = resetAt - 1;
    assert.equal(await readQuotaCached(systemToken, { fetchImpl }), first);
    assert.equal(requests, 1);
    now = resetAt;
    const fresh = await readQuotaCached(systemToken, { fetchImpl });
    assert.equal(requests, 2);
    assert.equal(usageFromQuota(fresh, {}, new Date(now)).windows[0].used, 0);
    assert.equal(first.groups[0].remaining_daily_percent, 98.4);
  });

  test(`a quota request crossing the ${period} boundary refetches in the new period`, async (context) => {
    const resetAt = Date.parse(boundary);
    let now = resetAt - 5_000;
    let requests = 0;
    const systemToken = `inflight-${period}-boundary`;
    context.mock.method(Date, "now", () => now);
    const fetchImpl = async () => {
      requests += 1;
      if (requests === 1) {
        now = resetAt;
        return jsonResponse(quota(98.4));
      }
      return jsonResponse(quota(100));
    };

    const [usageRaw, modelsRaw] = await Promise.all([
      readQuotaCached(systemToken, { fetchImpl }),
      readQuotaCached(systemToken, { fetchImpl }),
    ]);
    assert.equal(requests, 2);
    assert.equal(usageRaw, modelsRaw);
    assert.deepEqual(usageRaw, quota(100));
    assert.equal(await readQuotaCached(systemToken, { fetchImpl }), usageRaw);
    assert.equal(requests, 2);
  });
}

test("models metadata requests ignore obsolete cached URLs and their validators", async (context) => {
  const cacheFile = await cacheFileFor(context, {
    source: "https://models.dev/models.json",
    fetchedAt: Date.now() - 7 * 60 * 60 * 1000,
    etag: '"old-source"',
    lastModified: "Sun, 22 Nov 2026 00:00:00 GMT",
    entries: [["fixture-model", { provider: "deepseek", entry: { name: "Old Model" } }]],
  });
  const requests = [];
  const fetchImpl = async (url, { headers }) => {
    requests.push(url);
    assert.equal(headers["If-None-Match"], undefined);
    assert.equal(headers["If-Modified-Since"], undefined);
    return jsonResponse(CATALOG, 200, { etag: '"new-source"' });
  };

  const index = await loadModelsDev({ cacheFile, fetchImpl });
  assert.deepEqual(requests, [SOURCE]);
  assert.equal(index.get("fixture-model").entry.name, "Fixture Model");
  const saved = JSON.parse(await readFile(cacheFile, "utf8"));
  assert.equal(saved.source, SOURCE);
  assert.equal(saved.etag, '"new-source"');
  assert.equal(saved.sources, undefined);
});

test("an empty metadata cache is not treated as fresh", async (context) => {
  const cacheFile = await cacheFileFor(context, {
    source: SOURCE,
    fetchedAt: Date.now(),
    etag: '"empty"',
    entries: [],
  });
  let requests = 0;
  const fetchImpl = async (url, { headers }) => {
    requests += 1;
    assert.equal(url, SOURCE);
    assert.equal(headers["If-None-Match"], undefined);
    return jsonResponse(CATALOG);
  };

  const index = await loadModelsDev({ cacheFile, fetchImpl });
  assert.equal(index.size, 1);
  assert.equal(requests, 1);
});

test("same-source metadata validators survive disk reloads and 304 replies", async (context) => {
  const cacheFile = await cacheFileFor(context, {
    source: SOURCE,
    fetchedAt: Date.now() - 7 * 60 * 60 * 1000,
    etag: '"same-source"',
    lastModified: "Mon, 23 Nov 2026 00:00:00 GMT",
    entries: [["fixture-model", { provider: "deepseek", entry: CATALOG["deepseek/fixture-model"] }]],
  });
  let requests = 0;
  const fetchImpl = async (url, { headers }) => {
    requests += 1;
    assert.equal(url, SOURCE);
    assert.equal(headers["If-None-Match"], '"same-source"');
    assert.equal(headers["If-Modified-Since"], "Mon, 23 Nov 2026 00:00:00 GMT");
    return new Response(null, { status: 304 });
  };

  const index = await loadModelsDev({ cacheFile, fetchImpl });
  assert.equal(index.get("fixture-model").entry.name, "Fixture Model");
  assert.equal(requests, 1);
  assert.equal(await loadModelsDev({ cacheFile, fetchImpl }), index);
  assert.equal(requests, 1);
});

test("cancelling one metadata reader leaves the shared public download running", async (context) => {
  const cacheFile = await cacheFileFor(context);
  const response = deferred();
  const controller = new AbortController();
  const reason = new Error("Metadata reader cancelled");
  let requests = 0;
  let transportSignal;
  const fetchImpl = async (_url, { signal }) => {
    requests += 1;
    transportSignal = signal;
    return response.promise;
  };

  const first = loadModelsDev({ cacheFile, fetchImpl, signal: controller.signal });
  const firstFailure = assert.rejects(first, (error) => error === reason);
  const second = loadModelsDev({ cacheFile, fetchImpl });
  controller.abort(reason);
  await firstFailure;
  assert.equal(transportSignal.aborted, false);
  response.resolve(jsonResponse(CATALOG));
  const index = await second;
  assert.equal(index.get("fixture-model").entry.name, "Fixture Model");
  assert.equal(requests, 1);
});

test("imports beyond the host limit fail before any account is queried", async () => {
  const accounts = Array.from({ length: 101 }, (_, index) => ({
    systemToken: `overflow-system-${index}`,
    apiKey: `overflow-key-${index}`,
  }));
  let requests = 0;
  const results = await importAccounts([JSON.stringify(accounts)], {
    fetchImpl: async () => {
      requests += 1;
      throw new Error("Should not query any accounts");
    },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0].type, "failed");
  assert.match(results[0].error, /100/);
  assert.match(results[0].error, /101/);
  assert.match(results[0].error, /未导入任何账号/);
  assert.equal(requests, 0);
});

test("import limits count unique accounts rather than duplicate rows", async () => {
  const accounts = Array.from({ length: 101 }, () => ({
    systemToken: "duplicate-system-token",
    apiKey: "duplicate-api-key",
  }));
  let requests = 0;
  const fetchImpl = async (url) => {
    requests += 1;
    return url.endsWith("/api/me/quota")
      ? jsonResponse(quota())
      : jsonResponse({ data: [] });
  };

  const results = await importAccounts([JSON.stringify(accounts)], { fetchImpl });
  assert.equal(results.length, 1);
  assert.equal(results[0].type, "success");
  assert.equal(requests, 2);
});

test("invalid import rows count toward the host result limit and cannot hide later results", async () => {
  const accounts = Array.from({ length: 99 }, (_value, index) => ({
    systemToken: `mixed-overflow-system-${index}`,
    apiKey: `mixed-overflow-key-${index}`,
  }));
  accounts.splice(50, 0, {}, {});
  let requests = 0;
  const results = await importAccounts([JSON.stringify(accounts)], {
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(quota());
    },
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].type, "failed");
  assert.match(results[0].error, /100/);
  assert.match(results[0].error, /101/);
  assert.match(results[0].error, /未导入任何账号/);
  assert.equal(requests, 0);
});

test("package and lockfile versions agree", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  const lockfile = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url)));
  assert.equal(lockfile.version, packageJson.version);
  assert.equal(lockfile.packages[""].version, packageJson.version);
});
