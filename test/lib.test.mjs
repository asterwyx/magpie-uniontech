import test from "node:test";
import assert from "node:assert/strict";
import UnionTechPlugin from "../index.mjs";

import {
  authParts,
  authorizeAccount,
  buildModelsDevIndex,
  importAccounts,
  loadModelsDev,
  loadStaticModels,
  modelConfig,
  modelsFromQuota,
  naturalResetAt,
  parseAccountImport,
  providerConfig,
  readQuotaCached,
  requestJson,
  usageFromQuota,
} from "../lib.mjs";

const QUOTA = {
  user: {
    job_id: "UT005218",
    display_name: "Test User",
    email: "test@example.com",
  },
  groups: [
    {
      key: "domestic",
      models: ["glm-5.3-flash", "deepseek-v4.1-flash"],
      remaining_daily_percent: 98.4,
      remaining_monthly_percent: 91.8,
      usage: { total_tokens: 123456, unpriced_models: [] },
    },
    {
      key: "global",
      models: ["flux-2-pro"],
      remaining_daily_percent: 100,
      remaining_monthly_percent: 100,
      usage: { total_tokens: 0, unpriced_models: [] },
    },
  ],
};

const NOW = new Date("2026-11-23T02:00:00Z");
const DAY_RESET = "2026-11-23T16:00:00.000Z";
const MONTH_RESET = "2026-11-30T16:00:00.000Z";
const STATIC_MODEL_IDS = [
  "glm-5.3",
  "deepseek-v4-pro-0813",
  "deepseek-v4.1-flash-1017",
  "kimi-k3.1-pro",
  "minimax-m3.1-flash",
  "minimax-m4",
  "deepseek-v4.1-flash-1214",
  "glm-5.3-flash",
  "MiniMax-M3",
  "qwen3.8-flash",
];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("authParts reads the API key and system token", () => {
  assert.deepEqual(
    authParts({
      key: "api-key",
      metadata: {
        accessToken: "system-token",
        jobId: "UT005218",
        email: "test@example.com",
      },
    }),
    {
      apiKey: "api-key",
      systemToken: "system-token",
      jobId: "UT005218",
      email: "test@example.com",
      displayName: "",
    },
  );
});

test("naturalResetAt uses natural days and months in Asia/Shanghai", () => {
  assert.equal(naturalResetAt(NOW, "day"), DAY_RESET);
  assert.equal(naturalResetAt(NOW, "month"), MONTH_RESET);
});

test("usageFromQuota shows fixed categories and natural reset times", () => {
  const usage = usageFromQuota(QUOTA, {
    displayName: "Test User",
    email: "test@example.com",
    jobId: "UT005218",
  }, NOW);
  assert.equal(usage.plan, "UnionTech");
  assert.equal(usage.user, "Test User");
  assert.deepEqual(usage.windows, [
    { name: "日额度", used: 1.6, resetsAt: DAY_RESET },
    { name: "月额度", used: 8.2, resetsAt: MONTH_RESET },
  ]);
});

test("usageFromQuota keeps the same categories for incomplete accounts", () => {
  const usage = usageFromQuota(
    {
      user: {},
      groups: [
        {
          key: "domestic",
          remaining_daily_percent: null,
          remaining_monthly_percent: undefined,
        },
      ],
    },
    {
      displayName: "Another User",
      email: "another@example.com",
      jobId: "UT000001",
    },
    NOW,
  );
  assert.equal(usage.user, "Another User");
  assert.deepEqual(usage.windows, [
    { name: "日额度", display: "—", resetsAt: DAY_RESET },
    { name: "月额度", display: "—", resetsAt: MONTH_RESET },
  ]);
});

test("usageFromQuota shows both categories when no quota group exists", () => {
  const usage = usageFromQuota({ user: {}, groups: [] }, {
    email: "empty@example.com",
  }, NOW);
  assert.equal(usage.user, "");
  assert.deepEqual(usage.windows, [
    { name: "日额度", display: "—", resetsAt: DAY_RESET },
    { name: "月额度", display: "—", resetsAt: MONTH_RESET },
  ]);
});

