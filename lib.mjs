import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import timers from "node:timers/promises";

export const PROVIDER_ID = "uniontech";

export const API_HOST = "https://ai.uniontech.com";

const QUOTA_PATH = "/api/me/quota";
export const REQUEST_BUDGET_MS = 15_000;
const REQUEST_ATTEMPTS = 2;
const REQUEST_RETRY_DELAY_MS = 250;
const QUOTA_CACHE_MS = 30_000;
const IMPORT_CONCURRENCY = 3;
const IMPORT_MAX_RESULTS = 100;
export const MODELS_DEV_SOURCES = [
  "https://models.opencode.ai/models.json",
];

const MODELS_DEV_TIMEOUT_MS = 4_000;
const MODELS_DEV_TTL_MS = 6 * 60 * 60 * 1000;
const MODELS_DEV_FAIL_TTL_MS = 10 * 60 * 1000;

const TEXT_MODALITIES = { input: ["text"], output: ["text"] };
const VISION_MODALITIES = { input: ["text", "image"], output: ["text"] };
const IMAGE_MODALITIES = { input: ["text", "image"], output: ["image"] };
const MODALITY_KINDS = ["text", "image", "audio", "video", "pdf"];
const MODALITY_ALIASES = new Map([
  ["txt", "text"],
  ["language", "text"],
  ["img", "image"],
  ["images", "image"],
  ["vision", "image"],
  ["sound", "audio"],
  ["sounds", "audio"],
  ["speech", "audio"],
  ["voice", "audio"],
  ["movie", "video"],
  ["movies", "video"],
  ["videos", "video"],
  ["document", "pdf"],
  ["documents", "pdf"],
  ["doc", "pdf"],
  ["docs", "pdf"],
  ["pdfs", "pdf"],
]);
// UCloud's model catalog can return these, but Magpie has no matching capability flags.
const UNMAPPED_MODALITIES = new Set(["3d", "vector"]);

function textModel(name, context, output, extra = {}) {
  return {
    name,
    limit: { context, output },
    modalities: TEXT_MODALITIES,
    tool_call: true,
    ...extra,
  };
}

function visionModel(name, context, output, extra = {}) {
  return {
    name,
    limit: { context, output },
    modalities: VISION_MODALITIES,
    attachment: true,
    tool_call: true,
    ...extra,
  };
}

function imageModel(name) {
  return {
    name,
    limit: { context: 32_768, output: 8_192 },
    modalities: IMAGE_MODALITIES,
    attachment: true,
    tool_call: false,
  };
}

function errorWithStatus(message, status = 0) {
  const error = new Error(message);
  if (status) error.status = status;
  return error;
}

export function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function authParts(auth) {
  const metadata =
    auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
  return {
    apiKey: clean(auth?.key),
    systemToken: clean(metadata.accessToken ?? metadata.systemToken),
    jobId: clean(metadata.jobId),
    email: clean(metadata.email),
    displayName: clean(metadata.displayName),
  };
}

const MODELS_DEV_PRIORITY = [
  "deepseek",
  "zhipuai",
  "moonshotai",
  "minimax",
  "alibaba",
  "openai",
  "anthropic",
  "google",
  "bfl",
  "black-forest-labs",
  "fal",
  "replicate",
];

function providerRank(provider) {
  const rank = MODELS_DEV_PRIORITY.indexOf(provider);
  return rank === -1 ? MODELS_DEV_PRIORITY.length : rank;
}

export function buildModelsDevIndex(payload) {
  const index = new Map();
  if (!payload || typeof payload !== "object") return index;

  for (const [key, entry] of Object.entries(payload)) {
    if (!key || !entry || typeof entry !== "object") continue;
    const slash = key.indexOf("/");
    const provider = slash > 0 ? key.slice(0, slash) : "";
    const id = slash > 0 ? key.slice(slash + 1) : key;
    if (!id) continue;
    const lower = id.toLowerCase();
    const previous = index.get(lower);
    if (previous && providerRank(previous.provider) <= providerRank(provider)) {
      continue;
    }
    index.set(lower, { provider, entry });
  }
  return index;
}

let modelsDevCache = {
  index: new Map(),
  fetchedAt: 0,
  failedAt: 0,
  file: "",
  source: "",
  etag: "",
  lastModified: "",
};
let modelsDevInflight;

