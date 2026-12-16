import assert from "node:assert/strict";
import test from "node:test";

import { modelForHost } from "../lib.mjs";

const PROVIDER = {
  id: "uniontech",
  api: "plugin://uniontech/v1",
  npm: "@ai-sdk/openai-compatible",
  models: {},
};

const ENTRY = {
  name: "GLM Fixture",
  family: "glm",
  release_date: "2026-01-01",
  reasoning: true,
  attachment: true,
  tool_call: true,
  temperature: false,
  limit: { context: 1_000_000, output: 131_072 },
  modalities: { input: ["text", "image", "audio", "video", "pdf"], output: ["text"] },
  cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 },
};

test("model hook output uses the host SDK model structure", () => {
  const model = modelForHost(PROVIDER, "glm-5.3-flash", ENTRY);
  assert.equal(model.id, "glm-5.3-flash");
  assert.equal(model.providerID, "uniontech");
  assert.equal(model.name, "GLM Fixture");
  assert.deepEqual(model.api, {
    id: "glm-5.3-flash",
    url: "plugin://uniontech/v1",
    npm: "@ai-sdk/openai-compatible",
  });
  assert.deepEqual(model.capabilities, {
    temperature: false,
    reasoning: true,
    attachment: true,
    toolcall: true,
    input: { text: true, image: true, audio: true, video: true, pdf: true },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    interleaved: false,
  });
  assert.equal(model.temperature, false);
  assert.deepEqual(model.limit, { context: 1_000_000, output: 131_072 });
  assert.deepEqual(model.headers, {});
  assert.deepEqual(model.options, {});
  assert.deepEqual(model.variants, {});
  assert.equal(model.status, "active");
  assert.equal(model.family, "glm");
  assert.equal(model.release_date, "2026-01-01");
  assert.equal(model.reasoning, undefined);
  assert.equal(model.modalities, undefined);
  assert.equal(model.tool_call, undefined);
});

test("model prices use the host's nested cache cost fields", () => {
  const model = modelForHost(PROVIDER, "glm-5.3-flash", ENTRY);
  assert.deepEqual(model.cost, {
    input: 1,
    output: 2,
    cache: { read: 0.1, write: 0.2 },
  });
  assert.equal(model.cost.cache_read, undefined);
  assert.equal(model.cost.cache_write, undefined);
});

test("explicitly disabled model capabilities remain false for the host", () => {
  const model = modelForHost(PROVIDER, "deepseek-v4.1-flash", {
    name: "Text Fixture",
    reasoning: false,
    attachment: false,
    tool_call: false,
    temperature: false,
    modalities: { input: ["text"], output: ["text"] },
  });
  assert.equal(model.capabilities.reasoning, false);
  assert.equal(model.capabilities.attachment, false);
  assert.equal(model.capabilities.toolcall, false);
  assert.equal(model.capabilities.temperature, false);
  assert.deepEqual(model.capabilities.input, {
    text: true, image: false, audio: false, video: false, pdf: false,
  });
});

test("normalized upstream modalities reach host capabilities", () => {
  const model = modelForHost(PROVIDER, "fixture-model", {
    modalities: {
      input: [" TEXT ", "Vision", "unknown"],
      output: ["IMAGE", 42],
    },
  });
  assert.deepEqual(model.capabilities.input, {
    text: true, image: true, audio: false, video: false, pdf: false,
  });
  assert.deepEqual(model.capabilities.output, {
    text: false, image: true, audio: false, video: false, pdf: false,
  });
});

test("configured model names override catalog names", () => {
  const model = modelForHost({
    ...PROVIDER,
    models: {
      "fixture-model": { name: "Configured Fixture" },
    },
  }, "fixture-model", { name: "Catalog Fixture" });
  assert.equal(model.name, "Configured Fixture");
});

test("inferred image model capabilities also use the host format", () => {
  const model = modelForHost(PROVIDER, "fixture-image");
  assert.equal(model.capabilities.input.image, true);
  assert.equal(model.capabilities.output.image, true);
  assert.equal(model.capabilities.output.text, false);
  assert.equal(model.capabilities.toolcall, false);
  assert.equal(model.capabilities.attachment, true);
});

test("existing model variants and API mapping are preserved without mutation", () => {
  const provider = structuredClone(PROVIDER);
  provider.models["glm-5.3-flash"] = {
    api: {
      id: "glm-alias",
      url: "plugin://uniontech/v1",
      npm: "@ai-sdk/openai-compatible",
    },
    headers: { "X-Fixture": "fixture" },
    options: { fixture: true },
    variants: { low: { reasoningEffort: "low" } },
    limit: { input: 4096 },
  };
  const before = structuredClone(provider);
  const entryBefore = structuredClone(ENTRY);
  const model = modelForHost(provider, "glm-5.3-flash", ENTRY);
  assert.equal(model.api.id, "glm-alias");
  assert.deepEqual(model.variants, { low: { reasoningEffort: "low" } });
  assert.deepEqual(model.headers, { "X-Fixture": "fixture" });
  assert.deepEqual(model.options, { fixture: true });
  assert.equal(model.limit.input, 4096);
  assert.deepEqual(provider, before);
  assert.deepEqual(ENTRY, entryBefore);
});