test("usageFromQuota treats nonnumeric values as unknown rather than exhausted", () => {
  const unknownValues = [
    null, undefined, "", "  ", false, true, [], [0], {}, NaN, Infinity, "Infinity", "invalid",
  ];
  for (const value of unknownValues) {
    const usage = usageFromQuota({
      groups: [{
        key: "domestic",
        remaining_daily_percent: value,
        remaining_monthly_percent: value,
      }],
    }, {}, NOW);
    assert.deepEqual(usage.windows, [
      { name: "日额度", display: "—", resetsAt: DAY_RESET },
      { name: "月额度", display: "—", resetsAt: MONTH_RESET },
    ]);
  }
});

test("usageFromQuota preserves numeric zero and accepts nonempty numeric strings", () => {
  for (const value of [0, "0", " 0 "]) {
    const usage = usageFromQuota({
      groups: [{
        key: "domestic",
        remaining_daily_percent: value,
        remaining_monthly_percent: " 98.4 ",
      }],
    }, {}, NOW);
    assert.deepEqual(usage.windows, [
      { name: "日额度", used: 100, resetsAt: DAY_RESET },
      { name: "月额度", used: 1.6, resetsAt: MONTH_RESET },
    ]);
  }
});

test("modelConfig trusts models.dev explicit values", () => {
  const config = modelConfig("glm-5.3-flash", {
    name: "GLM-5.3-Flash",
    attachment: true,
    reasoning: true,
    tool_call: true,
    temperature: false,
    cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 },
    limit: { context: 1_000_000, output: 131_072 },
    modalities: { input: ["text", "image"], output: ["text"] },
  });
  assert.equal(config.name, "GLM-5.3-Flash");
  assert.deepEqual(config.limit, { context: 1_000_000, output: 131_072 });
  assert.deepEqual(config.modalities.input, ["text", "image"]);
  assert.equal(config.reasoning, true);
  assert.equal(config.attachment, true);
  assert.equal(config.temperature, false);
  assert.deepEqual(config.cost, { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 });

  const explicitFalse = modelConfig("deepseek-v4.1-flash", {
    name: "DeepSeek",
    reasoning: false,
    tool_call: false,
    attachment: false,
    limit: { context: 4096, output: 0 },
    modalities: { input: ["text"], output: ["text"] },
  });
  assert.equal(explicitFalse.reasoning, undefined);
  assert.equal(explicitFalse.tool_call, false);
  assert.equal(explicitFalse.attachment, undefined);
  assert.deepEqual(explicitFalse.limit, { context: 4096, output: 0 });
});

test("modelConfig infers models models.dev does not have", () => {
  assert.equal(modelConfig("unknown-image").modalities.output[0], "image");
  assert.equal(modelConfig("unknown-model").name, "unknown-model");
  assert.equal(modelConfig("unknown-vl").attachment, true);
});

test("buildModelsDevIndex prefers the upstream vendor over resellers", () => {
  const index = buildModelsDevIndex({
    "reseller/glm-5.2": { name: "Reseller GLM" },
    "zhipuai/glm-5.2": { name: "GLM-5.2" },
  });
  assert.equal(index.get("glm-5.2").provider, "zhipuai");
  assert.equal(index.get("glm-5.2").entry.name, "GLM-5.2");
});

test("loadModelsDev falls back to an alternate mirror", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url !== "https://models.opencode.ai/models.json") {
      throw new Error("unreachable");
    }
    return jsonResponse({
      "deepseek/deepseek-v4-pro-0813": {
        name: "DeepSeek V4 Pro 0813",
        reasoning: true,
        tool_call: true,
        limit: { context: 1_000_000, output: 384_000 },
        modalities: { input: ["text"], output: ["text"] },
      },
    });
  };
  const index = await loadModelsDev({ fetchImpl, force: true });
  assert.equal(index.get("deepseek-v4-pro-0813").entry.name, "DeepSeek V4 Pro 0813");
  assert.ok(seen.includes("https://models.opencode.ai/models.json"));
});