export async function loadModelsDev({
  signal,
  force = false,
  cacheFile = "",
  fetchImpl = globalThis.fetch,
} = {}) {
  signal?.throwIfAborted();
  if (cacheFile && modelsDevCache.file !== cacheFile) {
    const disk = readModelsDevCache(cacheFile);
    modelsDevCache = disk ?? {
      index: new Map(),
      fetchedAt: 0,
      failedAt: 0,
      file: cacheFile,
      source: "",
      etag: "",
      lastModified: "",
    };
    modelsDevCache.file = cacheFile;
  }
  const now = Date.now();
  if (!force && modelsDevCache.fetchedAt && now - modelsDevCache.fetchedAt < MODELS_DEV_TTL_MS) {
    return modelsDevCache.index;
  }
  if (!force && modelsDevCache.failedAt && now - modelsDevCache.failedAt < MODELS_DEV_FAIL_TTL_MS) {
    return modelsDevCache.index;
  }
  if (modelsDevInflight) return waitForRequest(modelsDevInflight, signal);

  modelsDevInflight = (async () => {
    try {
      for (const source of MODELS_DEV_SOURCES) {
        try {
          const fresh = await fetchModelsDevSource(source, {
            fetchImpl,
            cache: modelsDevCache,
          });
          modelsDevCache = {
            index: fresh.index,
            fetchedAt: Date.now(),
            failedAt: 0,
            file: cacheFile,
            source,
            etag: fresh.etag,
            lastModified: fresh.lastModified,
          };
          writeModelsDevCache(cacheFile, modelsDevCache);
          return fresh.index;
        } catch {}
      }
      modelsDevCache = { ...modelsDevCache, failedAt: Date.now() };
      return modelsDevCache.index;
    } catch (error) {
      modelsDevCache = { ...modelsDevCache, failedAt: Date.now() };
      return modelsDevCache.index;
    } finally {
      modelsDevInflight = undefined;
    }
  })();

  return waitForRequest(modelsDevInflight, signal);
}

function readModelsDevCache(cacheFile) {
  try {
    const raw = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (!Array.isArray(raw?.entries)) return null;
    const index = new Map(raw.entries);
    if (!index.size) return null;
    return {
      index,
      fetchedAt: Number(raw.fetchedAt) || 0,
      failedAt: 0,
      file: cacheFile,
      source: clean(raw.source),
      etag: clean(raw.etag),
      lastModified: clean(raw.lastModified),
    };
  } catch {
    return null;
  }
}

