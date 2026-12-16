import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

const pluginPath = fileURLToPath(new URL("../", import.meta.url));
const transportPath = fileURLToPath(new URL("./fixtures/host-transport.mjs", import.meta.url));

function startHost(context, folder, fixturesFile) {
  const hostFile = process.env.MAGPIE_TEST_HOST;
  assert.ok(hostFile, "Set MAGPIE_TEST_HOST to magpie's internal/plugin/host.js");
  const bun = process.env.MAGPIE_TEST_BUN || "bun";
  const child = spawn("bash", [
    "-o", "pipefail", "-c", 'cat | "$@" | cat', "magpie-host-test",
    bun, "run", `--preload=${transportPath}`, hostFile,
  ], {
    cwd: folder,
    env: {
      ...process.env,
      MAGPIE_TEST_FIXTURES: fixturesFile,
      MAGPIE_HTTPS_PROXY: "",
      MAGPIE_HTTP_PROXY: "",
      MAGPIE_ALL_PROXY: "",
      MAGPIE_https_proxy: "",
      MAGPIE_http_proxy: "",
      MAGPIE_all_proxy: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const pending = new Map();
  let nextId = 1;
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    const call = pending.get(message.id);
    if (!call) return;
    if (message.event === "head") {
      call.head = { status: message.status, headers: message.headers };
      return;
    }
    if (message.event === "chunk") {
      call.chunks.push(Buffer.from(message.data, "base64"));
      return;
    }
    clearTimeout(call.timeout);
    pending.delete(message.id);
    if (message.error) {
      call.reject(new Error(message.error.message));
    } else {
      call.resolve(call.head
        ? { ...call.head, body: Buffer.concat(call.chunks).toString("utf8") }
        : message.result);
    }
  });
  child.on("error", (error) => {
    for (const call of pending.values()) {
      clearTimeout(call.timeout);
      call.reject(error);
    }
    pending.clear();
  });
  child.on("exit", (code) => {
    for (const call of pending.values()) {
      clearTimeout(call.timeout);
      call.reject(new Error(`Host exited with ${code}: ${stderr}`));
    }
    pending.clear();
  });
  context.after(async () => {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill(), 5_000);
    try {
      await exited;
    } finally {
      clearTimeout(timeout);
      lines.close();
    }
  });
  return (method, params) => new Promise((resolve, reject) => {
    const id = nextId;
    nextId += 1;
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Host RPC ${method} timed out: ${stderr}`));
    }, 10_000);
    pending.set(id, { resolve, reject, timeout, head: null, chunks: [] });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
}

async function fixtureHost(context, accounts, catalog, { config = {}, storedAccounts = accounts } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "magpie-uniontech-host-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const requestsFile = join(folder, "requests.jsonl");
  const fixturesFile = join(folder, "fixtures.json");
  const authFile = join(folder, "plugin-auth.json");
  await writeFile(requestsFile, "");
  await writeFile(fixturesFile, JSON.stringify({ accounts, catalog, requestsFile }));
  await writeFile(authFile, JSON.stringify(Object.fromEntries(storedAccounts.map((account) => [
    account.slot,
    {
      type: "api",
      key: account.apiKey,
      metadata: {
        accessToken: account.systemToken,
        jobId: account.jobId,
        email: account.email,
        displayName: account.name,
      },
    },
  ]))));
  const call = startHost(context, folder, fixturesFile);
  const initialized = await call("init", {
    directory: folder,
    authPath: authFile,
    config,
    plugins: [{ spec: pluginPath, target: pluginPath }],
  });
  assert.equal(initialized.plugins[0].error, undefined);
  return { call, requestsFile, authFile };
}

test("official magpie host receives model capabilities, prices and account-scoped calls", {
  timeout: 30_000,
}, async (context) => {
  const accounts = [
    {
      slot: "uniontech",
      jobId: "UT000001",
      email: "first@example.com",
      name: "First Fixture",
      systemToken: "fixture-system-first",
      apiKey: "fixture-api-first",
      models: ["glm-5.3-flash"],
      dailyRemaining: 98,
      monthlyRemaining: 80,
    },
    {
      slot: "uniontech#2",
      jobId: "UT000002",
      email: "second@example.com",
      name: "Second Fixture",
      systemToken: "fixture-system-second",
      apiKey: "fixture-api-second",
      models: ["fixture-text-model"],
      dailyRemaining: 90,
      monthlyRemaining: 60,
    },
  ];
  const catalog = {
    "zhipuai/glm-5.3-flash": {
      name: "GLM Fixture",
      reasoning: true,
      attachment: true,
      tool_call: true,
      temperature: false,
      limit: { context: 1_000_000, output: 131_072 },
      modalities: { input: ["text", "image", "video", "pdf"], output: ["text"] },
      cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 },
    },
    "fixture/fixture-text-model": {
      name: "Text Fixture",
      reasoning: false,
      attachment: false,
      tool_call: false,
      limit: { context: 4096, output: 1024 },
      modalities: { input: ["text"], output: ["text"] },
    },
  };
  const { call, requestsFile } = await fixtureHost(context, accounts, catalog);
  const providers = await call("providers", {});
  const provider = providers.find((item) => item.id === "uniontech");
  assert.ok(provider);
  assert.equal(provider.listError, "");
  assert.equal(provider.accounts.length, 2);
  const vision = provider.models.find((model) => model.id === "glm-5.3-flash");
  assert.equal(vision.reasoning, true);
  assert.equal(vision.image, true);
  assert.equal(vision.imageSaid, true);
  assert.deepEqual(vision.inputs, ["text", "image", "video", "pdf"]);
  assert.deepEqual(vision.outputs, ["text"]);
  assert.equal(vision.context, 1_000_000);
  assert.equal(vision.output, 131_072);
  assert.equal(vision.temperature, false);
  assert.deepEqual(vision.cost, {
    input: 1,
    output: 2,
    cache: { read: 0.1, write: 0.2 },
  });
  const text = provider.models.find((model) => model.id === "fixture-text-model");
  assert.equal(text.reasoning, false);
  assert.equal(text.image, false);
  assert.equal(text.imageSaid, true);
  assert.deepEqual(text.inputs, ["text"]);
  assert.deepEqual(text.outputs, ["text"]);
  assert.deepEqual(provider.accounts.map((account) => account.models), accounts.map((account) => account.models));

  for (const account of accounts) {
    const loaded = await call("load", { provider: "uniontech", account: account.slot });
    assert.equal(loaded.baseURL, `https://ai.uniontech.com/${account.jobId}/v1`);
    const usage = await call("usage", { provider: "uniontech", account: account.slot });
    assert.equal(usage.user, account.name);
    assert.deepEqual(usage.windows.map((window) => window.used), [
      100 - account.dailyRemaining,
      100 - account.monthlyRemaining,
    ]);
    assert.deepEqual(usage.windows.map((window) => window.span), [86_400, 2_592_000]);
    const reply = await call("fetch", {
      provider: "uniontech",
      account: account.slot,
      model: account.models[0],
      npm: "@ai-sdk/openai-compatible",
      url: `${loaded.baseURL}/chat/completions`,
      method: "POST",
      body: Buffer.from(JSON.stringify({
        model: account.models[0],
        messages: [{ role: "user", content: "fixture" }],
      })).toString("base64"),
    });
    assert.equal(reply.status, 200);
    assert.equal(JSON.parse(reply.body).choices[0].message.content, account.jobId);
  }
  const requests = (await readFile(requestsFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(requests.filter((request) => request.url.endsWith("/api/me/quota")).length, 2);
  assert.equal(requests.filter((request) => request.url === "https://models.opencode.ai/models.json").length, 1);
});

test("official magpie host distinguishes empty models, malformed lists and unknown numeric data", {
  timeout: 30_000,
}, async (context) => {
  const accounts = [
    {
      slot: "uniontech",
      jobId: "UT000011",
      email: "empty@example.com",
      name: "Empty Fixture",
      systemToken: "fixture-empty-system",
      apiKey: "fixture-empty-api",
      models: [],
      dailyRemaining: false,
      monthlyRemaining: "",
    },
    {
      slot: "uniontech#2",
      jobId: "UT000012",
      email: "numeric@example.com",
      name: "Numeric Fixture",
      systemToken: "fixture-numeric-system",
      apiKey: "fixture-numeric-api",
      models: ["fixture-unknown-model", "fixture-zero-price", "fixture-partial-price"],
      dailyRemaining: "0",
      monthlyRemaining: " 98.4 ",
    },
    {
      slot: "uniontech#3",
      jobId: "UT000013",
      email: "malformed@example.com",
      name: "Malformed Fixture",
      systemToken: "fixture-malformed-system",
      apiKey: "fixture-malformed-api",
      models: null,
      dailyRemaining: 100,
      monthlyRemaining: 100,
    },
  ];
  const catalog = {
    "fixture/fixture-unknown-model": {
      limit: { context: null, output: null },
      cost: { input: null, output: null, cache_read: null, cache_write: null },
    },
    "fixture/fixture-zero-price": {
      limit: { context: "4096", output: "0" },
      cost: { input: 0, output: "0", cache_read: 0, cache_write: "0" },
    },
    "fixture/fixture-partial-price": {
      cost: { input: "1.25", output: null, cache_read: "0.1", cache_write: false },
    },
  };
  const { call, requestsFile } = await fixtureHost(context, accounts, catalog, {
    config: {
      provider: {
        uniontech: {
          models: {
            "outdated-model": { name: "Outdated Fixture" },
            "fixture-unknown-model": { name: "Default Price Fixture" },
          },
        },
      },
    },
  });
  const providers = await call("providers", {});
  const provider = providers.find((item) => item.id === "uniontech");
  assert.equal(provider.fellBack, false);
  assert.equal(provider.listError, "");
  assert.deepEqual(provider.accounts[0].models, []);
  assert.equal(provider.accounts[0].fellBack, false);
  assert.equal(provider.accounts[0].listError, "");
  assert.deepEqual(provider.accounts[1].models, accounts[1].models);
  assert.equal(provider.accounts[2].fellBack, true);
  assert.match(provider.accounts[2].listError, /模型列表/);
  assert.equal(provider.accounts[2].models, undefined);
  assert.deepEqual(provider.models.map((model) => model.id), accounts[1].models);
  const unknown = provider.models.find((model) => model.id === "fixture-unknown-model");
  assert.equal(unknown.context, 131_072);
  assert.equal(unknown.output, 16_384);
  assert.equal(unknown.cost, undefined);
  assert.equal(unknown.free, false);
  const zero = provider.models.find((model) => model.id === "fixture-zero-price");
  assert.equal(zero.context, 4096);
  assert.equal(zero.output, 0);
  assert.deepEqual(zero.cost, { input: 0, output: 0, cache: { read: 0, write: 0 } });
  const partial = provider.models.find((model) => model.id === "fixture-partial-price");
  assert.deepEqual(partial.cost, { input: 1.25, cache: { read: 0.1 } });
  const emptyUsage = await call("usage", { provider: "uniontech", account: accounts[0].slot });
  assert.deepEqual(emptyUsage.windows.map((window) => window.display), ["—", "—"]);
  assert.deepEqual(emptyUsage.windows.map((window) => window.used), [null, null]);
  const numericUsage = await call("usage", { provider: "uniontech", account: accounts[1].slot });
  assert.deepEqual(numericUsage.windows.map((window) => window.used), [100, 1.6]);
  const requests = (await readFile(requestsFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(requests.filter((request) => request.url.endsWith("/api/me/quota")).length, 3);
  assert.equal(requests.filter((request) => request.url === "https://models.opencode.ai/models.json").length, 1);
});

test("official magpie host reports invalid import rows and files without losing valid accounts", {
  timeout: 30_000,
}, async (context) => {
  const accounts = [
    {
      slot: "uniontech",
      jobId: "UT000021",
      email: "import-first@example.com",
      name: "Import First Fixture",
      systemToken: "fixture-import-first-system",
      apiKey: "fixture-import-first-api",
      models: [],
    },
    {
      slot: "uniontech#2",
      jobId: "UT000022",
      email: "import-second@example.com",
      name: "Import Second Fixture",
      systemToken: "fixture-import-second-system",
      apiKey: "fixture-import-second-api",
      models: [],
    },
  ];
  const { call, requestsFile, authFile } = await fixtureHost(context, accounts, {}, { storedAccounts: [] });
  const { results } = await call("importFiles", {
    provider: "uniontech",
    texts: [
      JSON.stringify([
        { systemToken: accounts[0].systemToken, apiKey: accounts[0].apiKey },
        { systemToken: "do-not-display-invalid-row", email: "invalid@example.com" },
      ]),
      '{"apiKey":"do-not-display-invalid-file",',
      JSON.stringify({ accounts: [{ access_token: accounts[1].systemToken, key: accounts[1].apiKey }] }),
    ],
  });
  assert.deepEqual(results.map((result) => result.status), ["added", "failed", "failed", "added"]);
  assert.match(results[1].error, /第 1 个文件，第 2 项.*apiKey/);
  assert.equal(results[1].user, "invalid@example.com");
  assert.match(results[2].error, /第 2 个文件.*JSON/);
  assert.ok(!JSON.stringify(results).includes("do-not-display"));
  const saved = Object.values(JSON.parse(await readFile(authFile, "utf8")));
  assert.deepEqual(saved.map((auth) => auth.key), accounts.map((account) => account.apiKey));
  assert.deepEqual(saved.map((auth) => auth.metadata.accessToken), accounts.map((account) => account.systemToken));
  const requests = (await readFile(requestsFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(requests.filter((request) => request.url.endsWith("/api/me/quota")).length, 2);
  assert.equal(requests.filter((request) => request.url.endsWith("/v1/models")).length, 2);
  assert.equal(requests.length, 4);
});