test("loadModelsDev follows ETag with If-None-Match", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init?.headers ?? {} });
    if (url !== "https://models.opencode.ai/models.json") {
      throw new Error("unreachable");
    }
    if (init?.headers?.["If-None-Match"] === '"v1"') {
      return new Response(null, { status: 304 });
    }
    return new Response(JSON.stringify({
      "deepseek/deepseek-v4-pro-0813": {
        name: "DeepSeek V4 Pro 0813",
        reasoning: true,
        tool_call: true,
        limit: { context: 1_000_000, output: 384_000 },
        modalities: { input: ["text"], output: ["text"] },
      },
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        etag: '"v1"',
      },
    });
  };

  const first = await loadModelsDev({ fetchImpl, force: true });
  const second = await loadModelsDev({ fetchImpl, force: true });
  assert.equal(first.get("deepseek-v4-pro-0813").entry.name, "DeepSeek V4 Pro 0813");
  assert.equal(second.get("deepseek-v4-pro-0813").entry.name, "DeepSeek V4 Pro 0813");
  assert.ok(seen.some(({ url, headers }) =>
    url === "https://models.opencode.ai/models.json" &&
    headers["If-None-Match"] === '"v1"'
  ));
});

test("modelsFromQuota ignores unavailable groups", () => {
  assert.deepEqual(modelsFromQuota(QUOTA), [
    "glm-5.3-flash",
    "deepseek-v4.1-flash",
  ]);
});

test("modelsFromQuota accepts a valid empty list and rejects malformed lists", () => {
  assert.deepEqual(modelsFromQuota({ groups: [{ key: "domestic", models: [] }] }), []);
  assert.deepEqual(modelsFromQuota({
    groups: [{ key: "domestic", models: [" fixture-model ", "fixture-model"] }],
  }), ["fixture-model"]);
  const malformed = [
    null,
    {},
    { groups: [] },
    { groups: [{ key: "domestic" }] },
    ...[null, {}, "fixture-model", [null], [""], ["  "], ["fixture-model", 0]].map((models) => ({
      groups: [{ key: "domestic", models }],
    })),
  ];
  for (const payload of malformed) {
    assert.throws(() => modelsFromQuota(payload), /模型列表/);
  }
});

test("the models hook returns an empty list without mutating the provider or invalidating quota", async (context) => {
  let requests = 0;
  const systemToken = "empty-model-list-test-token";
  const quota = structuredClone(QUOTA);
  quota.groups[0].models = [];
  context.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/api/me/quota")) {
      requests += 1;
      return jsonResponse(quota);
    }
    assert.equal(url, "https://models.opencode.ai/models.json");
    return jsonResponse({ "fixture/fixture-model": { name: "Fixture Model" } });
  });
  const plugin = await UnionTechPlugin();
  const provider = { id: "uniontech", models: { "outdated-model": { id: "outdated-model" } } };
  const before = structuredClone(provider);
  const auth = { key: "fixture-api-key", metadata: { accessToken: systemToken } };
  assert.deepEqual(await plugin.provider.models(provider, { auth }), {});
  assert.deepEqual(provider, before);
  const usage = await plugin.auth.usage(async () => auth, provider);
  assert.equal(usage.windows[0].used, 1.6);
  assert.deepEqual(await plugin.provider.models(provider, { auth }), {});
  assert.equal(requests, 1);
});

test("static model list mirrors the UnionTech models with models.dev metadata", () => {
  const models = loadStaticModels();
  assert.deepEqual([...models.keys()], STATIC_MODEL_IDS);
  assert.deepEqual(models.get("glm-5.3").limit, { context: 1_000_000, output: 131_072 });
  assert.equal(models.get("glm-5.3").reasoning, true);
  assert.deepEqual(models.get("glm-5.3-flash").modalities.input, ["text", "image", "video", "pdf"]);
});