function writeModelsDevCache(cacheFile, cache) {
  if (!cacheFile) return;
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    const temp = `${cacheFile}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({
      fetchedAt: cache.fetchedAt,
      source: cache.source,
      etag: cache.etag,
      lastModified: cache.lastModified,
      entries: [...cache.index.entries()],
    }));
    renameSync(temp, cacheFile);
  } catch {}
}

async function fetchModelsDevSource(source, { signal, fetchImpl, cache }) {
  const headers = { Accept: "application/json" };
  if (source === cache.source) {
    if (cache.etag) headers["If-None-Match"] = cache.etag;
    if (cache.lastModified) headers["If-Modified-Since"] = cache.lastModified;
  }
  const response = await fetchImpl(source, {
    headers,
    signal: requestSignal(signal, MODELS_DEV_TIMEOUT_MS),
  });
  if (response.status === 304) {
    if (source !== cache.source || !cache.index.size) {
      throw new Error(`${source} 返回 304 但没有缓存`);
    }
    return {
      index: cache.index,
      etag: cache.etag,
      lastModified: cache.lastModified,
    };
  }
  if (!response.ok) throw new Error(`${source} 返回 HTTP ${response.status}`);
  const index = buildModelsDevIndex(await response.json());
  if (index.size === 0) throw new Error(`${source} 没有模型数据`);
  return {
    index,
    etag: clean(response.headers.get("etag")),
    lastModified: clean(response.headers.get("last-modified")),
  };
}

function modalityDescriptor(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  for (const key of ["type", "name", "id", "value", "modality"]) {
    if (typeof value[key] === "string") return value[key];
  }
  return "";
}

function modalityValues(value) {
  if (typeof value === "string") return value.split(/[,|;]/);
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === "string") return [item];
      const descriptor = modalityDescriptor(item);
      if (descriptor) return [descriptor];
      if (item && typeof item === "object") {
        return Object.entries(item)
          .filter(([, enabled]) => enabled === true || (
            typeof enabled === "string" && enabled.trim()
          ))
          .map(([key]) => key);
      }
      return [];
    });
  }
  const descriptor = modalityDescriptor(value);
  if (descriptor) return [descriptor];
  if (value && typeof value === "object") {
    return Object.entries(value)
      .filter(([, enabled]) => enabled === true || (
        typeof enabled === "string" && enabled.trim()
      ))
      .map(([key]) => key);
  }
  return [];
}

function modalityKind(value) {
  let token = typeof value === "string"
    ? value.trim().toLowerCase().replace(/_/g, "-")
    : "";
  if (!token) return "";
  if (token === "application/pdf") return "pdf";
  const slash = token.indexOf("/");
  if (slash > 0) token = token.slice(0, slash);
  if (MODALITY_KINDS.includes(token)) return token;
  if (MODALITY_ALIASES.has(token)) return MODALITY_ALIASES.get(token);
  return UNMAPPED_MODALITIES.has(token) ? token : "";
}

function modalityList(value, fallback) {
  const known = [];
  for (const item of modalityValues(value)) {
    const kind = modalityKind(item);
    if (kind && !known.includes(kind)) known.push(kind);
  }
  return known.length ? known : [...fallback];
}

function fromModelsDev(id, entry) {
  if (!entry || typeof entry !== "object") return null;
  const inferred = inferModelConfig(id);
  const input = modalityList(entry.modalities?.input, inferred.modalities.input);
  const output = modalityList(entry.modalities?.output, inferred.modalities.output);
  const context = finiteNumber(entry.limit?.context);
  const maxInput = finiteNumber(entry.limit?.input);
  const maxOutput = finiteNumber(entry.limit?.output);
  const cost = Object.fromEntries(
    ["input", "output", "cache_read", "cache_write"]
      .map((key) => [key, finiteNumber(entry.cost?.[key])])
      .filter(([, amount]) => amount !== null && amount >= 0),
  );
  return {
    name: clean(entry.name) || inferred.name,
    limit: {
      context: context !== null && context > 0 ? context : inferred.limit.context,
      output: maxOutput !== null && maxOutput >= 0 ? maxOutput : inferred.limit.output,
      ...(maxInput !== null && maxInput >= 0 ? { input: maxInput } : {}),
    },
    modalities: { input, output },
    reasoning: typeof entry.reasoning === "boolean" ? entry.reasoning : inferred.reasoning,
    tool_call: typeof entry.tool_call === "boolean" ? entry.tool_call : inferred.tool_call,
    attachment: typeof entry.attachment === "boolean"
      ? entry.attachment
      : input.some((item) => item !== "text"),
    temperature: typeof entry.temperature === "boolean" ? entry.temperature : undefined,
    ...(Object.keys(cost).length ? { cost } : {}),
  };
}

export function modelConfig(id, entry) {
  const known = fromModelsDev(id, entry) ?? inferModelConfig(id);
  return {
    name: known.name,
    limit: { ...known.limit },
    modalities: {
      input: [...known.modalities.input],
      output: [...known.modalities.output],
    },
    ...(known.reasoning ? { reasoning: true } : {}),
    ...(known.tool_call === false ? { tool_call: false } : { tool_call: true }),
    ...(known.attachment ? { attachment: true } : {}),
    ...(typeof known.temperature === "boolean" ? { temperature: known.temperature } : {}),
    ...(known.cost ? { cost: { ...known.cost } } : {}),
  };
}

function modalityFlags(modalities) {
  return Object.fromEntries(
    MODALITY_KINDS.map((kind) => [kind, modalities.includes(kind)]),
  );
}

function limitForHost(existing, metadata) {
  const limit = { ...existing };
  for (const key of ["context", "input", "output"]) {
    const configured = finiteNumber(existing?.[key]);
    if (configured !== null && configured > 0) continue;
    if (metadata?.[key] !== undefined) limit[key] = metadata[key];
  }
  return limit;
}

function costForHost(existing, metadata) {
  if (metadata.cost) {
    return {
      input: metadata.cost.input,
      output: metadata.cost.output,
      cache: { read: metadata.cost.cache_read, write: metadata.cost.cache_write },
    };
  }
  const configured = [existing?.input, existing?.output, existing?.cache?.read, existing?.cache?.write]
    .some((amount) => typeof amount === "number" && Number.isFinite(amount) && amount !== 0);
  return configured ? { ...existing, cache: { ...existing.cache } } : undefined;
}

export function modelForHost(provider, id, entry) {
  const metadata = modelConfig(id, entry);
  const existing = provider.models?.[id] ?? {};
  return {
    ...existing,
    id,
    providerID: provider.id ?? PROVIDER_ID,
    name: existing.name || metadata.name,
    api: {
      ...existing.api,
      id: existing.api?.id ?? id,
      url: existing.api?.url ?? provider.api ?? `plugin://${PROVIDER_ID}/v1`,
      npm: existing.api?.npm ?? provider.npm ?? "@ai-sdk/openai-compatible",
    },
    status: existing.status ?? "active",
    headers: { ...existing.headers },
    options: { ...existing.options },
    limit: limitForHost(existing.limit, metadata.limit),
    capabilities: {
      ...existing.capabilities,
      temperature: metadata.temperature ?? existing.capabilities?.temperature ?? true,
      reasoning: metadata.reasoning === true,
      attachment: metadata.attachment === true,
      toolcall: metadata.tool_call !== false,
      input: modalityFlags(metadata.modalities.input),
      output: modalityFlags(metadata.modalities.output),
      interleaved: entry?.interleaved ?? existing.capabilities?.interleaved ?? false,
    },
    variants: { ...existing.variants },
    ...(existing.also?.includes("@ai-sdk/openai")
      ? { also: existing.also }
      : { also: [...existing.also ?? [], "@ai-sdk/openai"] }),
    ...(typeof metadata.temperature === "boolean" ? { temperature: metadata.temperature } : {}),
    ...(entry?.family ? { family: entry.family } : {}),
    ...(entry?.release_date ? { release_date: entry.release_date } : {}),
    cost: costForHost(existing.cost, metadata),
  };
}

