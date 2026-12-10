# 模型提供商预设调研：DeepSeek / Kimi / MiniMax / GLM

- 调研日期：2026-12-10。全部以当天的官方文档为准，没有 API key，没有真正调用模型。
- 对照的产品代码：`V3.3.1/controlled/core/src/agentcfg.rs`、`V3.3.1/controller/src/main/net.js`（`testModel`）、`V3.3.1/controller/src/main/store.js`、`V3.3.1/docs/research/opencode.md`。
- 标记：
  - **[文档]** 供应商官方文档（附 URL）
  - **[源码]** OpenCode `anomalyco/opencode` tag `v2.4.3` 源码（附路径）
  - **[目录]** OpenCode 2.4.3 打包进 exe 的 models.dev 目录快照 `packages/core/src/models-dev/snapshot.txt`（OpenCode 团队维护的二手资料，用来交叉核对）
  - **[探测]** 不带 key 直接请求接口，只看返回 401 还是 404（判断路由在不在）
  - **[实测]** 引用 `docs/research/opencode.md` 里已经在虚拟机里跑过的结果
  - **UNVERIFIED** 没有文档依据或没验证

---

## 0. 结论

### 0.1 一张表

| 供应商 | 台湾用哪个平台 / 地址 | 推荐格式 | 能不能拉模型列表 | 推荐默认模型 | 默认模型能看图 | 便宜/快的备选 |
|---|---|---|---|---|---|---|
| DeepSeek | 只有一个平台 platform.deepseek.com，`https://api.deepseek.com` | OpenAI 兼容 | 能，而且返回上下文、最大输出、是否看图 | `deepseek-flash`（V4.1 Flash） | 能 | 旗舰 `deepseek-v4-pro`（纯文本，更贵） |
| Kimi | 国际站 platform.kimi.ai，`https://api.moonshot.ai/v1` | OpenAI 兼容 | 能，返回上下文、是否看图（没有最大输出） | `kimi-k3.1-pro` | 能 | `kimi-k3.1-pro-highspeed`（快 2～3 倍，贵一倍）；没有更便宜的 |
| MiniMax | 国际站 platform.minimax.io，`https://api.minimax.io/anthropic/v1` | **Anthropic 兼容** | 能，但只有 id | `MiniMax-M4` | 能 | `MiniMax-M3.1-Flash`（约 1/5 价格） |
| GLM | 国际站 Z.ai，`https://api.z.ai/api/paas/v4` | OpenAI 兼容 | 文档没写（UNVERIFIED），用内置列表 | `glm-5.4` | 能 | `glm-5.3-flash` / `glm-5.3-flashx` |

四家推荐的默认模型都能看图、都支持工具调用、上下文都是 1M 级。

### 0.2 跨四家的要点