test("accounts without a system token use the static models and never query quota", async (context) => {
  let requests = 0;
  context.mock.method(globalThis, "fetch", async () => {
    requests += 1;
    throw new Error("network should not be called");
  });
  const plugin = await UnionTechPlugin();
  const provider = {
    id: "uniontech",
    api: "plugin://uniontech/v1",
    npm: "@ai-sdk/openai-compatible",
    models: { "glm-5.3": { limit: { context: 4096, output: 512 } } },
  };
  const auth = { type: "api", key: "static-api-key", metadata: { jobId: "UT005218" } };

  const models = await plugin.provider.models(provider, { auth });
  assert.deepEqual(Object.keys(models), STATIC_MODEL_IDS);
  assert.deepEqual(models["glm-5.3"].limit, { context: 4096, output: 512 });
  assert.equal(models["glm-5.3"].capabilities.reasoning, true);
  assert.equal(models["glm-5.3"].providerID, "uniontech");

  const usage = await plugin.auth.usage(async () => auth, provider);
  assert.equal(usage.signIn, "kept");
  assert.match(usage.error, /系统访问令牌/);
  assert.deepEqual(await plugin.auth.loader(async () => auth), {
    apiKey: "static-api-key",
    baseURL: "https://ai.uniontech.com/UT005218/v1",
  });
  assert.equal(requests, 0);
});

test("requestJson uses the fixed UnionTech host", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return jsonResponse(QUOTA);
  };

  const result = await requestJson("/api/me/quota", {}, {
    label: "quota",
    fetchImpl,
  });

  assert.deepEqual(result, QUOTA);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].startsWith("https://ai.uniontech.com/"));
});

test("requestJson retries a transient server error", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1
      ? jsonResponse({ detail: "busy" }, 503)
      : jsonResponse(QUOTA);
  };
  const result = await requestJson("/api/me/quota", {}, { fetchImpl });
  assert.equal(calls, 2);
  assert.deepEqual(result, QUOTA);
});

test("parseAccountImport reads JSON only", () => {
  assert.deepEqual(
    parseAccountImport('[{"systemToken":"s1","apiKey":"k1","email":"a@x"}]'),
    [{ systemToken: "s1", jobId: "", apiKey: "k1", email: "a@x" }],
  );
  const invalid = parseAccountImport("s2,k2,b@x");
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].type, "failed");
  assert.match(invalid[0].error, /JSON/);
});

test("parseAccountImport retains invalid rows without exposing credentials", () => {
  const results = parseAccountImport(JSON.stringify([
    { systemToken: "valid-system", apiKey: "valid-key" },
    { systemToken: "do-not-display-this-token", email: "invalid@example.com" },
    null,
  ]));
  assert.equal(results.length, 3);
  assert.deepEqual(results[0], {
    systemToken: "valid-system",
    jobId: "",
    apiKey: "valid-key",
    email: "",
  });
  assert.equal(results[1].type, "failed");
  assert.match(results[1].error, /apiKey/);
  assert.equal(results[1].accountId, "invalid@example.com");
  assert.equal(results[2].type, "failed");
  assert.match(results[2].error, /对象/);
  assert.ok(!JSON.stringify(results.slice(1)).includes("do-not-display-this-token"));
});

test("parseAccountImport preserves credential aliases and JSON wrapper formats", () => {
  const tokenKeys = ["systemToken", "system_token", "accessToken", "access_token", "token"];
  const apiKeys = ["apiKey", "api_key", "key"];
  const accounts = tokenKeys.map((tokenKey, index) => ({
    [tokenKey]: `alias-system-${index}`,
    [apiKeys[index % apiKeys.length]]: `alias-key-${index}`,
  }));
  const expected = tokenKeys.map((_key, index) => ({
    systemToken: `alias-system-${index}`,
    jobId: "",
    apiKey: `alias-key-${index}`,
    email: "",
  }));
  assert.deepEqual(parseAccountImport(JSON.stringify(accounts)), expected);
  assert.deepEqual(parseAccountImport(JSON.stringify({ accounts })), expected);
  assert.deepEqual(parseAccountImport(JSON.stringify(accounts[0])), [expected[0]]);
});