function inferModelConfig(id) {
  const lower = String(id).toLowerCase();
  if (/flux|image|imagen|dall-e|seedream|cogview|wanx/.test(lower)) {
    return imageModel(id);
  }
  const vision = /vl|vision|gpt-4o|gemini|claude|glm-4v/.test(lower);
  const reasoning = /reason|r1|thinking|deepseek-v4|glm-5|kimi-k2|minimax-m[23]|qwen3/.test(lower);
  const context = /minimax-m3|glm-5|deepseek-v4|gemini/.test(lower)
    ? 1_048_576
    : /kimi/.test(lower)
      ? 262_144
      : 131_072;
  const output = Math.min(65_536, Math.max(8_192, Math.floor(context / 8)));
  return vision
    ? visionModel(id, context, output, { reasoning })
    : textModel(id, context, output, { reasoning });
}

function usedPercent(remainingPercent) {
  const remaining = finiteNumber(remainingPercent);
  if (remaining === null) return null;
  return Math.round(Math.min(100, Math.max(0, 100 - remaining)) * 100) / 100;
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export function naturalResetAt(now, unit) {
  const shifted = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const next = unit === "month"
    ? Date.UTC(year, month + 1, 1)
    : Date.UTC(year, month, day + 1);
  return new Date(next - SHANGHAI_OFFSET_MS).toISOString();
}

function quotaWindow(name, remaining, resetsAt) {
  const used = usedPercent(remaining);
  if (used === null) return { name, display: "—", resetsAt };
  return { name, used, resetsAt };
}

function accountUser(account, user) {
  const name = clean(account?.displayName) || clean(user.display_name);
  if (name) return name;
  return clean(account?.jobId) || clean(user.job_id);
}

function domesticGroup(payload) {
  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  return groups.find((group) => group?.key === "domestic");
}

export function usageFromQuota(payload, account = {}, now = new Date()) {
  const user = payload?.user && typeof payload.user === "object" ? payload.user : {};
  const domestic = domesticGroup(payload);

  return {
    plan: "UnionTech",
    user: accountUser(account, user),
    windows: [
      quotaWindow(
        "日额度",
        domestic?.remaining_daily_percent,
        naturalResetAt(now, "day"),
      ),
      quotaWindow(
        "月额度",
        domestic?.remaining_monthly_percent,
        naturalResetAt(now, "month"),
      ),
    ],
  };
}

export function modelsFromQuota(payload) {
  const domestic = domesticGroup(payload);
  const ids = [];
  // 空数组是上游明确返回的权威空列表；只有缺失或非数组才按畸形响应处理。
  if (!Array.isArray(domestic?.models)) {
    throw new Error("UnionTech 配额响应缺少有效的模型列表");
  }
  for (const model of domestic.models) {
    const id = clean(model);
    if (!id) throw new Error("UnionTech 模型列表格式无效");
    ids.push(id);
  }
  return [...new Set(ids)];
}

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function waitForRequest(task, signal) {
  if (!signal) return task;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(signal.reason);
    };
    signal.addEventListener("abort", aborted, { once: true });
    task.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

function summarizeBody(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
}

function retryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function retryAfterMs(response) {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? seconds * 1_000 : null;
  }
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - Date.now());
}

