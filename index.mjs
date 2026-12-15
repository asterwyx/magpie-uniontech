import { join } from "node:path";

import {
  API_HOST,
  PROVIDER_ID,
  authParts,
  authorizeAccount,
  importAccounts,
  loadModelsDev,
  modelForHost,
  modelsFromQuota,
  modelsFromStatic,
  providerConfig,
  readQuotaCached,
  usageFromQuota,
} from "./lib.mjs";

export default async function UnionTechPlugin(input = {}) {
  const cacheFile = input.directory
    ? join(input.directory, "plugin-work", "magpie-uniontech", "models-dev.json")
    : "";

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] = providerConfig(cfg.provider[PROVIDER_ID]);
    },
    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "系统访问令牌（可选）+ API Key",
          labels: {
            zh: "系统访问令牌（可选）+ API Key",
          },
          prompts: [
            {
              type: "password",
              key: "systemToken",
              message: "System access token (optional)",
              messages: {
                zh: "系统访问令牌（可选）",
              },
              placeholder: "用于获取账号信息、动态模型和额度；不填则使用内置模型列表",
              validate: (value) =>
                value == null || typeof value === "string"
                  ? undefined
                  : "系统访问令牌格式无效",
            },
            {
              type: "text",
              key: "jobId",
              message: "Employee ID (required without system token)",
              messages: {
                zh: "工号（不填系统访问令牌时必填）",
              },
              placeholder: "例如 UT005218",
              condition: (inputs) => !String(inputs?.systemToken ?? "").trim(),
              validate: (value) =>
                value == null || typeof value === "string"
                  ? undefined
                  : "工号格式无效",
            },
            {
              type: "password",
              key: "apiKey",
              message: "API key",
              messages: {
                zh: "API Key",
              },
              placeholder: "用于模型调用",
              validate: (value) =>
                typeof value === "string" && value.trim()
                  ? undefined
                  : "请填写 API Key",
            },
          ],
          authorize: authorizeAccount,
        },
      ],
      importFrom: "UnionTech accounts JSON file",
      importFroms: {
        zh: "UnionTech 账号 JSON 文件",
      },
      import: (texts, options) =>
        importAccounts(texts, options),
      loader: async (getAuth) => {
        const auth = await getAuth();
        const { apiKey, jobId } = authParts(auth);
        if (!apiKey) throw new Error("UnionTech 账号缺少 API Key，请重新登录");
        if (!jobId) throw new Error("UnionTech 账号缺少工号，请重新登录");
        return {
          apiKey,
          baseURL: `${API_HOST}/${encodeURIComponent(jobId)}/v1`,
        };
      },
      usage: async (getAuth, provider, options = {}) => {
        const auth = await getAuth();
        const account = authParts(auth);
        const { systemToken } = account;
        if (!systemToken) {
          return {
            error: "未填写系统访问令牌，无法查看额度",
            signIn: "kept",
          };
        }
        try {
          const quota = await readQuotaCached(systemToken, {
            signal: options?.signal,
          });
          return usageFromQuota(quota, account);
        } catch (error) {
          const status = error?.status;
          if (status === 401 || status === 403) {
            return {
              error: "系统访问令牌无效或已过期，请重新登录",
              signIn: "expired",
            };
          }
          return {
            error: error instanceof Error ? error.message : String(error),
            signIn: "kept",
          };
        }
      },
    },
    provider: {
      id: PROVIDER_ID,
      models: async (provider, { auth, signal } = {}) => {
        if (!auth) return provider.models;
        const { systemToken } = authParts(auth);
        if (!systemToken) return modelsFromStatic(provider);

        try {
          const [quota, catalog] = await Promise.all([
            readQuotaCached(systemToken, { signal }),
            loadModelsDev({ signal, cacheFile }),
          ]);
          const ids = modelsFromQuota(quota);
          return Object.fromEntries(
            ids.map((id) => [id, modelForHost(provider, id, catalog.get(id.toLowerCase())?.entry)]),
          );
        } catch (error) {
          if (error?.status === 401 || error?.status === 403) {
            error.signIn = "expired";
          }
          throw error;
        }
      },
    },
  };
}