test("parseAccountImport allows a missing system token when a job id is provided", () => {
  const results = parseAccountImport(JSON.stringify([
    { jobId: "UT005218", apiKey: "key-1" },
    { job_id: "UT005219", apiKey: "key-2", email: "b@example.com" },
    { systemToken: "system-token", apiKey: "key-3" },
    { apiKey: "key-4" },
  ]));
  assert.deepEqual(results[0], {
    systemToken: "",
    jobId: "UT005218",
    apiKey: "key-1",
    email: "",
  });
  assert.deepEqual(results[1], {
    systemToken: "",
    jobId: "UT005219",
    apiKey: "key-2",
    email: "b@example.com",
  });
  assert.deepEqual(results[2], {
    systemToken: "system-token",
    jobId: "",
    apiKey: "key-3",
    email: "",
  });
  assert.equal(results[3].type, "failed");
  assert.match(results[3].error, /工号/);
});

test("importAccounts reports each invalid row and file while importing valid accounts", async () => {
  const requests = [];
  const fetchImpl = async (url, { headers }) => {
    requests.push({ url, authorization: headers.Authorization });
    return url.endsWith("/api/me/quota") ? jsonResponse(QUOTA) : jsonResponse({ data: [] });
  };
  const texts = [
    JSON.stringify([
      { systemToken: "mixed-import-first", apiKey: "first-import-key" },
      { systemToken: "do-not-display-row-token", email: "invalid@example.com" },
    ]),
    '{"systemToken":"do-not-display-file-token",',
    JSON.stringify([null, { systemToken: "mixed-import-last", apiKey: "last-import-key" }]),
  ];
  const results = await importAccounts(texts, { fetchImpl });
  assert.deepEqual(results.map((result) => result.type), ["success", "failed", "failed", "failed", "success"]);
  assert.match(results[1].error, /第 1 个文件，第 2 项.*apiKey/);
  assert.equal(results[1].accountId, "invalid@example.com");
  assert.match(results[2].error, /第 2 个文件.*JSON/);
  assert.match(results[3].error, /第 3 个文件，第 1 项.*对象/);
  assert.ok(!JSON.stringify(results).includes("do-not-display"));
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.filter((request) => request.url.endsWith("/api/me/quota"))
    .map((request) => request.authorization), ["Bearer mixed-import-first", "Bearer mixed-import-last"]);
});

test("importAccounts imports an account without a system token through /v1/models only", async () => {
  const requests = [];
  const fetchImpl = async (url, { headers }) => {
    requests.push({ url, authorization: headers.Authorization });
    if (url.includes("/v1/models")) return jsonResponse({ data: [] });
    throw new Error(`unexpected URL ${url}`);
  };
  const results = await importAccounts([
    JSON.stringify([{ jobId: "UT005218", apiKey: "tokenless-key", email: "b@example.com" }]),
  ], { fetchImpl });
  assert.equal(results.length, 1);
  assert.equal(results[0].type, "success");
  assert.equal(results[0].key, "tokenless-key");
  assert.deepEqual(results[0].metadata, { jobId: "UT005218", email: "b@example.com" });
  assert.deepEqual(requests, [{
    url: "https://ai.uniontech.com/UT005218/v1/models",
    authorization: "Bearer tokenless-key",
  }]);
});

test("importAccounts reports invalid and empty JSON inputs without making requests", async () => {
  const results = await importAccounts([
    "not JSON",
    "[]",
    " ",
    JSON.stringify([{}, [], false, 1, "not an account", { apiKey: "do-not-display-api-key" }]),
  ], {
    fetchImpl: async () => { throw new Error("No invalid account should be queried"); },
  });
  assert.equal(results.length, 9);
  assert.ok(results.every((result) => result.type === "failed"));
  assert.match(results[1].error, /第 2 个文件.*账号/);
  assert.match(results[2].error, /第 3 个文件.*为空/);
  assert.match(results[8].error, /第 4 个文件，第 6 项.*工号/);
  assert.ok(!JSON.stringify(results).includes("do-not-display-api-key"));
});