const requestCooldowns = new Map();

export async function requestJson(
  path,
  headers,
  {
    signal,
    label,
    unauthorizedMessage,
    fetchImpl = globalThis.fetch,
    attempts = REQUEST_ATTEMPTS,
  } = {},
) {
  const startedAt = performance.now();
  const deadline = startedAt + REQUEST_BUDGET_MS;
  const operationSignal = requestSignal(signal, REQUEST_BUDGET_MS);
  const cooldownKey = JSON.stringify([path, headers.Authorization ?? ""]);
  for (const [key, cooldown] of requestCooldowns) {
    if (cooldown.until <= startedAt) requestCooldowns.delete(key);
  }
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    operationSignal.throwIfAborted();
    const cooldown = requestCooldowns.get(cooldownKey);
    const remaining = (cooldown?.until ?? startedAt) - performance.now();
    if (remaining > 0) {
      throw errorWithStatus(
        `${label || "UnionTech"}：HTTP ${cooldown.status}，请在 ${Math.ceil(remaining / 1_000)} 秒后重试`,
        cooldown.status,
      );
    }
    let retryDelayMs = REQUEST_RETRY_DELAY_MS;
    let retryAt;
    try {
      const response = await fetchImpl(`${API_HOST}${path}`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...headers,
        },
        signal: operationSignal,
      });
      const retryAfter = retryableStatus(response.status) ? retryAfterMs(response) : null;
      if (retryAfter !== null) {
        retryAt = performance.now() + retryAfter;
        if (retryAfter > 0 && retryAt > (requestCooldowns.get(cooldownKey)?.until ?? startedAt)) {
          requestCooldowns.set(cooldownKey, { until: retryAt, status: response.status });
        }
      }
      const text = await response.text();
      operationSignal.throwIfAborted();
      if (!response.ok) {
        if (response.status === 401) {
          throw errorWithStatus(
            unauthorizedMessage || `HTTP ${response.status}`,
            response.status,
          );
        }
        const detail = summarizeBody(text);
        const error = errorWithStatus(
          `${label || "UnionTech"}：HTTP ${response.status}${detail ? `：${detail}` : ""}`,
          response.status,
        );
        throw error;
      }
      try {
        return JSON.parse(text);
      } catch {
        throw errorWithStatus(`${label || "UnionTech"}：返回了非 JSON 响应`);
      }
    } catch (error) {
      operationSignal.throwIfAborted();
      if (error?.status && !retryableStatus(error.status)) {
        throw error;
      }
      lastError = error;
      if (attempt < attempts) {
        if (retryAt !== undefined) retryDelayMs = Math.max(0, Math.ceil(retryAt - performance.now()));
        if (retryDelayMs >= deadline - performance.now()) throw error;
        await timers.setTimeout(retryDelayMs, undefined, { signal: operationSignal });
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export async function readQuota(
  systemToken,
  { signal, fetchImpl = globalThis.fetch } = {},
) {
  return requestJson(
    QUOTA_PATH,
    { Authorization: `Bearer ${systemToken}` },
    {
      signal,
      fetchImpl,
      label: "读取 UnionTech 用户信息失败",
      unauthorizedMessage: "系统访问令牌无效或已过期",
    },
  );
}

const quotaCache = new Map();
const quotaInflight = new Map();

function pruneQuotaCache(now) {
  for (const [token, entry] of quotaCache) {
    if (now >= entry.expiresAt) quotaCache.delete(token);
  }
}

function onWaiterAbort(entry) {
  for (const waiter of entry.listeners) {
    if (!waiter.signal || !waiter.signal.aborted) return;
  }
  if (!entry.aborted) {
    entry.aborted = true;
    entry.operationController.abort(new Error("All quota readers were cancelled"));
  }
}

function trackWaiter(entry, signal) {
  const waiter = { signal, abort: () => onWaiterAbort(entry) };
  signal?.addEventListener("abort", waiter.abort, { once: true });
  entry.listeners.add(waiter);
}

function releaseWaiters(entry) {
  for (const waiter of entry.listeners) {
    waiter.signal?.removeEventListener("abort", waiter.abort);
  }
  entry.listeners.clear();
}

export async function readQuotaCached(
  systemToken,
  {
    signal,
    fetchImpl = globalThis.fetch,
    force = false,
    ttlMs = QUOTA_CACHE_MS,
  } = {},
) {
  signal?.throwIfAborted();
  const key = JSON.stringify([systemToken]);
  const now = Date.now();
  pruneQuotaCache(now);
  if (!force) {
    const cached = quotaCache.get(key);
    if (cached && now - cached.at < ttlMs) return cached.data;
  }
  const pending = quotaInflight.get(key);
  if (pending && !pending.aborted) {
    trackWaiter(pending, signal);
    return waitForRequest(pending.task, signal);
  }
  const operationController = new AbortController();
  const entry = {
    task: null,
    listeners: new Set(),
    aborted: false,
    operationController,
  };
  const operationSignal = AbortSignal.any([
    operationController.signal,
    AbortSignal.timeout(REQUEST_BUDGET_MS),
  ]);
  const task = (async () => {
    while (!operationSignal.aborted) {
      const startedAt = new Date(Date.now());
      const resetAt = Math.min(
        Date.parse(naturalResetAt(startedAt, "day")),
        Date.parse(naturalResetAt(startedAt, "month")),
      );
      const data = await readQuota(systemToken, {
        signal: operationSignal,
        fetchImpl,
      });
      const at = Date.now();
      if (at >= resetAt) continue;
      quotaCache.set(key, {
        at,
        expiresAt: Math.min(at + QUOTA_CACHE_MS, resetAt),
        data,
      });
      pruneQuotaCache(at);
      return data;
    }
    operationSignal.throwIfAborted();
  })();
  entry.task = task;
  task.finally(() => {
    releaseWaiters(entry);
    if (quotaInflight.get(key) === entry) quotaInflight.delete(key);
  }).catch(() => {});
  quotaInflight.set(key, entry);
  trackWaiter(entry, signal);
  return waitForRequest(task, signal);
}

export function quotaWaiterCount(key) {
  const pending = quotaInflight.get(key);
  return pending ? pending.listeners.size : 0;
}

export function parseModelIds(payload) {
  const rows = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : [];
  const ids = rows
    .map((row) => (typeof row === "string" ? row : clean(row?.id)))
    .filter(Boolean);
  return [...new Set(ids)];
}

export async function readModelIds(
  jobId,
  apiKey,
  { signal, fetchImpl = globalThis.fetch } = {},
) {
  const result = await requestJson(
    `/${encodeURIComponent(jobId)}/v1/models`,
    { Authorization: `Bearer ${apiKey}` },
    {
      signal,
      label: "读取 UnionTech 模型列表失败",
      unauthorizedMessage: "API Key 无效或已过期",
      fetchImpl,
    },
  );
  return { data: result, ids: parseModelIds(result) };
}

export async function authorizeAccount(
  inputs,
  { signal, fetchImpl = globalThis.fetch } = {},
) {
  const systemToken = clean(inputs?.systemToken);
  const apiKey = clean(inputs?.apiKey);

  if (!systemToken) {
    return { type: "failed", error: "请填写系统访问令牌" };
  }
  if (!apiKey) {
    return { type: "failed", error: "请填写 API Key" };
  }

  try {
    const quota = await readQuotaCached(systemToken, {
      signal,
      fetchImpl,
      force: true,
    });
    const jobId = clean(quota?.user?.job_id);
    if (!jobId) {
      return { type: "failed", error: "UnionTech 用户信息缺少 job_id" };
    }
    try {
      await readModelIds(jobId, apiKey, { signal, fetchImpl });
    } catch (error) {
      if (error?.status === 401) throw error;
      if (error?.status !== 403 && error?.status !== 404) throw error;
    }
    return {
      type: "success",
      key: apiKey,
      metadata: {
        accessToken: systemToken,
        jobId,
        email: clean(quota?.user?.email),
        displayName: clean(quota?.user?.display_name),
      },
    };
  } catch (error) {
    return {
      type: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function importEntry(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { type: "failed", error: "账号项必须是 JSON 对象" };
  }
  const systemToken = clean(
    value.systemToken ??
    value.system_token ??
    value.accessToken ??
    value.access_token ??
    value.token,
  );
  const apiKey = clean(value.apiKey ?? value.api_key ?? value.key);
  const email = clean(value.email);
  const missing = [];
  if (!systemToken) missing.push("系统访问令牌（systemToken）");
  if (!apiKey) missing.push("API Key（apiKey）");
  if (missing.length) {
    return {
      type: "failed",
      error: `缺少 ${missing.join(" 和 ")}`,
      ...(email ? { accountId: email } : {}),
    };
  }
  return {
    systemToken,
    apiKey,
    email,
  };
}

export function parseAccountImport(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return [{ type: "failed", error: "文件内容为空；请提供账号 JSON" }];
  let values;
  try {
    const parsed = JSON.parse(raw);
    values = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.accounts)
        ? parsed.accounts
        : [parsed];
  } catch {
    return [{ type: "failed", error: "文件内容不是有效的 JSON" }];
  }
  if (!values.length) return [{ type: "failed", error: "JSON 未包含任何账号" }];
  return values.map(importEntry);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return out;
}

export async function importAccounts(
  texts,
  { signal, fetchImpl = globalThis.fetch } = {},
) {
  const entries = (Array.isArray(texts) ? texts : [])
    .flatMap((text, fileIndex) => parseAccountImport(text).map((entry, itemIndex) => ({
      ...entry,
      position: `第 ${fileIndex + 1} 个文件，第 ${itemIndex + 1} 项`,
    })));
  if (!entries.length) {
    return [{ type: "failed", error: "没有识别到账号；请提供 JSON 数组，每项包含 systemToken 和 apiKey" }];
  }
  const seen = new Set();
  const unique = entries.filter((entry) => {
    if (entry.type === "failed") return true;
    const key = `${entry.systemToken}\n${entry.apiKey}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (unique.length > IMPORT_MAX_RESULTS) {
    return [{
      type: "failed",
      error: `magpie 单次导入最多支持 ${IMPORT_MAX_RESULTS} 项结果（包括失败项）；本次去重后有 ${unique.length} 项，请拆分为多个 JSON 批次。本次未导入任何账号。`,
    }];
  }
  return mapLimit(unique, IMPORT_CONCURRENCY, async (entry) => {
    const result = entry.type === "failed"
      ? entry
      : await authorizeAccount(entry, { signal, fetchImpl });
    if (result.type === "success") return result;
    return {
      type: "failed",
      error: `${entry.position}：${result.error}`,
      ...(entry.accountId || entry.email ? { accountId: entry.accountId || entry.email } : {}),
    };
  });
}

export function providerConfig(current) {
  const existing = current && typeof current === "object" ? current : {};
  return {
    ...existing,
    name: existing.name || "UnionTech",
    npm: existing.npm || "@ai-sdk/openai-compatible",
    api: existing.api || `plugin://${PROVIDER_ID}/v1`,
    models: existing.models && typeof existing.models === "object"
      ? existing.models
      : {},
  };
}
