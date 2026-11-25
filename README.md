# magpie-uniontech

UnionTech 的 magpie provider 插件，支持多账号。

插件名与 provider 名均为 `UnionTech`，图标使用内置的 UnionTech SVG。

## 功能

- 登录时同时填写：
  - 系统访问令牌：用于读取用户信息和额度。
  - API Key：用于模型调用。
- 两项凭据都使用密码输入框。
- 登录时通过 API Key 读取 `/v1/models`，只要请求成功就认为 Key 可访问；模型可访问性不由登录判断。
- 多个 UnionTech 账号可以分别登录，magpie 按账号路由。
- 模型列表来自系统访问令牌返回的可用模型列表。
- 上游合法返回空模型列表时清空该账号的模型；缺失或格式错误的模型列表仍报错，不误清已有模型。
- 上游返回的不可用分组会被忽略。
- 运行时从 `models.opencode.ai/models.json` 获取模型能力，并按模型 ID 跨厂商匹配。
- 模型 hook 将目录信息转换成宿主 SDK 模型：能力使用 `capabilities`，缓存读写价格使用 `cost.cache.read/write`。
- 每个模型声明 `@ai-sdk/openai-compatible` 为默认 API，并通过 `also` 声明原生 Responses 直通；客户端的 `/v1/responses` 会原样发给上游。
- 该数据与官方 `models.dev/models.json` 完全一致，但国内访问更稳定。
- models.dev 数据写入磁盘缓存，6 小时内不重复下载。
- 目录请求固定使用 `models.opencode.ai`，旧缓存记录的其他地址不会被请求；只有同一源的校验器可复用。
- 支持 `ETag` / `If-None-Match` 和 `Last-Modified` / `If-Modified-Since`，收到 `304` 时复用缓存。
- GET 请求、响应体读取和重试等待共用 20 秒总预算；单次请求可使用剩余总预算，不另设更短的超时，最多尝试 2 次。
- 遵守秒数或 HTTP 日期形式的 `Retry-After`，超过剩余预算时直接返回错误，不提前重试。
- 对携带 `Retry-After` 的可重试错误，按凭据和接口记录退避期限；期限内的新请求直接返回错误，不再访问上游，也不影响其他账号。
- UnionTech 实际上游是 UCloud；models.dev 没有 `ucloud` 目录，因此不依赖厂商前缀。
- 所有目录源都不可用或未收录时，按模型 ID 推断上下文、视觉和推理能力。
- models.dev 提供模型价格时会写入 magpie 的模型 cost；未知价格不补成零，显式数值 `0` 则保留。
- 固定访问 `https://ai.uniontech.com`，不做域名 fallback。
- 额度只显示日额度和月额度。
- 每个账号一条原始 quota 缓存，usage 和 models 共用。
- 缓存只按有效期和自然重置时间清理，不设活跃账号数量上限；同一账号的新响应替换旧响应，不保留历史条目。
- 缓存从成功读取起 30 秒有效；usage 连续读取与 models 读取均可复用，到期后再请求。
- 每个调用方可单独取消等待，不影响其他调用方共用的请求；共享请求仍受自身超时限制。
- quota 缓存在北京时间零点或月初提前失效；请求跨重置点完成时，在原总预算内重新读取，避免把上一周期的额度带入新周期。
- usage 只应用额度信息，不主动改模型列表；models hook 下次运行时才复用并应用模型列表。
- 日额度按北京时间自然日重置，月额度按北京时间自然月重置。
- 没有静态 fallback 模型；模型列表完全来自上游。
- provider 的 `api` 使用 `plugin://uniontech/v1` 占位，实际地址由 loader 按工号生成。

## 安装

在 magpie 里添加本地插件目录：

```sh
magpie plugin add /path/to/magpie-uniontech
```

然后在 Providers 里添加 `UnionTech`，按提示填写系统访问令牌和 API Key。

如果使用 `magpie web`，直接在 Plugins / Providers 页面添加本地目录即可。

## 添加多个账号

再次执行 UnionTech 的登录流程并填写另一个账号的两项凭据。每个账号会保存为独立的 magpie account。

多账号展示规则：

- 公共信息固定为 provider 名 `UnionTech` 和额度类别 `日额度`、`月额度`。
- 账号显示名优先使用姓名，缺少姓名时使用工号；邮箱保留为 magpie 的账号 ID。
- 每个账号始终展示相同顺序、相同名称的两个额度类别。
- 某个类别没有数据，或上游返回 `null`、空字符串、布尔值等非数值时显示 `—`；数值 `0` 仍表示该类别没有剩余额度。

批量导入只接受 JSON 数组：

```json
[
  {
    "systemToken": "系统访问令牌 1",
    "apiKey": "API Key 1",
    "email": "user1@example.com"
  },
  {
    "systemToken": "系统访问令牌 2",
    "apiKey": "API Key 2"
  }
]
```

`email` 可选，仅用于失败结果里标识账号。缺少凭据、账号项格式错误或 JSON 文件损坏时，明确报告对应文件和条目序号，不回显凭据；同批其他有效账号继续导入。

兼容原有系统令牌键 `systemToken`、`system_token`、`accessToken`、`access_token`、`token`，以及 API Key 键 `apiKey`、`api_key`、`key`；也兼容单个账号对象和 `{ "accounts": [...] }` 包装格式，推荐使用上述 JSON 数组。

导入并发上限仍为 3。当前 magpie 单次最多处理 100 项导入结果（包括失败项），去重后需要返回的结果超过 100 项时，会在请求前明确报错，不会部分导入或截断；请拆成多个 JSON 批次，累计账号数不受此批次限制。

## 开发

```sh
npm test
npm run lint
```

真实宿主协议测试需要本地 Bun、Bash，以及 magpie 官方仓库中的 `internal/plugin/host.js`：

```sh
MAGPIE_TEST_HOST=/path/to/magpie/internal/plugin/host.js \
MAGPIE_TEST_BUN=/path/to/bun \
npm run test:host
```

这些测试启动独立的官方插件 host，用模拟账号和模拟上游响应检查 RPC 输出中的推理、视觉、多模态、上下文及缓存价格字段，验证账号隔离、quota 复用、空模型列表与坏响应的区别、未知数值和零价格，以及混合有效/无效条目的导入结果。测试不连接或重启正在运行的 magpie；Bash 管道用于模拟 magpie 的 stdin/stdout 通信。

项目使用 MIT License。

## 额度显示

magpie 的 `%` 语义是“已使用比例”。插件会把 UnionTech 返回的 `remaining_daily_percent` 和 `remaining_monthly_percent` 转换成已使用比例，因此在 `Used` 模式下显示正确；切换到 `Left` 模式会显示剩余比例。
