# UnionTech for Magpie

`magpie-uniontech` 是 Magpie 的 UnionTech 提供商插件。安装后，可在 Magpie 中管理多个 UnionTech 账号、查看各账号的可用模型和额度，并通过 Magpie 网关调用模型。

## 安装与登录

准备一套可运行的 Magpie 环境，以及同一 UnionTech 账号的**系统访问令牌**和 **API Key**。运行 Magpie 的主机须能访问 `ai.uniontech.com`。

1. 将插件放到 Magpie 所在主机可访问的目录。在 Magpie 的 **Plugins** 页面添加该目录，或执行以下命令，将路径替换为实际的插件目录：

   ```sh
   magpie plugin add /path/to/magpie-uniontech
   ```

2. 在 **Providers** 页面选择 **UnionTech**，按提示填写凭据：

   | 凭据 | 用途 |
   | --- | --- |
   | 系统访问令牌 | 读取账号信息、可用模型列表及额度。 |
   | API Key | 调用模型。 |

3. 登录后，在 **Providers** 查看可用模型，在 **Usage** 查看账号额度。登录成功表示凭据通过基本验证，不保证每个模型都可调用。

## 账号管理

### 添加账号

在 **Providers** 中再次选择 **UnionTech**，填入另一个账号的凭据。各账号的模型权限与额度分别显示。如果凭据已失效或更换，请重新登录对应账号。

### 批量导入

在 **Providers** 中选择 **UnionTech** 的文件导入功能，上传包含以下结构的 JSON 文件：

```json
[
  {
    "systemToken": "账号一的系统访问令牌",
    "apiKey": "账号一的 API Key"
  },
  {
    "systemToken": "账号二的系统访问令牌",
    "apiKey": "账号二的 API Key"
  }
]
```

每个账号都必须提供 `systemToken` 和 `apiKey`。可选填 `email`，便于识别导入失败的账号。单次最多返回 100 项导入结果（含失败项）；超过时请分批导入。个别条目无效时，Magpie 会报告对应文件和条目序号，其余有效条目仍可导入。

导入文件包含明文凭据，请妥善保管，不要将其提交到代码仓库或发送给他人。

## 调用模型与查看额度

- **模型调用**：将客户端连接到 Magpie 网关，并选择 UnionTech 的可用模型。插件支持 Chat Completions（`/v1/chat/completions`）和原生 Responses（`/v1/responses`）直通。具体模型的可用性以上游权限和响应为准。
- **模型元数据**：模型能力与上下文限制取自 models.dev 目录，由共享包 `magpie-models-dev` 统一加载和缓存。同一 Magpie 进程内 6 小时内只下载一次，失败后 10 分钟内不重试；插件目录下的 `plugin-work/magpie-uniontech/models-dev.json` 是跨进程重启的可选磁盘缓存。目录不可用时保留按模型 ID 推断的兜底值。
- **额度**：在 **Usage** 中按账号查看日额度与月额度。`Used` 显示已用比例，`Left` 显示剩余比例；`—` 表示未取得有效数值。日额度于北京时间每日零点重置，月额度于每月 1 日零点重置。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 登录失败或提示凭据过期 | 确认两项凭据来自同一账号，未填反且仍然有效，然后重新登录。 |
| 无法读取额度或模型列表 | 确认 Magpie 所在主机可以访问 `ai.uniontech.com`。若提示限流，请等待提示的时间后再刷新。 |
| 列表中没有所需模型，或调用失败 | 检查当前账号是否有该模型的权限，以及所用接口是否受该模型支持。 |

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