test("importAccounts keeps original row positions after deduplication and login failure", async () => {
  const first = { systemToken: "deduplicated-import-first", apiKey: "first-import-key" };
  const results = await importAccounts([JSON.stringify([
    first,
    first,
    { systemToken: "deduplicated-import-refused", apiKey: "refused-import-key", email: "refused@example.com" },
  ])], {
    fetchImpl: async (url, { headers }) => url.endsWith("/api/me/quota")
      ? jsonResponse(QUOTA)
      : headers.Authorization === "Bearer refused-import-key"
        ? jsonResponse({ detail: "refused" }, 401)
        : jsonResponse({ data: [] }),
  });
  assert.equal(results.length, 2);
  assert.equal(results[0].type, "success");
  assert.equal(results[1].type, "failed");
  assert.match(results[1].error, /第 1 个文件，第 3 项.*API Key/);
  assert.equal(results[1].accountId, "refused@example.com");
});

test("usage and models share one raw quota cache per account", async () => {
  let calls = 0;
  const token = "separate-purpose-token";
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse(QUOTA);
  };

  const [usageRaw, modelsRaw] = await Promise.all([
    readQuotaCached(token, { fetchImpl }),
    readQuotaCached(token, { fetchImpl }),
  ]);
  const usageAgain = await readQuotaCached(token, { fetchImpl });

  assert.equal(calls, 1);
  assert.equal(usageRaw, modelsRaw);
  assert.equal(usageAgain, usageRaw);
  assert.deepEqual(modelsFromQuota(modelsRaw), [
    "glm-5.3-flash",
    "deepseek-v4.1-flash",
  ]);
  assert.equal(usageFromQuota(usageRaw, {}, NOW).windows.length, 2);
});

test("usage reuses quota for 30 seconds without updating models", async (context) => {
  const startedAt = NOW.getTime();
  let currentTime = startedAt;
  let requests = 0;
  const systemToken = "usage-cache-test-token";
  context.mock.method(Date, "now", () => currentTime);
  context.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://ai.uniontech.com/api/me/quota");
    assert.equal(init.headers.Authorization, `Bearer ${systemToken}`);
    requests += 1;
    const quota = structuredClone(QUOTA);
    quota.groups[0].remaining_daily_percent = requests === 1 ? 98.4 : 97;
    return jsonResponse(quota);
  });

  const plugin = await UnionTechPlugin();
  const modelsHook = context.mock.method(plugin.provider, "models");
  const getAuth = async () => ({
    type: "api",
    key: "api-key",
    metadata: {
      accessToken: systemToken,
      jobId: QUOTA.user.job_id,
      email: QUOTA.user.email,
      displayName: QUOTA.user.display_name,
    },
  });

  const first = await plugin.auth.usage(getAuth, {});
  assert.equal(first.windows[0].used, 1.6);
  assert.equal(requests, 1);

  currentTime = startedAt + 29_999;
  const cached = await plugin.auth.usage(getAuth, {});
  assert.equal(cached.windows[0].used, 1.6);
  assert.equal(requests, 1);

  currentTime = startedAt + 30_000;
  const refreshed = await plugin.auth.usage(getAuth, {});
  assert.equal(refreshed.windows[0].used, 3);
  assert.equal(requests, 2);
  assert.equal(modelsHook.mock.callCount(), 0);
});

test("importAccounts limits concurrency without limiting batch size", async () => {
  let active = 0;
  let maxActive = 0;
  const fetchImpl = async (url) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    try {
      if (url.endsWith("/api/me/quota")) return jsonResponse(QUOTA);
      if (url.includes("/v1/models")) return jsonResponse({ data: [] });
      throw new Error(`unexpected URL ${url}`);
    } finally {
      active -= 1;
    }
  };
  const accounts = Array.from({ length: 6 }, (_, index) => ({
    systemToken: `system-${index}`,
    apiKey: `key-${index}`,
  }));
  const results = await importAccounts([JSON.stringify(accounts)], { fetchImpl });
  assert.equal(results.length, 6);
  assert.ok(results.every((result) => result.type === "success"));
  assert.ok(maxActive >= 2 && maxActive <= 3);
});