test("missing price data is not turned into a free model", () => {
  const model = modelForHost(PROVIDER, "fixture-text-model");
  assert.equal(model.cost, undefined);
  assert.equal(model.free, undefined);
});

test("unknown numeric metadata does not become zero limits or free prices", () => {
  const inferred = modelForHost(PROVIDER, "fixture-text-model");
  const unknownValues = [
    null, undefined, "", "  ", false, true, [], [0], {}, NaN, Infinity, "Infinity", "invalid", -1,
  ];
  for (const value of unknownValues) {
    const model = modelForHost(PROVIDER, "fixture-text-model", {
      limit: { context: value, output: value },
      cost: { input: value, output: value, cache_read: value, cache_write: value },
    });
    assert.deepEqual(model.limit, inferred.limit);
    assert.equal(model.cost, undefined);
    assert.equal(model.free, undefined);
  }
});

test("zero output limits and prices remain valid, including numeric strings", () => {
  const model = modelForHost(PROVIDER, "fixture-text-model", {
    limit: { context: " 4096 ", output: "0" },
    cost: { input: 0, output: "0", cache_read: " 0 ", cache_write: 0 },
  });
  assert.deepEqual(model.limit, { context: 4096, output: 0 });
  assert.deepEqual(model.cost, { input: 0, output: 0, cache: { read: 0, write: 0 } });
});

test("partially known prices preserve known fields without filling unknown fields with zero", () => {
  const model = modelForHost(PROVIDER, "fixture-text-model", {
    cost: { input: " 1.25 ", output: null, cache_read: "0.1", cache_write: false },
  });
  assert.equal(model.cost.input, 1.25);
  assert.equal(model.cost.output, undefined);
  assert.equal(model.cost.cache.read, 0.1);
  assert.equal(model.cost.cache.write, undefined);
});

test("unknown prices do not inherit the host's default zero cost", () => {
  const provider = structuredClone(PROVIDER);
  provider.models["fixture-text-model"] = {
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  };
  const before = structuredClone(provider);
  for (const entry of [undefined, { cost: { input: null, output: null } }]) {
    const model = modelForHost(provider, "fixture-text-model", entry);
    assert.equal(model.cost, undefined);
  }
  assert.deepEqual(provider, before);
});

test("configured prices survive when models.dev has no price data", () => {
  const provider = structuredClone(PROVIDER);
  provider.models["fixture-text-model"] = {
    cost: { input: 9, output: 8, cache: { read: 1, write: 2 } },
  };
  const before = structuredClone(provider);
  const model = modelForHost(provider, "fixture-text-model");
  assert.deepEqual(model.cost, { input: 9, output: 8, cache: { read: 1, write: 2 } });
  assert.deepEqual(provider, before);
});

test("configured limits override catalog values but the host's zero defaults do not", () => {
  const configured = structuredClone(PROVIDER);
  configured.models["glm-5.3-flash"] = { limit: { context: 4096, output: 512 } };
  assert.deepEqual(
    modelForHost(configured, "glm-5.3-flash", ENTRY).limit,
    { context: 4096, output: 512 },
  );

  const hostDefaults = structuredClone(PROVIDER);
  hostDefaults.models["glm-5.3-flash"] = { limit: { context: 0, output: 0 } };
  assert.deepEqual(
    modelForHost(hostDefaults, "glm-5.3-flash", ENTRY).limit,
    { context: 1_000_000, output: 131_072 },
  );
});

test("catalog input limits are mapped to the host model limit", () => {
  const model = modelForHost(PROVIDER, "fixture-text-model", {
    limit: { context: 8192, input: 4096, output: 1024 },
  });
  assert.deepEqual(model.limit, { context: 8192, input: 4096, output: 1024 });
});

test("models declare native Responses passthrough alongside Chat Completions", () => {
  const model = modelForHost(PROVIDER, "fixture-text-model");
  assert.deepEqual(model.also, ["@ai-sdk/openai"]);

  const configured = modelForHost({
    ...PROVIDER,
    models: {
      "fixture-text-model": {
        also: ["@ai-sdk/openai"],
        api: { npm: "@ai-sdk/openai-compatible" },
      },
    },
  }, "fixture-text-model");
  assert.deepEqual(configured.also, ["@ai-sdk/openai"]);
  assert.deepEqual(configured.api, {
    id: "fixture-text-model",
    npm: "@ai-sdk/openai-compatible",
    url: "plugin://uniontech/v1",
  });
});