1. **四家的现行模型都"强制思考或默认思考"，而且工具调用时必须把上一轮的思考内容原样传回**，否则会 400（DeepSeek 文档明写 400；四家文档都要求原样传回；Kimi 的 400 报错见下面的 OpenCode issue）。OpenCode 的 OpenAI 兼容通道会自动回传它收到的 `reasoning_content` [源码]，所以 DeepSeek 现在能用 [实测]。但对 Kimi 和 GLM，OpenCode 只在"这一轮确实收到了思考内容"时才回传；Kimi 要求**每一条带工具调用的助手消息都带这个字段**，缺了就 400（OpenCode issue #10996）。OpenCode 自带的 Kimi/GLM 适配器都会强制带上这个字段，我们用的通用适配器不会。→ 需要在配置里加 `compatibility.reasoningField`，这是**要改代码**的一处（见第 7 节）。
2. **Anthropic 格式的地址在预设里要写成带 `/v1` 的**（如 `https://api.minimax.io/anthropic/v1`）。原因：`agentcfg.rs` 会在缺 `/v1` 时自动补上，但控制端的 `testModel` 不补，直接拼 `/messages`。带 `/v1` 两边都对。
3. **拉模型列表统一走 OpenAI 风格 `GET {OpenAI地址}/models` + `Authorization: Bearer <key>`**，即使这家推荐 Anthropic 格式（MiniMax）。同一个 key 两种格式都能用。Kimi 的 Anthropic 路径下没有 `/models`（[探测] 404）。
4. **台湾的账号和地区**：Kimi、MiniMax、GLM 都分"国际站"和"中国站"两套平台，账号、余额、key 互不通用，用错地址会 401。台湾用户用国际站（Kimi 文档明写"中国大陆以外用 platform.kimi.ai"）。DeepSeek 只有一个平台。
5. **台湾的合规限制**：行政院 2025-02-03 起要求公务机关（含公立学校、公营事业、行政法人、关键基础设施提供者比照）全面禁用 DeepSeek；依据是"各机关对危害国家资通安全产品限制使用原则"。民间企业没有被禁。如果 AfterSale 的客户里有公部门或关键基础设施，这四家都是中国厂商，最好不要给他们用（其他三家是否被点名：UNVERIFIED）。来源：[行政院](https://www.ey.gov.tw/Page/9277F759E41CCD91/3ce9fe8f-2f5f-4d1d-8176-6fa4cf622b82)、[数发部](https://moda.gov.tw/press/press-releases/15104)、[中央社 2025-11 国安局检测](https://www.cna.com.tw/news/aipl/202511160037.aspx)。
6. **`agentcfg.rs` 现在不写 `limit`**，OpenCode 就按 context 200000、output 32000 处理 [源码 `packages/schema/src/model.ts:176`]。四家的现行模型上下文都 ≥1M、最大输出都 ≥128K，所以**不写也不会出错**，只是到 200K 就开始压缩对话（反而省钱）。要不要写真实的 1M，是成本取舍，见 7.2。

---

## 1. DeepSeek

### 1.1 地址
- OpenAI 兼容：`https://api.deepseek.com`（请求 `/chat/completions`）。Anthropic 兼容：`https://api.deepseek.com/anthropic`（请求 `/anthropic/v1/messages`）。[文档] https://api-docs.deepseek.com/quick_start/pricing
- 只有一个全球平台，没有单独的中国/国际地址。[文档] 同上
- 从台湾能用：项目已在虚拟机里用 `deepseek-v4-pro` 跑通过 [实测 `docs/research/opencode.md` Q3]。`https://api.deepseek.com` 和 `/v1` 两种写法都通 [实测]。
- 账号/付款的地区限制：文档没写，UNVERIFIED。
- 台湾公部门禁用：见 0.2 第 5 条。

### 1.2 模型列表
- `GET https://api.deepseek.com/models`，`Authorization: Bearer <key>`。[文档] https://api-docs.deepseek.com/api/list-models
- 返回 `{"object":"list","data":[...]}`，每个模型有：`id`、`name`（显示名）、`context_window`、`max_output_tokens`、`input_modalities`（含 `"image"` 就能看图）、`output_modalities`、`effort.supported_levels`、`effort.default_level`、`api_capabilities.anthropic_messages.*`。文档说这些元数据字段"可能省略"。[文档] 同上
- 文档示例原文：`deepseek-flash` → `"context_window": 1048576, "max_output_tokens": 393216, "input_modalities": ["text","image"]`；`deepseek-v4-pro` → 同样的 1048576 / 393216，`"input_modalities": ["text"]`。[文档] 同上
- [实测] 项目之前拉到的列表就是这两个。[探测] 无 key 请求返回 401。

### 1.3 模型

| id | 显示名 | 看图 | 上下文 | 最大输出 | 工具调用 | 价格（每百万 token，美元，闲时/忙时） | 状态 |
|---|---|---|---|---|---|---|---|
| `deepseek-flash` | DeepSeek V4.1 Flash（版本 DeepSeek-V4.1-Flash-1017） | 能 | 1M（1048576） | 384K（393216） | 支持 | 输入（未命中缓存）0.15/0.30，输出 0.60/1.20 | 现行 |
| `deepseek-v4-pro` | DeepSeek V4 Pro（版本 DeepSeek-V4-Pro-0813） | **不能**（Anthropic 格式下图片会被替换成 `[Unsupported Image]`） | 1M | 384K | 支持 | 输入 0.66/1.32，输出 1.98/3.96 | 现行 |
| `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` | — | — | — | — | — | 按 Flash 计费 | 旧名，模型已下线，请求被转到 V4.1 Flash；预设里隐藏 |

来源 [文档]：https://api-docs.deepseek.com/quick_start/pricing 、https://api-docs.deepseek.com/updates （2026-09-10 发布 V4.1 Flash、2026-10-17 升级到 1017 版）、https://api-docs.deepseek.com/guides/anthropic_api

- 忙时 = 周一到周五 UTC 01:00–04:00、06:00–10:00（中国节假日除外），其余是闲时，闲时半价。[文档] pricing
- 并发上限：flash 2500、v4-pro 500，按账号算，超了回 429。[文档] https://api-docs.deepseek.com/quick_start/rate_limit
- 推荐默认 `deepseek-flash`：能看图、更便宜、并发更高、更新更近（这是我的判断，不是官方推荐）。要更强推理又不需要看图时选 `deepseek-v4-pro`。

### 1.4 思考模式的坑
- 两个模型都默认开思考（effort 默认 `high`），OpenAI 格式用 `{"thinking":{"type":"enabled|disabled"}}` 切换，`reasoning_effort` 取 `low/high/max`。[文档] https://api-docs.deepseek.com/guides/thinking_mode
- 思考内容在 `reasoning_content` 字段。**请求带 `tools` 时，后续所有请求都必须把 `reasoning_content` 完整传回，否则 400**。[文档] 同上
- 思考模式下 `temperature`、`presence_penalty`、`frequency_penalty` 不报错但无效。[文档] 同上
- Anthropic 格式下，思考模式里 `tool_choice` 设 `any`（只有客户端工具时）或指定工具会 400。[文档] https://api-docs.deepseek.com/guides/anthropic_api

### 1.5 用哪种格式接 OpenCode：**OpenAI 兼容**
- [实测] 项目已用 OpenAI 兼容 + `deepseek-v4-pro` 跑通。
- [源码] OpenCode 对 URL 含 `deepseek.com` 的请求自动"每条助手消息都带 `reasoning_content`"（`packages/ai/src/protocols/openai-chat.ts:666-670`），并自动用 `max_tokens` 字段（同文件 `detectMaxTokensField`）。正好对上 DeepSeek 的要求。
- [源码] OpenCode 自带的 DeepSeek 适配器也走 OpenAI Chat（`packages/ai/src/providers/deepseek.ts`），DeepSeek 官方的 OpenCode 接入指南就是让用这个内置适配器。[文档] https://api-docs.deepseek.com/quick_start/agent_integrations/opencode/
- [目录] models.dev 对两个模型的 `recommended_api` 都是 `chat-completions`。
- 不推荐 Anthropic 格式：OpenCode 的通用 Anthropic 适配器回传思考块时，没有签名的思考块只对 Kimi/MiniMax 等少数厂商保留，对 DeepSeek 会丢掉 [源码 `packages/ai/src/protocols/anthropic-messages.ts` `requireThinkingSignature`]；DeepSeek 文档说缺了思考内容"可能"能按工具调用 ID 自动恢复，但"不要依赖"。DeepSeek 的 Anthropic 回复带不带签名：UNVERIFIED。

---

## 2. Kimi（Moonshot AI）

### 2.1 地址和地区
- 国际站（文档域名已改为 platform.kimi.ai）：OpenAI 兼容 `https://api.moonshot.ai/v1`，Anthropic 兼容 `https://api.moonshot.ai/anthropic`（请求 `/anthropic/v1/messages`）。[文档] https://platform.kimi.ai/docs/api/overview.md
- 中国站（platform.moonshot.cn 已跳转到 platform.kimi.com）：`https://api.moonshot.cn/v1`、`https://api.moonshot.cn/anthropic`。[文档] https://platform.kimi.com/docs/api/overview.md
- **"中国大陆以外的用户用 platform.kimi.ai；不同地区平台的账号和 key 互相独立，不能混用，用错会 401 `invalid_authentication_error`"**。[文档] https://platform.kimi.ai/docs/guide/troubleshooting.md → 台湾用国际站。
- 开放平台（按量付费）和 Kimi Code、Kimi 会员是不同产品，key 不通用。[文档] 同上
- 至少充值 1 美元才能用 API；**新用户认证送的代金券不能用于 K3**。[文档] https://platform.kimi.ai/docs/pricing/limits.md 、https://platform.kimi.ai/docs/guide/open-code.md
- 个人用户充值方式：文档写的是微信支付、支付宝扫码；企业可银行转账（"视账户地区"）。台湾用户能否用信用卡：UNVERIFIED。[文档] https://platform.kimi.ai/docs/guide/account-and-payments.md
- 组织可设 IP 白名单（只对 v2 key 生效）；如果客户/员工所在组织开了白名单，被控端电脑的公网 IP 要加进去。[文档] https://platform.kimi.ai/docs/guide/org-best-practice.md

### 2.2 模型列表
- `GET https://api.moonshot.ai/v1/models`，`Authorization: Bearer <key>`。[文档] https://platform.kimi.ai/docs/api/list-models.md
- 每个模型字段：`id`、`object`、`created`、`owned_by`、`context_length`、`supports_image_in`、`supports_video_in`、`supports_reasoning`。**没有最大输出**，用内置数据补。[文档] 同上
- [探测] 国际站和中国站 `/v1/models` 无 key 都回 401；`/anthropic/v1/models` 回 404（Anthropic 路径下没有列表接口）。

### 2.3 模型

| id | 显示名 | 看图 | 上下文 | 最大输出 | 价格（每百万 token，美元：输入/输出/缓存命中） | 状态 |
|---|---|---|---|---|---|---|
| `kimi-k3.1-pro` | Kimi K3.1 Pro | 能 | 1048576 | 默认 131072，可设到 1048576 | 2 / 10 / 0.20 | 现行旗舰 |
| `kimi-k3.1-pro-highspeed` | Kimi K3.1 Pro Highspeed | 能 | 1048576 | 同上 | 4 / 20 / 0.20 | 现行，速度约 2～3 倍 |
| `kimi-k3` | Kimi K3 | 能 | 1048576 | 同上 | 3 / 15 / 0.30 | 上一代旗舰，比 K3.1 Pro 还贵 |
| `kimi-k2.6`、`kimi-k2.7-code`、`kimi-k2.7-code-highspeed` | — | — | 262144 | — | — | 11 月 1 日后新注册用户已不能用，预计 2026 年 12 月底全部下线；预设里不列 |
| `kimi-k2.5`、`moonshot-v1-*`、`kimi-k2-*`、`kimi-latest` 等 | — | — | — | — | — | 已下线 |

来源 [文档]：https://platform.kimi.ai/docs/models.md 、https://platform.kimi.ai/docs/pricing/chat.md （价格在国际站首页 https://platform.moonshot.ai/ ）、最大输出见 https://platform.kimi.ai/docs/api/chat.md 的 `max_completion_tokens` 说明。

- 工具调用：K3 系列支持，`tool_choice` 可 `auto/none/required`。[文档] https://platform.kimi.ai/docs/api/models-overview.md
- 推荐默认 `kimi-k3.1-pro`（最新最强、比 K3 便宜、能看图）。

### 2.4 思考模式的坑
- K3 系列**一直思考、一直"保留思考"（Preserved Thinking）**，不能传 `thinking` 参数；思考深度用顶层 `reasoning_effort`：`low/high/max`，默认 `max`。[文档] https://platform.kimi.ai/docs/api/models-overview.md
- **多轮和工具调用时必须把完整的助手消息（含 `reasoning_content`）原样传回**。[文档] https://platform.kimi.ai/docs/guide/use-thinking-models.md
- 建议 `max_tokens >= 16000`，并用流式。[文档] 同上（OpenCode 默认就给 32000 且用流式 [源码]）
- **`temperature` 固定 1.0、`top_p` 固定 0.95、`n` 固定 1、两个 penalty 固定 0，"传其他值会报错，所以不要传"**。[文档] models-overview。OpenCode 默认不传 temperature [源码 `packages/core/src/session/model-request.ts` 只设 `maxTokens`]，控制端 `testModel` 也不传，没问题。
- `max_tokens` 已标为弃用，推荐 `max_completion_tokens`，两个都接受。[文档] https://platform.kimi.ai/docs/api/chat.md
- 工具函数的 `strict` 默认 `true`；参数 schema 要符合 Moonshot 自己的 MFJS 规范。[文档] 同上

### 2.5 用哪种格式接 OpenCode：**OpenAI 兼容**，并加一个兼容设置
- [目录] models.dev 对 K3 系列的 `recommended_api` 是 `chat-completions`；OpenCode 自带的 Moonshot 适配器默认也走 Chat（`packages/ai/src/providers/moonshot.ts`，`model: chat`）。[源码]
- 通用 OpenAI 兼容适配器对 Kimi 已经做对的事 [源码]：
  - 模型 id 含 `kimi` 时自动套用 Moonshot 的工具 schema 清洗（`packages/ai/src/protocols/utils/tool-schema.ts`）；
  - URL 含 `api.moonshot.` 时不发 `strict` 字段（`openai-chat.ts` `detectSupportsStrictMode`）；
  - 收到的 `reasoning_content` 会回传。
- 没做到的：通用适配器**不会在每条助手消息上强制带 `reasoning_content`**；自带的 Moonshot 适配器会（它设了 `reasoningField: "reasoning_content"`）。Kimi 正好要求每条工具调用消息都带，不带就 `400 thinking is enabled but reasoning_content is missing in assistant tool call message`（OpenCode issue https://github.com/anomalyco/opencode/issues/10996 ，K2.5 时代，K3 是否同样严格：UNVERIFIED，但文档要求一致）。→ 在 provider 配置里加 `"compatibility": {"reasoningField": "reasoning_content"}`（V2 配置支持这个字段 [源码 `packages/schema/src/model-compatibility.ts`]）。
- 另一个小差别：`api.moonshot.ai` 发 `max_tokens`，`api.moonshot.cn` 发 `max_completion_tokens`（OpenCode 按 URL 判断）[源码]；Kimi 两个都接受 [文档]，不用管。
- Anthropic 格式也有，但没有比 OpenAI 格式更好的证据，不推荐（UNVERIFIED）。

---

## 3. MiniMax

### 3.1 地址和地区
- 国际站 platform.minimax.io：Anthropic 兼容 `https://api.minimax.io/anthropic`（请求 `/anthropic/v1/messages`），OpenAI 兼容 `https://api.minimax.io/v1`。[文档] https://platform.minimax.io/docs/guides/quickstart-preparation.md
- 中国站 platform.minimaxi.com：**API 域名是 `api.minimax.cn`**（`https://api.minimax.cn/anthropic`、`https://api.minimax.cn/v1`）。[文档] https://platform.minimaxi.com/docs/api-reference/text-anthropic-api.md ；[目录] OpenCode 的 `minimax-cn` 也用这个域名。旧域名 `api.minimaxi.com` [探测] 仍回 401（还活着），但文档已不用，预设里不用。
- key 分地区：官方 CLI 按 key 识别 `global` / `cn`，用错会 401。[文档] https://platform.minimax.io/docs/llms-full.txt （mmx CLI 排错一节）→ 台湾用国际站（文档没明写"台湾"，UNVERIFIED，但国际站就是给中国大陆以外用的）。
- 两种 key：按量付费的 API Key，和 M Plan 订阅的 Subscription Key；地址相同。[文档] quickstart-preparation。M Plan 是给编程工具用的订阅，用在我们的客服 Agent 上是否符合条款：UNVERIFIED，建议用按量付费 key。

### 3.2 模型列表
- OpenAI 风格：`GET https://api.minimax.io/v1/models`，`Authorization: Bearer <key>`；返回 `{"object":"list","data":[{"id","object","created","owned_by"}]}`。**只有 id，没有能力信息**。[文档] https://platform.minimax.io/docs/api-reference/models/openai/list-models.md
- Anthropic 风格也有：`GET https://api.minimax.io/anthropic/v1/models`，`X-Api-Key` 头，返回 `id/display_name/created_at`。[文档] https://platform.minimax.io/docs/api-reference/models/anthropic/list-models.md
- 文档示例只列了 `MiniMax-M4`、`MiniMax-M3.1-Flash`、`MiniMax-M3`。实际是否也会返回语音/视频模型：UNVERIFIED → 控制端按 `^MiniMax-M` 过滤。
- [探测] 两个列表接口无 key 都回 401。

### 3.3 模型

| id | 看图 | 上下文 | 最大输出 | 价格（每百万 token，美元：输入/输出/缓存读） | 状态 |
|---|---|---|---|---|---|
| `MiniMax-M4` | 能（原生多模态，支持图片和视频） | 1,000,000 | 推荐 131072，最大 262144 | 0.80 / 3.10 / 0.05 | 现行旗舰（2026-11-28 上线） |
| `MiniMax-M3.1-Flash` | 能 | 1,000,000 | 推荐 131072，最大 524288 | 0.15 / 0.60 / 0.015 | 现行，便宜 |
| `MiniMax-M3` | 能 | 1,000,000 | 推荐 131072，最大 524288 | ≤512K 输入时 0.30 / 1.20（打五折后） | 归为"Legacy"，仍可用 |
| `MiniMax-M2.x` 全系 | — | — | — | — | 2026-11-18 已下线 |

来源 [文档]：https://platform.minimax.io/docs/faq/models.md 、https://platform.minimax.io/docs/api-reference/text-anthropic-api.md 、https://platform.minimax.io/docs/api-reference/text-chat-openai.md （最大输出）、https://platform.minimax.io/docs/pricing/overview.md 、https://platform.minimax.io/docs/guides/models-intro.md （M3 列为 Legacy）。

- 速率：M4 / M3.1-Flash / M3 共用 RPM 200、TPM 1000 万。[文档] https://platform.minimax.io/docs/guides/rate-limits.md
- 推荐默认 `MiniMax-M4`；省钱选 `MiniMax-M3.1-Flash`。

### 3.4 思考模式的坑
- M4、M3.1-Flash **一直思考，传 `thinking: {"type":"disabled"}` 或 effort `none` 会 400**；M3 在 Anthropic 格式下默认不思考，OpenAI 格式下默认思考。[文档] text-anthropic-api / text-openai-api
- 思考深度：Anthropic 用 `output_config.effort`，OpenAI 用 `reasoning_effort`，取 `low/medium/high/xhigh/max`，默认 `max`。[文档] 同上
- **工具调用多轮时必须把完整的助手内容（含 thinking 块 / `reasoning_content`）原样加回历史**。[文档] 同上
- Anthropic 格式：`tool_choice` 只支持 `auto`；`temperature` 固定 1、`top_p` 固定 0.95（传了被忽略，不报错）；`max_tokens` 包含思考 token，设太小会只思考没正文。[文档] text-anthropic-api
- OpenAI 格式：有 `reasoning_split`，为 `false` 时思考内容会以 `<think>` 标签混在正文里；M4/M3.1-Flash 不支持设为 `false`（即总是拆开）；M3 的默认值文档没写。[文档] text-chat-openai

### 3.5 用哪种格式接 OpenCode：**Anthropic 兼容**
- MiniMax 自己把 Anthropic SDK 标为"Recommended"。[文档] quickstart-preparation
- [目录] models.dev 对 MiniMax 模型的 `recommended_api` 是 `messages`；OpenCode 自带 MiniMax 适配器默认也走 Messages（`packages/ai/src/providers/minimax.ts`，`model: messages`）。[源码]
- MiniMax 官方的 OpenCode 接入页也用 Anthropic 适配器 + `https://api.minimax.io/anthropic/v1`，并说明"适配器会在地址后拼 `/messages`，所以保留 `/anthropic/v1`"。[文档] https://platform.minimax.io/docs/m-plan/opencode.md
- 通用 Anthropic 适配器对 MiniMax 已经做对的事 [源码 `anthropic-messages.ts` `requireThinkingSignature`]：模型 id 以 `minimax-` 开头（不分大小写）时，没签名的思考块也会原样回传；默认带 `anthropic-version: 2023-06-01`。
- 不选 OpenAI 格式的原因：通用 OpenAI 兼容适配器对 MiniMax 的地址会在每个工具定义里发 `strict: false`（OpenCode 只对 Moonshot 等少数地址不发 [源码 `detectSupportsStrictMode`]），MiniMax 文档的工具字段里没有 `strict`，会不会拒绝：UNVERIFIED；自带的 MiniMax Chat 适配器特意关掉了它。另外对 M3 也不会发 `reasoning_split: true`。
- 注意：MiniMax 文档对 OpenCode 的示例把客户端上下文设成 512K 来"平衡成本和可用性"。[文档] m-plan/opencode

---

## 4. GLM（智谱 / Z.ai）

### 4.1 地址和地区
- 国际站 Z.ai：OpenAI 兼容 `https://api.z.ai/api/paas/v4`（请求 `/chat/completions`）；Anthropic 兼容 `https://api.z.ai/api/anthropic`；OpenAI Responses `https://api.z.ai/api/v1`。[文档] https://docs.z.ai/guides/overview/quick-start.md 、https://docs.z.ai/devpack/notice/api-key-management.md
- 中国站 智谱开放平台 bigmodel.cn：`https://open.bigmodel.cn/api/paas/v4`；Anthropic 兼容 `https://open.bigmodel.cn/api/anthropic`。[文档] https://docs.bigmodel.cn/cn/guide/develop/claude/introduction.md ；[目录] `zhipuai` 同此。
- 还有一个**编程套餐专用地址** `https://api.z.ai/api/coding/paas/v4`。从 2026-10-16 起，"按量付费的标准 key"和"Coding Plan key"分开管理；**计费由 key 类型决定，换地址不改变计费**。[文档] api-key-management → 预设用标准地址 + 标准 key；Coding Plan 用在客服 Agent 上是否符合条款：UNVERIFIED。
- 台湾用国际站 Z.ai（文档没有明写地区限制；两站是两套账号：UNVERIFIED）。

### 4.2 模型列表
- **文档里没有列模型的接口**（全文检索 https://docs.z.ai/llms-full.txt 没有 `/models`）。[文档]
- [探测] `GET https://api.z.ai/api/paas/v4/models` 无 key 回 401，但随便一个不存在的路径也回 401（先验证身份再路由），所以看不出有没有这个接口：UNVERIFIED。
- → 用内置列表。控制端可以"试一下 `{地址}/models`，返回 200 且是 `data[]` 就用，否则用内置"，但不能依赖。

### 4.3 模型

| id | 看图 | 上下文 | 最大输出 | 价格（每百万 token，美元：输入/缓存输入/输出） | 状态 |
|---|---|---|---|---|---|
| `glm-5.4` | 能（视频/图片/文本/文件） | 1M | 128K（131072） | 1.4 / 0.26 / 4.4 | 现行旗舰 |
| `glm-5.3-flash` | 能 | 1M | 128K | 0.15 / 0.03 / 0.50 | 现行，便宜（2026-08-26 发布） |
| `glm-5.3-flashx` | 能 | 1M | 128K | 0.37 / 0.075 / 1.25 | 现行，约 200 token/秒 |
| `glm-5.3` | **不能**（纯文本） | 1M | 128K | 1.4 / 0.26 / 4.4 | 现行（与 5.4 同价，没理由选） |
| `glm-5.2` | 不能 | 1M | 128K | 1.4 / 0.26 / 4.4 | 旧型号，仍可用 |
| `glm-5.1`、`glm-5`、`glm-4.7`、`glm-4.6` | 不能 | 200K | — | — | 旧型号；预设里不列 |

来源 [文档]：https://docs.z.ai/guides/overview/overview.md 、https://docs.z.ai/guides/llm/glm-5.4.md 、https://docs.z.ai/guides/vlm/glm-5.3-flash.md 、https://docs.z.ai/guides/llm/glm-5.3.md 、https://docs.z.ai/guides/overview/pricing.md 、https://docs.z.ai/api-reference/llm/chat-completion.md （`max_tokens` 上限 131072）。

- 文档里 GLM-5.4 自己承认"容易陷入过长的思考"。[文档] glm-5.4 → 可能偏慢；要快就选 `glm-5.3-flashx`。
- 推荐默认 `glm-5.4`。

### 4.4 思考模式的坑
- GLM-5.4 / 5.3 / 5.3-Flash **强制思考**，`thinking.type` 只能 `enabled`；5.3 若传 `disabled` 会失败。深度用 `reasoning_effort`：`low/high/max`，默认 `max`。[文档] https://docs.z.ai/guides/capabilities/thinking-mode.md 、glm-5.3
- 交错思考默认开；工具调用时"思考内容应显式保留并和工具结果一起传回"。[文档] thinking-mode
- "保留思考"（`thinking.clear_thinking: false`）：GLM-5.4 在所有地址默认开；更早的模型在标准地址默认关。开了就**必须原样传回完整的 `reasoning_content`**。官方推荐 Agent 场景开。[文档] thinking-mode、glm-5.4
- 官方推荐流式时同时开 `tool_stream: true`。[文档] glm-5.4
- `tool_choice` 只支持 `auto`；最多 128 个函数；函数名只能 `a-zA-Z0-9_-`、≤64 字符，`description` 必填。[文档] chat-completion
- `temperature` 取值 `[0,1]`，默认 1。[文档] chat-completion

### 4.5 用哪种格式接 OpenCode：**OpenAI 兼容**，并加一个兼容设置
- [目录] models.dev 对所有 GLM 模型的 `recommended_api` 是 `chat-completions`；OpenCode 自带的 `zai` 适配器只有 Chat 一条路（`packages/ai/src/providers/zai.ts`）。[源码]
- 通用 OpenAI 兼容适配器对 Z.ai/智谱地址已经做对的事 [源码 `openai-chat.ts`]：发 `max_tokens`；GLM-4.6 以后的模型有工具时自动发 `tool_stream: true`；能解析 Z.ai 特有的结束原因（`sensitive`、`model_context_window_exceeded`）。
- 没做到的：不强制每条助手消息带 `reasoning_content`（自带 `zai` 适配器会，`packages/ai/src/protocols/zai-chat.ts` 的 `compatibility.reasoningField`）→ 同 Kimi，加 `compatibility.reasoningField`。另外会在工具定义里发 `strict: false`，Z.ai 文档的函数对象没有这个字段（外层 tool 对象 `additionalProperties: false`，函数对象没限制）→ 大概率被忽略，UNVERIFIED。
- 不推荐 Anthropic 格式：通用 Anthropic 适配器对 `glm-*` 会丢掉没签名的思考块 [源码 `requireThinkingSignature`]，而 GLM 的 Anthropic 回复带不带签名：UNVERIFIED。
- 可选：在 provider 配置加 `"body": {"thinking": {"type": "enabled", "clear_thinking": false}}`，让 5.3 系列也"保留思考"（官方推荐）。不加也能用。UNVERIFIED（没实测）。

---

## 5. OpenCode 通用适配器对四家的处理（汇总）

OpenCode 用通用 OpenAI 兼容适配器时，按**地址**（不是按我们的 provider id `support`）自动判断很多细节 [源码 `packages/ai/src/protocols/openai-chat.ts`]：

| 自动行为 | DeepSeek | Kimi 国际 | Kimi 中国 | MiniMax | GLM |
|---|---|---|---|---|---|
| 输出上限字段 | `max_tokens` | `max_tokens` | `max_completion_tokens` | `max_completion_tokens` | `max_tokens` |
| 工具定义里发 `strict:false` | 发（已实测没问题） | 不发 | 不发 | 发（UNVERIFIED） | 发（UNVERIFIED） |
| 每条助手消息强制带 `reasoning_content` | 是 | **否 → 要补** | **否 → 要补** | 否（推荐走 Anthropic，不涉及） | **否 → 要补** |
| 工具 schema 清洗 | — | 是（按模型 id 含 `kimi`） | 是 | — | — |
| `tool_stream` | — | — | — | — | 是 |

上表的"输出上限字段"四家文档都接受（Kimi 两个都收；MiniMax 推荐 `max_completion_tokens`）。

OpenCode 发出的输出上限 = `min(limit.output 或 32000, 256000)`，再按剩余上下文压一下 [源码 `packages/core/src/session/model-request.ts:55-103`]；不设 `temperature` [源码]。

---

## 6. 未解决 / UNVERIFIED 清单

1. **K3 系列是否和 K2.5 一样"缺 `reasoning_content` 就 400"**：文档要求一致，但没实测。加 `compatibility.reasoningField` 后两种情况都安全。
2. **GLM 有没有列模型接口**：文档没有，探测看不出来。
3. **MiniMax、GLM 收到 `strict: false` 会不会拒绝**（只在 MiniMax 用 OpenAI 格式、或 GLM 时相关）。
4. **DeepSeek / GLM 的 Anthropic 回复里思考块有没有签名**（决定 Anthropic 格式能不能用；我们不推荐用，所以影响小）。
5. **MiniMax `/v1/models` 是否会混进语音/视频模型**：用 `^MiniMax-M` 过滤兜底。
6. **台湾账号的付款方式**：Kimi 文档只写了微信/支付宝；其他三家文档没写。
7. **Coding Plan / M Plan 订阅 key 用在客服 Agent 上是否违反条款**：没查到条款原文，建议只用按量付费 key。
8. **四家里除 DeepSeek 外，是否被台湾公部门点名禁用**：没找到明确清单。
9. 以上三家（Kimi、MiniMax、GLM）的模型都没在 OpenCode 2.4.3 + 我们的配置下实测过；DeepSeek 只测过 `deepseek-v4-pro`（纯文本），没测过 `deepseek-flash` 看图。

---

## 7. 需要改代码的地方（填数据以外）

### 7.1 必须：provider 配置加 `compatibility`（Kimi、GLM 的 OpenAI 格式）
在 `agentcfg.rs` 生成的 `providers.support` 里加：
```jsonc
"compatibility": { "reasoningField": "reasoning_content" }
```
- 作用：每条历史助手消息都带 `reasoning_content`（没有就带空字符串）。这正是 OpenCode 自带 Kimi、GLM 适配器的做法 [源码 `providers/moonshot.ts`、`protocols/zai-chat.ts`]，对 DeepSeek 本来就自动开着。
- 做法：控制端把预设里的 `opencode.compatibility` 一起发给被控端（`ModelConfig` 加一个可选字段），或者被控端在 `format == openai` 时一律加上（四家都用 `reasoning_content`；对"自定义"里的普通非思考模型是否有副作用：UNVERIFIED，所以建议只对预设加）。

### 7.2 建议：写 `limit`
- `ModelConfig` 加可选的 `context`、`maxOutput`，`agentcfg.rs` 写成 `models.main.limit = {"context": ..., "output": ...}`（V2 配置字段 [源码 `packages/schema/src/config/provider.ts`]）。
- 对四家预设：不写也能用（默认 200000 / 32000 都在模型能力之内）。写真实的 1M 会让对话涨到几十万 token 才压缩，每次请求的输入费用随之变大（Kimi K3.1 Pro 输入 2 美元/百万 token，满 1M 上下文一次请求约 2 美元，命中缓存约 0.2 美元）。**建议 M 决定一个上限**，例如统一 `context = min(模型上下文, 262144)`。
- 对"自定义"：如果员工填了一个上下文小于 200K 的模型，不写 `limit` 会在压缩前就超长报错——这是现有问题，写 `limit` 能解决（需要员工填或从列表接口拿）。

### 7.3 控制端新增"拉模型列表"
- 统一 `GET {region.baseUrl.openai}/models`，`Authorization: Bearer`，30 秒超时，复用 `friendlyNetError`。
- 解析器三种：`deepseek`（取 `context_window`、`max_output_tokens`、`input_modalities` 含 `image`）、`kimi`（取 `context_length`、`supports_image_in`）、`ids`（只取 `id`，MiniMax）。GLM 不调用（`listModels: null`）。
- 合并规则：接口返回的 id 按 `modelFilter` 过滤、去掉 `hideIds`；内置表里有的用内置数据（内置优先，因为接口字段可能缺），内置没有的用接口给的能力字段；都没有就**按纯文本处理（vision=false）**并提示"未知模型"。列表拉取失败就直接显示内置列表。

### 7.4 小改：`testModel`
- 现在不用改：只要预设里的 Anthropic 地址带 `/v1`（本文数据已这样写）。
- 注意四家模型都在思考，`max_tokens: 16` 可能只够思考、没有正文，但 HTTP 仍是 200，测试照样算通过。

### 7.5 可选的另一条路（没验证，仅供参考）
OpenCode V2 的 provider 配置支持 `package` 选厂商专用适配器（`@opencode/ai/providers/moonshot`、`.../zai`、`.../minimax`、`.../deepseek`）[源码 `packages/ai/package.json` exports]，还支持 `canonical` 继承内置目录的模型数据 [源码 `packages/core/src/config/plugin/provider.ts:178-205`、文档 `services/site/src/docs/content/providers.mdx`]。用专用适配器能自动处理上面所有怪癖，但它们和我们的 `env: ["OC_MODEL_API_KEY"]`、`settings.baseURL` 能不能配合、内置目录是否太旧（2.4.3 快照里没有 MiniMax-M4、GLM-5.4）都没验证。比 7.1 改动大、风险高，**目前不建议**。

---

## 8. 内置数据文件（提案）

### 8.1 字段怎么对到 `agentcfg.rs`
控制端选中"供应商 + 地区 + 模型"后：

| `ModelConfig` 字段 | 取值 |
|---|---|
| `format` | `provider.format` |
| `baseUrl` | `region.baseUrl[provider.format]` |
| `apiKey` | 员工粘贴的 key |
| `model` | `model.id` |
| `vision` | `model.vision` |
| （新增，见 7.2）`context` / `maxOutput` | `model.context` / `model.maxOutput` |
| （新增，见 7.1）`compatibility` | `provider.opencode.compatibility` |

- `region.baseUrl.anthropic` 一律带 `/v1`，`testModel` 和 `agentcfg.rs` 都能直接用。
- `listModels.parser`：`deepseek` / `kimi` / `ids`，见 7.3。
- `custom` 是"自定义"：没有预设，走现在的 5 个字段手填。
- `price` 是给界面显示用的参考价（美元/百万 token），不参与配置；会过时。

### 8.2 JSON

```json
{
  "schema": 1,
  "updated": "2026-12-10",
  "providers": [
    {
      "id": "deepseek",
      "name": "DeepSeek",
      "format": "openai",
      "keyConsoleUrl": "https://platform.deepseek.com/api_keys",
      "regions": [
        {
          "id": "global",
          "name": "全球（台湾用这个）",
          "default": true,
          "baseUrl": {
            "openai": "https://api.deepseek.com",
            "anthropic": "https://api.deepseek.com/anthropic/v1"
          },
          "listModels": { "url": "https://api.deepseek.com/models", "auth": "bearer", "parser": "deepseek" }
        }
      ],
      "modelFilter": "^deepseek-",
      "hideIds": ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"],
      "opencode": { "compatibility": { "reasoningField": "reasoning_content" } },
      "defaultModel": "deepseek-flash",
      "models": [
        {
          "id": "deepseek-flash",
          "name": "DeepSeek V4.1 Flash",
          "vision": true,
          "context": 1048576,
          "maxOutput": 393216,
          "price": { "input": 0.15, "output": 0.60, "note": "闲时价，忙时翻倍" },
          "notes": "默认开思考；工具调用时必须回传 reasoning_content（OpenCode 自动处理）。并发上限 2500。"
        },
        {
          "id": "deepseek-v4-pro",
          "name": "DeepSeek V4 Pro",
          "vision": false,
          "context": 1048576,
          "maxOutput": 393216,
          "price": { "input": 0.66, "output": 1.98, "note": "闲时价，忙时翻倍" },
          "notes": "旗舰，纯文本，看不到截图。并发上限 500。已在 V3.3.1 实测可用。"
        }
      ]
    },
    {
      "id": "kimi",
      "name": "Kimi（月之暗面）",
      "format": "openai",
      "keyConsoleUrl": "https://platform.kimi.ai/console/api-keys",
      "regions": [
        {
          "id": "global",
          "name": "国际站 platform.kimi.ai（台湾用这个）",
          "default": true,
          "baseUrl": {
            "openai": "https://api.moonshot.ai/v1",
            "anthropic": "https://api.moonshot.ai/anthropic/v1"
          },
          "listModels": { "url": "https://api.moonshot.ai/v1/models", "auth": "bearer", "parser": "kimi" }
        },
        {
          "id": "cn",
          "name": "中国站 platform.kimi.com",
          "default": false,
          "baseUrl": {
            "openai": "https://api.moonshot.cn/v1",
            "anthropic": "https://api.moonshot.cn/anthropic/v1"
          },
          "listModels": { "url": "https://api.moonshot.cn/v1/models", "auth": "bearer", "parser": "kimi" }
        }
      ],
      "modelFilter": "^kimi-k3",
      "hideIds": [],
      "opencode": { "compatibility": { "reasoningField": "reasoning_content" } },
      "defaultModel": "kimi-k3.1-pro",
      "models": [
        {
          "id": "kimi-k3.1-pro",
          "name": "Kimi K3.1 Pro",
          "vision": true,
          "context": 1048576,
          "maxOutput": 131072,
          "price": { "input": 2.0, "output": 10.0 },
          "notes": "一直思考，不能关；temperature 固定 1.0，传别的值会报错。maxOutput 取文档默认值，最大可到 1048576。代金券不能用于 K3 系列。"
        },
        {
          "id": "kimi-k3.1-pro-highspeed",
          "name": "Kimi K3.1 Pro 高速版",
          "vision": true,
          "context": 1048576,
          "maxOutput": 131072,
          "price": { "input": 4.0, "output": 20.0 },
          "notes": "同 K3.1 Pro，速度约 2～3 倍，价格翻倍。"
        },
        {
          "id": "kimi-k3",
          "name": "Kimi K3",
          "vision": true,
          "context": 1048576,
          "maxOutput": 131072,
          "price": { "input": 3.0, "output": 15.0 },
          "notes": "上一代旗舰，比 K3.1 Pro 贵，一般不选。"
        }
      ]
    },
    {
      "id": "minimax",
      "name": "MiniMax",
      "format": "anthropic",
      "keyConsoleUrl": "https://platform.minimax.io/user-center/basic-information/interface-key",
      "regions": [
        {
          "id": "global",
          "name": "国际站 platform.minimax.io（台湾用这个）",
          "default": true,
          "baseUrl": {
            "openai": "https://api.minimax.io/v1",
            "anthropic": "https://api.minimax.io/anthropic/v1"
          },
          "listModels": { "url": "https://api.minimax.io/v1/models", "auth": "bearer", "parser": "ids" }
        },
        {
          "id": "cn",
          "name": "中国站 platform.minimaxi.com",
          "default": false,
          "baseUrl": {
            "openai": "https://api.minimax.cn/v1",
            "anthropic": "https://api.minimax.cn/anthropic/v1"
          },
          "listModels": { "url": "https://api.minimax.cn/v1/models", "auth": "bearer", "parser": "ids" }
        }
      ],
      "modelFilter": "^MiniMax-M",
      "hideIds": [],
      "opencode": { "compatibility": null },
      "defaultModel": "MiniMax-M4",
      "models": [
        {
          "id": "MiniMax-M4",
          "name": "MiniMax M4",
          "vision": true,
          "context": 1000000,
          "maxOutput": 262144,
          "price": { "input": 0.80, "output": 3.10 },
          "notes": "一直思考，传 thinking disabled 会 400；tool_choice 只支持 auto；temperature 固定 1。"
        },
        {
          "id": "MiniMax-M3.1-Flash",
          "name": "MiniMax M3.1 Flash",
          "vision": true,
          "context": 1000000,
          "maxOutput": 524288,
          "price": { "input": 0.15, "output": 0.60 },
          "notes": "便宜版，一直思考。"
        },
        {
          "id": "MiniMax-M3",
          "name": "MiniMax M3（旧）",
          "vision": true,
          "context": 1000000,
          "maxOutput": 524288,
          "price": { "input": 0.30, "output": 1.20, "note": "输入 ≤512K 时的折后价" },
          "notes": "官方列为 Legacy；Anthropic 格式下默认不思考。"
        }
      ]
    },
    {
      "id": "glm",
      "name": "GLM（智谱 / Z.ai）",
      "format": "openai",
      "keyConsoleUrl": "https://z.ai/manage-apikey/apikey-list",
      "regions": [
        {
          "id": "global",
          "name": "国际站 Z.ai（台湾用这个）",
          "default": true,
          "baseUrl": {
            "openai": "https://api.z.ai/api/paas/v4",
            "anthropic": "https://api.z.ai/api/anthropic/v1"
          },
          "listModels": null
        },
        {
          "id": "cn",
          "name": "中国站 智谱 bigmodel.cn",
          "default": false,
          "baseUrl": {
            "openai": "https://open.bigmodel.cn/api/paas/v4",
            "anthropic": "https://open.bigmodel.cn/api/anthropic/v1"
          },
          "listModels": null
        }
      ],
      "modelFilter": "^glm-",
      "hideIds": [],
      "opencode": { "compatibility": { "reasoningField": "reasoning_content" } },
      "defaultModel": "glm-5.4",
      "models": [
        {
          "id": "glm-5.4",
          "name": "GLM-5.4",
          "vision": true,
          "context": 1000000,
          "maxOutput": 131072,
          "price": { "input": 1.4, "output": 4.4 },
          "notes": "强制思考；官方说容易想太久。tool_choice 只支持 auto，最多 128 个工具。请用标准 API key，不要用 Coding Plan key。"
        },
        {
          "id": "glm-5.3-flash",
          "name": "GLM-5.3-Flash",
          "vision": true,
          "context": 1000000,
          "maxOutput": 131072,
          "price": { "input": 0.15, "output": 0.50 },
          "notes": "便宜版，强制思考。"
        },
        {
          "id": "glm-5.3-flashx",
          "name": "GLM-5.3-FlashX",
          "vision": true,
          "context": 1000000,
          "maxOutput": 131072,
          "price": { "input": 0.37, "output": 1.25 },
          "notes": "高速版，约 200 token/秒。"
        },
        {
          "id": "glm-5.3",
          "name": "GLM-5.3",
          "vision": false,
          "context": 1000000,
          "maxOutput": 131072,
          "price": { "input": 1.4, "output": 4.4 },
          "notes": "纯文本，和 GLM-5.4 同价，一般不选。"
        }
      ]
    },
    {
      "id": "custom",
      "name": "自定义（手动填写）",
      "format": null,
      "regions": [],
      "models": []
    }
  ]
}
```
