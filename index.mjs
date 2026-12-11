import { join } from "node:path";
import { createCatalogLoader } from "magpie-models-dev";

import {
  API_HOST,
  PROVIDER_ID,
  authParts,
  authorizeAccount,
  importAccounts,
  modelForHost,
  modelsFromQuota,
  providerConfig,
  readQuotaCached,
  usageFromQuota,
} from "./lib.mjs";

export default async function UnionTechPlugin(input = {}) {
  const cacheFile = input.directory
    ? join(input.directory, "plugin-work", "magpie-uniontech", "models-dev.json")
    : "";
  const catalogLoader = createCatalogLoader({
    cacheFile,
    timeout: 4_000,
  });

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
          label: "系统访问令牌 + API Key",
          labels: {
            zh: "系统访问令牌 + API Key",
          },
          prompts: [
            {
              type: "password",
              key: "systemToken",
              message: "System access token",
              messages: {
                zh: "系统访问令牌",
              },
              placeholder: "用于获取用户信息和额度",
              validate: (value) =>
                typeof value === "string" && value.trim()
                  ? undefined
                  : "请填写系统访问令牌",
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
            error: "UnionTech 账号缺少系统访问令牌，请重新登录",
            signIn: "expired",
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
        if (!systemToken) throw new Error("UnionTech 账号缺少系统访问令牌，请重新登录");

        try {
          const [quota, catalog] = await Promise.all([
            readQuotaCached(systemToken, { signal }),
            catalogLoader.load({ signal }),
          ]);
          const ids = modelsFromQuota(quota);
          return Object.fromEntries(
            ids.map((id) => [id, modelForHost(provider, id, catalog.get(id.toLowerCase()))]),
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