test("providerConfig uses an internal API placeholder", () => {
  assert.equal(providerConfig({}).api, "plugin://uniontech/v1");
});

test("credential form makes the system token optional and asks for a job id", async () => {
  const plugin = await UnionTechPlugin();
  const prompts = plugin.auth.methods[0].prompts;
  const systemToken = prompts.find((prompt) => prompt.key === "systemToken");
  const jobId = prompts.find((prompt) => prompt.key === "jobId");
  const apiKey = prompts.find((prompt) => prompt.key === "apiKey");
  assert.equal(systemToken.validate(""), undefined);
  assert.equal(jobId.validate(""), undefined);
  assert.equal(jobId.type, "text");
  assert.equal(jobId.condition({ systemToken: "" }), true);
  assert.equal(jobId.condition({}), true);
  assert.equal(jobId.condition({ systemToken: "system-token" }), false);
  assert.equal(typeof apiKey.validate(""), "string");
  assert.equal(apiKey.validate("api-key"), undefined);
});

test("authorizeAccount validates the API key through /v1/models", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.endsWith("/api/me/quota")) return jsonResponse(QUOTA);
    if (url.includes("/v1/models")) {
      return jsonResponse({
        data: [{ id: "deepseek-v4-pro-0813" }, { id: "deepseek-v4.1-flash" }],
      });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await authorizeAccount(
    { systemToken: "system-token", apiKey: "api-key" },
    { fetchImpl },
  );

  assert.equal(result.type, "success");
  assert.equal(result.key, "api-key");
  assert.deepEqual(result.metadata, {
    accessToken: "system-token",
    jobId: "UT005218",
    email: "test@example.com",
    displayName: "Test User",
  });
  assert.ok(seen.some((url) => url.includes("/v1/models")));
  assert.ok(seen.every((url) => !url.includes("/v1/chat/completions")));
});

test("authorizeAccount accepts an empty model list when the key is accessible", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/api/me/quota")) return jsonResponse(QUOTA);
    if (url.includes("/v1/models")) return jsonResponse({ data: [] });
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await authorizeAccount(
    { systemToken: "system-token", apiKey: "api-key" },
    { fetchImpl },
  );
  assert.equal(result.type, "success");
});

test("authorizeAccount rejects a refused API key", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/api/me/quota")) return jsonResponse(QUOTA);
    if (url.includes("/v1/models")) return jsonResponse({ detail: "bad key" }, 401);
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await authorizeAccount(
    { systemToken: "system-token", apiKey: "bad-key" },
    { fetchImpl },
  );
  assert.equal(result.type, "failed");
  assert.match(result.error, /API Key/);
});

test("authorizeAccount without a system token validates the API key for the given job id", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.includes("/v1/models")) return jsonResponse({ data: [] });
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await authorizeAccount(
    { jobId: "UT005218", apiKey: "api-key", email: "a@example.com" },
    { fetchImpl },
  );

  assert.equal(result.type, "success");
  assert.equal(result.key, "api-key");
  assert.deepEqual(result.metadata, { jobId: "UT005218", email: "a@example.com" });
  assert.deepEqual(seen, ["https://ai.uniontech.com/UT005218/v1/models"]);
});

test("authorizeAccount without a system token uses the job id as the account name when email is absent", async () => {
  const result = await authorizeAccount({ jobId: "UT005219", apiKey: "api-key" }, {
    fetchImpl: async () => jsonResponse({ data: [] }),
  });
  assert.equal(result.type, "success");
  assert.deepEqual(result.metadata, { jobId: "UT005219", email: "UT005219" });
});

test("authorizeAccount without a system token requires a job id", async () => {
  let requests = 0;
  const result = await authorizeAccount({ apiKey: "api-key" }, {
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse({ data: [] });
    },
  });
  assert.equal(result.type, "failed");
  assert.match(result.error, /工号/);
  assert.equal(requests, 0);
});
