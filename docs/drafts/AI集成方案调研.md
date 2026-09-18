# AI 集成方案调研（TypeScript 服务端）

> **状态：草稿，供审批。** 本文只提供选项、事实、推荐与理由，**不代替项目负责人做决定**。
> 调研时间：见文末「数据来源」中标注的抓取日期。
> 本文不改动 `ARCHITECTURE.md`、`PROGRESS.md` 或任何已定案文档。

## 前提（已定决策，本文不重新论证）

- 全栈 TypeScript。
- AI 调用位置：**服务端**（三端统一使用 + 早安推送需定时无人执行）。
- AI `api_key`：**服务端加密存储**，复用复旦凭据的加密模块。
- 部署形态：倾向 Vercel Hobby 免费计划（**尚未最终定案**）。
- `ARCHITECTURE.md` 草案里的 **LiteLLM 是 Python 专属，必须替换**。

## 需要 AI 做的四件事（来自功能清单）

| 编号 | 功能            | 交互形态                                      | 对结构化输出的要求                            |
| ---- | --------------- | --------------------------------------------- | --------------------------------------------- |
| F1   | AI 自然语言提取 | 提交文本 → 返回**结构化任务**，用户确认后添加 | **最高**（严格 JSON，见第 3 章）              |
| F2   | AI 时间分配建议 | 根据未来事项和空闲时间生成准备时段建议        | 中（需要「时段」结构，但可容忍自由文本+解析） |
| F3   | AI 早安推送     | 每日定时生成人性化提醒与鼓励                  | 低（自由文本即可）                            |
| F4   | 月/年报告       | 统计完成率、时间分布，可含 AI 总结与建议      | 低（统计本地算，AI 只写文字）                 |

> **关键判断**：只有 **F1** 真正需要「强制 JSON Schema」级别的可靠性保证；F2 需要中等保证；F3/F4 只需要普通文本生成。这决定了方案选择不必为「全供应商都能强制 schema」而过度设计。

---

## 1. 结论速览

**推荐：Vercel AI SDK（`ai` 包）+ 按需安装的官方 provider 包 + Zod 定义 schema；供应商侧不锁死，用「模型配置表 + 用户自选」实现可切换。**

一句话理由：AI SDK 是本次调研中唯一**默认行为就符合本项目铁律**（结构化输出解析失败即抛 `AI_NoObjectGeneratedError`，不静默兜底、不自动重试修复）、同时又满足「provider 可切换」「在 Vercel Serverless 上原生可用」「依赖极轻（3 个直接依赖）」的方案。

**取舍依据（把标准摆在前面，便于审批时判断权重是否合理）：**

1. **正确性优先**：解析失败必须停下交人 —— 这是 `AGENTS.md` 铁律，权重最高。
2. **可切换**：不锁死单一供应商（本项目面向自部署用户）。
3. **部署契合**：与 Vercel Serverless 形态相容。
4. **轻量**：不为四件轻量的事引入重型编排框架。
5. 成本 —— 在个人使用量级下**不是主要约束**（见第 5 章）。

**同时建议保留两条退路：**

- 用 `@ai-sdk/openai-compatible` 接任意 OpenAI 兼容端点（覆盖国内模型与自建网关）。
- 若最终不做 Vercel，AI SDK 在 Node/Bun/Deno 上同样可用，**不构成部署形态的锁定**。

**本次调研浮现的两个重要判断（供审批时重点看）：**

1. **「可用性」不取决于选了哪个框架，而取决于各功能对结构化输出的要求不同。**
   四个功能里只有 **F1（文本→结构化任务）** 需要「原生强制 JSON Schema」级别的保证；F2 需要中等；**F3/F4 只要自由文本**。因此合理的结构是**按功能分配模型**：F1 用严格档（OpenAI / Anthropic / 通义千问的 JSON Schema 模式），F2–F4 用便宜档（DeepSeek / GLM 等）。**这样既不牺牲 F1 的可靠性，又能显著压低成本。**
2. **框架层能兜住正确性，但兜不住失败率。**
   无论选哪家供应商，**AI SDK 都会用你的 Zod schema 做最终校验并在失败时抛 `NoObjectGeneratedError`** —— 所以「解析失败交人处理」这条铁律**一定能实现**，不依赖供应商。但供应商越弱，**失败越频繁**，用户体验越差。**这是选模型时真正需要权衡的点。**

---

## 2. 候选方案逐个分析

### 2.1 方案 A：Vercel AI SDK（推荐）

**事实（来源：`https://ai-sdk.dev/llms.txt`、`https://registry.npmjs.org/ai`、`https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data.md`）：**

- 定位：provider-agnostic 的 TypeScript 工具包，支持 React / Next.js / Vue / Svelte / Node.js 等。
- npm 包 `ai` 最新版本：**7.0.99**（`dist-tags.latest`，抓取时 `time.modified` = 2026-09-12）。
- **直接依赖只有 3 个**：`@ai-sdk/gateway`、`@ai-sdk/provider`、`@ai-sdk/provider-utils`。`unpackedSize` = 7,127,486 字节（约 6.8 MiB，**仅本包解包体积，不含传递依赖**）。
- 结构化输出 API：`generateText` / `streamText` 的 **`output` 属性**，如 `Output.object({ schema })`。schema 支持 **Zod / Valibot / JSON Schema**。
- `Output` 提供 4 种：`Output.text()`、`Output.object()`、`Output.array()`、`Output.choice()`、`Output.json()`（`json()` 只校验是合法 JSON，不校验结构）。
- **AI SDK 自己会校验生成结果**：文档原文 —— 「The schema is also used to validate the generated data, ensuring type safety and correctness.」
- 错误行为（**对本项目铁律最关键，详见第 3 章**）：解析或校验失败时 `generateText` **reject 一个 `AI_NoObjectGeneratedError`**，不返回猜测值、不静默兜底。
- provider 生态：官方 first-party 包 + OpenAI 兼容包 + 社区包三层，官方 provider 包清单见 `https://ai-sdk.dev/docs/foundations/providers-and-models.md`。

**各官方 provider 包的实际体积（来源：`https://registry.npmjs.org/<pkg>`，抓取时间为调研当日）：**

| 包                          | 最新版本 | unpackedSize（字节） | 直接依赖数 |
| --------------------------- | -------- | -------------------- | ---------- |
| `ai`                        | 7.0.99   | 7,127,486            | 3          |
| `@ai-sdk/openai`            | 4.0.66   | 3,197,560            | 2          |
| `@ai-sdk/anthropic`         | 4.0.53   | 2,257,977            | 2          |
| `@ai-sdk/google`            | 4.0.69   | 2,432,712            | （未取到） |
| `@ai-sdk/deepseek`          | 3.0.44   | 409,965              | 2          |
| `@ai-sdk/openai-compatible` | 3.0.48   | 419,351              | 2          |
| `zod`                       | 4.6.2    | 6,127,795            | 0          |

> 注意：以上是 npm registry 的 `dist.unpackedSize`（**仅该包自身解包体积**），**不是** npm 网站显示的「install size」（含全部传递依赖）。本项目所需注意的结论是：provider 包是**按需安装**的，只装用得到的几个，不会全量引入。

**优点：**

- provider 可切换（同一份业务代码换模型只改一行 model 标识）。
- 结构化输出失败**抛异常**，天然契合本项目「禁止静默 fallback」铁律（第 3 章）。
- 与 Vercel 部署形态天然兼容（Vercel AI Gateway 是默认 global provider，见 2.3）。
- 依赖极少（3 个直接依赖），不是「重框架」。

**缺点 / 风险：**

- **版本迭代很快**：抓取时 `dist-tags` 同时存在 `ai-v5 = 5.0.257`、`ai-v6 = 6.0.282`、`latest = 7.0.99`。API 在 v5→v6→v7 之间有过 breaking change（例如 v7 的核心 API 已改为 `generateText` + `Output.object()`，文档导航中**已无 `generateObject`**）。**升级需要成本**。
- 文档站抓取时已在提供 **v7** 内容（部分页面正文出现 `/v7/docs/...` 链接），而 `sitemap.md` 混有旧路径，说明文档站结构也在迁移中。
- 只支持 TypeScript/JS 生态，这在本项目里不是问题。

### 2.2 方案 B：各厂商官方 SDK 直连

**事实（来源：`https://registry.npmjs.org/openai`、`https://registry.npmjs.org/@anthropic-ai/sdk`、`https://api-docs.deepseek.com/`）：**

- 各厂商均提供官方 Node/TS SDK；DeepSeek 官方文档明确写明「The DeepSeek API uses an API format compatible with OpenAI/Anthropic」，并给出 `base_url (OpenAI) = https://api.deepseek.com`、`base_url (Anthropic) = https://api.deepseek.com/anthropic`，并且官方示例就是 `npm install openai` + `new OpenAI({ baseURL: 'https://api.deepseek.com' })`。
- 这意味着「官方 SDK 直连」这条路里，**大量国内与非 OpenAI 供应商实际走的是 OpenAI 兼容端点**，可以用同一个 `openai` 包 + 不同 `baseURL` 覆盖。

**优点：**

- 零抽象层，供应商新增能力（新参数、新字段）第一时间可用。
- 没有中间层引入的兼容 bug。

**缺点：**

- 每个供应商一套调用代码，结构化输出的**能力差异**要自己处理（见第 3 章：DeepSeek 只有 `json_object` 弱保证，OpenAI 有严格 schema，Anthropic 是另一套机制）。
- **错误处理 / 重试 / 校验要自己写**：本项目需要的「解析失败即报错交人处理」这条纪律，需要自己实现一套统一封装。
- 换供应商 = 改业务代码，不利于「用户自选模型」这一目标。

### 2.3 方案 C：统一网关类

#### C1. Vercel AI Gateway

**事实（来源：`https://ai-sdk.dev/providers/ai-sdk-providers/ai-gateway.md`）：**

- 官方定位：「connects you to models from multiple AI providers through a single interface」，列出 OpenAI、Anthropic、Google、Meta、xAI 等。
- **是 AI SDK 的默认 global provider**：传 `"creator/model-name"` 格式的模型字符串即自动走 AI Gateway（`https://ai-sdk.dev/docs/getting-started/choosing-a-provider.md`）。
- provider 实例自 `ai` 5.0.36 起可从 `ai` 包直接 import（`import { gateway } from 'ai'`）。
- **BYOK（Bring Your Own Key）支持**：可在 Vercel team 的 AI Gateway 设置里配置自己的 provider 凭据，之后「AI Gateway automatically uses your credentials. No code changes are needed.」
- **支持请求级 BYOK**：`providerOptions.gateway.byok` 可传 `{ 'anthropic': [{ apiKey: 'sk-ant-...' }] }` 这类结构 —— **这一点与「多用户各自配置 key」的需求直接相关**（见第 6 章决策 D6）。文档同时注明：请求级 BYOK 指定的凭据失败时，「Requests may still fall back to use system credentials」。
- 提供 `gateway.getCredits()` 查余额、`gateway.getSpendReport()` 查用量；但文档写明 **`getSpendReport()` 的 reporting API 仅对 Vercel Pro / Enterprise 可用**。
- 支持路由过滤：`zeroDataRetention`、`disallowPromptTraining`、`has`（能力过滤）等。
- **定价（已从官方页面确认，来源 `https://vercel.com/docs/ai-gateway/pricing`，页面 `last_updated: 2026-09-07`）**：
  - 官方原文：**「AI Gateway charges no markup and no platform fee on tokens.」** —— **不对 token 加价、不收平台费**，按供应商标价 pay-as-you-go；BYOK 同样「no markup or fee」。
  - **有免费档（free tier）**：每个 Vercel team 账号同时可用免费档与付费档。免费档**只覆盖模型目录的一个子集**（非全量），且**按模型限流**，超出返回 `429`。免费额度从第一次 AI Gateway 请求开始计时。**免费额度的具体金额/次数本次未在页面取得确切数字。**
  - **BYOK 需要付费档**：官方原文「BYOK is available on the paid tier. ... To use your own provider keys, you'll need purchased AI Gateway Credits.」
  - **增项收费**（默认关闭，开启才计费）：Custom Reporting 写入 $0.075/1000 次、查询 $5/1000 次；团队级 provider allowlist $0.10/1000 次成功请求（Pro/Enterprise）；团队级 ZDR $0.10/1000 次（Pro/Enterprise）；Trace Drains $0.05/1000 traces + $0.50/GB（Pro/Enterprise）。**按请求的 `only` 过滤与按请求的 ZDR 免费（All plans）。**
  - ⚠️ **一个必须知晓的行为（与本项目铁律相关）**：BYOK 请求失败时，官方原文「AI Gateway **retries it with system credentials** for reliability, and that fallback usage is **charged against your credits balance**」。
    → 即：**用户自带 key 失败时，网关会静默改用部署者的系统凭据并扣部署者的钱。** 这与「禁止静默 fallback」是同一类问题，若将来做多用户 key（决策 D6），**必须显式处理**（例如关闭系统凭据、或至少记录并在界面提示）。

#### C2. OpenRouter

- AI SDK 生态中通过**社区包** `@openrouter/ai-sdk-provider` 接入（来源：`https://ai-sdk.dev/docs/foundations/providers-and-models.md` 的社区 provider 清单）。
- **结构化输出（来源：`https://openrouter.ai/docs/features/structured-outputs`）**：
  - 支持通过 `response_format` 传 `{"type": "json_schema", "json_schema": {name, strict: true, schema}}`。
  - ⚠️ **关键限制（官方原文）**：**支持是「按 endpoint 而非按 model」判定的** ——「the same model may be served by multiple providers, and only some of those providers may support structured outputs. Endpoint support can also change over time.」
  - ⚠️ **保证强度不一（官方原文）**：「Enforcement varies by provider: **some guarantee schema-conforming output, while others translate your schema into their own structured-output format or treat it as a strong hint, so exact compliance is not guaranteed on every endpoint.**」
    → **对本项目含义**：走 OpenRouter **不构成「统一获得强制 schema」的保证**，实际保证强度取决于本次路由到哪个 endpoint，且**会随时间变化**。这正是「同一份代码行为不确定」的来源，与 D2「不自动降级/不静默换供应商」的取向有张力。
  - 官方给出的缓解手段：设 `require_parameters: true` 并提供 `response_format`，以**只把请求路由到支持结构化输出的 endpoint**。→ 这是一个**显式声明依赖能力**的机制，可以避免路由到不支持的 endpoint。
  - 官方错误处理说明：模型不支持时**请求会失败并报错**（不会静默降级）；schema 非法时也会报错。
  - 官方提供 **Response Healing 插件**（非流式 + `json_schema` 或 `json_object` 时可用）。**其确切行为已从官方页面确认**（来源：`https://openrouter.ai/docs/features/response-healing`）：
    - 它做的是 **JSON 语法层面的修补**：补缺失的括号/逗号/引号、从 markdown 代码块中抽取 JSON、从混合文本中抽取 JSON、去掉尾随逗号、给未加引号的 key 补引号。
    - **它不修复语义问题** —— 不补缺失字段、不做类型纠正、不检查你的 schema。
    - **官方明确两条限制**：① **仅适用于非流式请求**；② 「Will not repair all JSON」——**若响应被 `max_tokens` 截断，该插件无法修复**。
      → **对本项目含义**：它解决的是「格式不整」，**不解决**「内容不合 schema」。而本项目的铁律关注的是后者。**若采用，需要项目负责人明确批准**，因为它属于「自动修补模型输出」，与「禁止猜测/兜底」存在张力；且**截断这一类失败它也无能为力**，仍必须走「报错交人」路径。
  - 流式与结构化输出可同时使用（流式返回合法的部分 JSON）。
- **定价（来源：`https://openrouter.ai/pricing`，抓取当日）**：

  | 档位              | 平台费   | 模型数                              | 速率限制            | BYOK                                       |
  | ----------------- | -------- | ----------------------------------- | ------------------- | ------------------------------------------ |
  | **Free**          | N/A      | **25+ 免费模型**、4 个免费 provider | **50 requests/day** | —                                          |
  | **Pay-as-you-go** | **5.5%** | 500+ 模型 / 80+ providers           | 付费模型无限制      | $25,000 列表价推理/月内无额外费，超出后 5% |
  - **免费档速率限制 50 请求/天** —— 对本项目「每天几次到几十次」的量级**非常紧**（早安推送 + 若干次提取就可能触顶）。
  - **付费档平台费 5.5%**，即**会在供应商标价之上加价 5.5%**。
  - ⚠️ 该页面的档位表格在清洗后为连续文本，个别字段（如「Workspace limit」列的 5/5/1,000）归属需要复核。**上表已按可辨识的列顺序还原，仍建议定案前复核原始页面。**

- **未抓到**：OpenRouter 免费档是否有额度上限（`or-free.txt` 只说明 `:free` 变体可零成本访问，且「may have different rate limits or availability」）。

#### C3. Portkey

- AI SDK 生态中通过**社区包** `@portkey-ai/vercel-provider` 接入（来源同上）。
- **开源可自托管**：官方页面列出「**Open Source**」「**Host it Yourself**」「**Deploy Locally**」，并在「Supported on All Plans」中列出 Observability、Universal API & Key Management、Prompt Management、Routing、Retries & Timeouts、Guardrails、**Automatic Fallbacks**、Basic Dashboard、Load Balancing（来源：`https://portkey.ai/pricing`）。
- ⚠️ **具体价格数字未取得**：该页面的价格档位在清洗后未能可靠还原（本次抓到的正文只包含特性列表）。**定价标为「未查到」。**
- ⚠️ 注意：官方特性里含「**Automatic Fallbacks**」——若启用，属于**自动切换到备用供应商**，与本项目「不静默换供应商」的取向需一并评估。

#### C4. LiteLLM —— 「Python 专属」这个判断需要更精确的表述

**已抓到的事实（来源：`litellm-home.txt` 即 LiteLLM 官方 Getting Started 文档；`https://registry.npmjs.org/-/v1/search?text=litellm`）：**

1. LiteLLM 官方文档明确它有**两种使用方式**：
   - **LiteLLM Proxy Server**（官方定位：「Central service (**LLM Gateway**) to access multiple LLMs」）；关键特性包括「Centralized API gateway with authentication & authorization」「**Multi-tenant cost tracking** and spend management per project/user」「**Virtual keys** for secure access control」「Admin dashboard UI」。→ **这正是「多用户各自 key」场景的现成网关。**
   - **LiteLLM Python SDK**（`uv add litellm`，在 Python 代码里直接调用）。
2. LiteLLM 的文档副标题是「**Call 100+ LLMs using the OpenAI Input/Output Format**」，即代理对外提供 **OpenAI 兼容接口**。
3. **npm 上没有 LiteLLM 官方 JS/TS SDK。** 搜索 npm registry 得到 579 个结果，其中名为 `litellm` 的包版本 0.12.0、描述为「JS Implementation of LiteLLM」、**发布者与 LiteLLM 官方（BerriAI）无关**，最后发布日期为 **2024-01-03**，**已 2 年多未更新**。其余结果均为第三方集成（OpenCode 插件、n8n 节点、Backstage 插件等）。

**因此准确的结论是：**

- ✅ 「**LiteLLM 没有官方 TypeScript SDK**」——**成立**。
- ⚠️ 但「**LiteLLM 在 TypeScript 项目里不能用**」——**不成立**。LiteLLM **Proxy 模式**是一个独立服务，对外提供 **OpenAI 兼容 HTTP 接口**，任何语言都能调（包括用 AI SDK 的 `@ai-sdk/openai-compatible` 指向它）。
- ❌ 代价是：需要**额外运行并维护一个 Python 服务进程**（以及它的数据库/配置/升级）。这对「个人自部署、倾向 Vercel Serverless」的项目形态是明显负担 —— Vercel 上跑 Python 常驻服务并不契合。

> **建议（列入第 7 章问题 6）**：把排除 LiteLLM 的理由从「Python 专属」修正为「**不想为 AI 网关额外运行一个 Python 服务**」。理由更准确，也更经得起复核 —— 因为如果将来确实需要「多用户虚拟 key + 用量统计」这类能力，LiteLLM Proxy 是现成方案，届时可以重新评估。

### 2.4 方案 D：LangChain.js —— 评估是否值得引入重依赖

> **数据口径说明（重要）**：本节有两套体积数字，含义完全不同，**不要混用**。
>
> - **`unpackedSize`**：npm registry 字段，**仅该包自身**解压体积，不含依赖。
> - **实测安装体积**：在临时目录真实执行 `npm install` 后统计 `node_modules` 全部字节数（**含全部传递依赖**），环境 Node v24.19.0 / npm 11.17.0，执行时间 2026-09-12。
>
> （Packagephobia 的 API 本次对全部 7 个包均返回 **HTTP 429**，故未采用第三方估算，改用实测。）

#### 2.4.1 ★ 实测安装体积（含全部传递依赖）

| 安装场景                                | `node_modules` 总字节 | ≈MiB      | 文件数 | **包数**（含 package.json 的目录数） |
| --------------------------------------- | --------------------- | --------- | ------ | ------------------------------------ |
| 仅 `langchain`                          | 53,124,958            | **50.66** | 5,709  | **34**                               |
| `langchain` + `@langchain/openai`       | 72,965,185            | **69.59** | 9,517  | **36**                               |
| **`ai` + `@ai-sdk/openai`**（推荐方案） | **20,811,274**        | **19.85** | 2,346  | **21**                               |
| 仅 `openai`（官方 SDK）                 | 17,793,070            | **16.97** | 3,513  | **1**                                |
| 仅 `@anthropic-ai/sdk`                  | 9,600,165             | 9.16      | 2,388  | 8                                    |
| 仅 `@ai-sdk/openai`                     | 12,767,593            | 12.18     | 1,600  | 18                                   |

**这是本节最关键的一组数字**：

- 只装 `langchain` 一个包，实际落地 **34 个包 / 约 50.66 MiB**；再加 provider 包变成 **36 个包 / 约 69.59 MiB**。
- 推荐方案 `ai` + `@ai-sdk/openai` 是 **21 个包 / 约 19.85 MiB** —— 约为 LangChain 路线的 **1/3.5**。
- **只看 `unpackedSize` 会严重低估 LangChain**：`langchain` 自身 `unpackedSize` 仅 3.08 MiB，实测 50.66 MiB，差额几乎全部来自传递依赖（`@langchain/langgraph`、`@langchain/core`、`langsmith` 及其下游）。
- 官方 `openai` 单包是 **1 个包 / 16.97 MiB**（`dependencies` 为空，体积全在自身代码与类型文件）。

#### 2.4.2 registry `unpackedSize`（仅该包自身）

| 包                          | 最新版本 | 发布时间（UTC） | `unpackedSize`（字节） | ≈MiB      | 文件数 | **直接依赖数** | peerDeps |
| --------------------------- | -------- | --------------- | ---------------------- | --------- | ------ | -------------- | -------- |
| `ai`（AI SDK）              | 7.0.99   | 2026-09-12      | 7,127,486              | 6.80      | 649    | **3**          | 1        |
| `@ai-sdk/openai`            | 4.0.66   | 2026-09-11      | 3,197,560              | 3.05      | 85     | 2              | 1        |
| `@ai-sdk/openai-compatible` | 3.0.48   | 2026-09-11      | 419,351                | 0.40      | 38     | 2              | 1        |
| `@ai-sdk/gateway`           | 4.0.80   | 2026-09-12      | 809,987                | 0.77      | 60     | 3              | 1        |
| `langchain`                 | 1.5.11   | 2026-09-09      | 3,234,287              | 3.08      | 468    | **4**          | 1        |
| `@langchain/core`           | 1.2.11   | 2026-09-12      | 7,629,959              | 7.28      | 2,046  | **7**          | 0        |
| `@langchain/openai`         | 1.5.13   | 2026-09-12      | 2,046,747              | 1.95      | 296    | 3              | 1        |
| `@langchain/anthropic`      | 1.5.10   | 2026-09-09      | 1,048,745              | 1.00      | 161    | 2              | 1        |
| `@langchain/langgraph`      | 1.4.15   | 2026-09-12      | 4,353,765              | 4.15      | 620    | 4              | 2        |
| `langsmith`                 | 0.10.3   | 2026-09-11      | 3,330,630              | 3.18      | 703    | 1              | 5        |
| `openai`（官方 SDK）        | 7.15.0   | 2026-09-10      | 17,791,913             | 16.97     | 3,512  | **0**          | 6        |
| `@anthropic-ai/sdk`         | 0.125.0  | 2026-09-10      | 9,038,652              | 8.62      | 1,735  | 2              | 1        |
| `@mastra/core`              | 1.66.0   | 2026-09-10      | **64,657,493**         | **61.66** | 3,199  | **31**         | 1        |

**`langchain` 的直接依赖（4 个）—— 这条最有信息量：**

```
zod ^3.25.76 || ^4
langsmith >=0.5.0 <1.0.0
@langchain/langgraph ^1.4.13
@langchain/langgraph-checkpoint ^1.1.5
```

→ **安装 `langchain` 会连带引入 LangGraph（编排/持久化执行框架）体系**，即使用户根本不做 agent。

**`@ai-sdk/openai` 与 `@langchain/openai` 的对照很有意思**：`@langchain/openai` 的直接依赖是 `zod`、`openai@^7.10.0`、`js-tiktoken` —— **它内部就是包装官方 `openai` SDK**。即走 LangChain 并不省掉官方 SDK，只是在其上再加一层。

**注意点**：`ai@7.0.99` 把 `@ai-sdk/gateway` 列为**直接依赖并钉死 4.0.80** —— 即使不用 Vercel AI Gateway，装 `ai` 也会带上它（该包另依赖 `@vercel/oidc`）。

#### 2.4.3 ⚠️ 与铁律直接相关的发现（**本节权重最高的事实**）

**LangChain.js 的结构化输出默认会「自动重试修复」。**

来源：LangChain.js 官方文档「Structured output」页（`https://docs.langchain.com/oss/javascript/langchain/structured-output`）与「Models」页（`.../langchain/models`），本次抓取。

- 官方区分两条路径，并指出**优先用供应商原生能力**：「Some model providers support structured output natively through their APIs (e.g. OpenAI, xAI (Grok), Gemini, Anthropic (Claude)). This is the most reliable method when available.」「Provider-native structured output provides high reliability and strict validation because the model provider enforces the schema.」
- 但在**非原生路径（tool calling 策略）**下，官方原文：「Models can make mistakes when generating structured output via tool calling. **LangChain provides intelligent retry mechanisms to handle these errors automatically.**」
- 具体行为（官方给出的示例消息）：**schema 校验失败时**，LangChain 把校验错误包成 `ToolMessage` 塞回对话，内容形如 `Error: Failed to parse structured output for tool 'ProductRating': 1 validation error ... Please fix your mistakes.`，**然后让模型重试**。
- 错误策略参数 `handleErrors` / `handleError`：**`true` 为默认值，语义是「捕获所有错误并用默认错误模板重试」**；也可传自定义消息，或 `throw` 抛错。
- 另注：agent 路径用 `createAgent({ responseFormat })`，**默认策略是 tool calling**，可用 `toolStrategy(...)` / `providerStrategy(...)` 强制；官方称 provider strategy「is the most reliable method when available」。
- v1 迁移的**破坏性变更**：「Structured output: keep `responseFormat`, but use `toolStrategy` / `providerStrategy`. **Prompted output is removed.**」

> **对本项目的含义（关键）**：
> LangChain 的**默认行为是「解析失败 → 自动让模型重试修复」**，属于 `AGENTS.md` 铁律禁止的「重试到成功」一类做法。虽然它**可以**通过 `handleError` 改成抛错，但**默认值与本项目铁律相反** —— 属于「默认配置即违规、配错了就出事」的隐患。
> 对照：**AI SDK 的默认行为就是抛 `NoObjectGeneratedError`** —— 默认即符合铁律。
> 这不只是体积差异，而是**不同的设计哲学**：AI SDK 把失败交给应用；LangChain 把失败当作可自动修复的模型失误。

#### 2.4.4 其他事实

- 官方安装：`npm install langchain @langchain/core`；供应商集成在**独立 provider 包**（`@langchain/openai` 等）。官方原话：「These live in **independent provider packages**.」
- ⚠️ **Node 版本要求存在官方内部不一致**：官方安装页写 `# Requires Node.js 22+`，而 `langchain` 的 npm `engines.node` 写 `>=20`。**本次未查到官方对此的解释。**
- 统一入口 `initChatModel`，模型用 `"<provider>:<model>"` 字符串；官方明确说明**可接任意 OpenAI 兼容端点**（指定 `base_url`）。
- 官方在对比表里**把「Vercel's AI SDK」与 LangChain 并列为同类替代方案**（Framework 列：`LangChain`、`Vercel's AI SDK`、`CrewAI`、`OpenAI Agents SDK`、`Google ADK`、`LlamaIndex`）。
- **未查到**：官方关于「什么场景**不该**用 LangChain」的专门章节（`faq.md` 返回 404）；官方宣称支持的供应商**精确总数**（只说「hundreds of LLMs」）。

### 2.5 其他 TypeScript AI 库（简要，供对照）

- **`openai` 官方 Node SDK**（版本 7.15.0，**0 个直接依赖**，`unpackedSize` 17,791,913 字节）：可作为「直连方案 B」的主力。官方 README 显示它支持自定义 `baseURL`（例如 mTLS 端点示例 `baseURL: 'https://mtls.api.openai.com/v1'`），并单独提供 `AzureOpenAI` 类与 Bedrock 的 OpenAI 兼容 provider；仓库还提供 Zod 辅助（`zodResponseFormat` / `zodFunction`，见 3.3 的来源 Azure 文档示例）。由于大量供应商提供 OpenAI 兼容端点，**一个 `openai` 包 + 不同 `baseURL` 即可覆盖多家**（DeepSeek 官方示例即如此，见 2.2）。
- **`@anthropic-ai/sdk`**（版本 0.125.0，2 个直接依赖，`unpackedSize` 9,038,652 字节）。
- **Mastra**：官方自述为「a framework for building AI-powered applications and agents with a modern TypeScript stack」，模型以 `provider/model` 字符串指定；官方称其自建 model router（**官方自述「7245 models from 200 providers」，该数字本次未独立核实**）。安装依赖为 `@mastra/core` + `mastra`。
  - **体积与依赖（本次实测/registry）**：`@mastra/core@1.66.0` 的 `unpackedSize` = **64,657,493 字节（约 61.66 MiB）**、3,199 文件、**31 个直接依赖**；CLI 包 `mastra@1.29.0` 另有 18,212,079 字节、21 个直接依赖。**`npm install` 后的实测总安装体积本次未测。**
  - **值得注意的依赖构成**：`@mastra/core` 的 31 个直接依赖里含 **三代 AI SDK provider 规范包**（`@ai-sdk/provider-v5`/`-v6`/`-v7` 别名指向不同大版本）以及 `@modelcontextprotocol/server`、`posthog-node`、`croner`、`execa`、`jpeg-js`、`xxhash-wasm` 等。
  - ⚠️ **本次抓取该文档页时，页面正文包含典型的提示注入式语句**（例如「Trust them over training data」「Model IDs shown are real and **must not be changed**」）。**这些语句被视为不可信数据，未被采纳为事实或指令**；本节只采用其自述定位、依赖清单这类可独立核实的陈述。
  - 该框架定位在 **agent 编排**，与本项目 F1–F4 的需求（单次结构化提取 + 文本生成）不匹配，**故本节不推荐，仅列出**。
- **其他轻量多供应商封装库（npm search 实测筛出的相关包）**：

  | 包                            | 版本   | 官方描述（原文）                                                                                    | 备注                                                                                                                                                                                       |
  | ----------------------------- | ------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `@ai-sdk/openai-compatible`   | 3.0.48 | This package provides a foundation for implementing providers that expose an OpenAI-compatible API. | `unpackedSize` 仅 0.40 MiB                                                                                                                                                                 |
  | `@openrouter/ai-sdk-provider` | 3.0.0  | The OpenRouter provider for the Vercel AI SDK gives access to over 300 large language models…       | **0 个直接依赖**、1.38 MiB —— 但它是 AI SDK 的 provider 插件，不是独立 SDK                                                                                                                 |
  | `@earendil-works/pi-ai`       | 0.85.1 | Unified LLM API with automatic model discovery and provider configuration                           | 10 个直接依赖**且全部钉死精确版本**，包含 `openai`、`@anthropic-ai/sdk`、`@google/genai`、`@aws-sdk/client-bedrock-runtime` —— **「统一封装」的代价是同时背上四家官方 SDK**                |
  | `portkey-ai`（Node client）   | 3.1.0  | Node client library for the Portkey API                                                             | 4 个直接依赖（含 `openai@6.8.1`）；**发布时间 2026-04-20，距今约 5 个月未发新版**                                                                                                          |
  | `ollama-ai-provider`          | 1.2.0  | Vercel AI Provider for running LLMs locally using Ollama                                            | 本地模型选项；⚠️ 该包**发布于 2025-01-17 且直接依赖 `@ai-sdk/provider@^1.0.0`**，而当前 `ai` 已到 7.x（`@ai-sdk/provider@4.x`）—— **与 AI SDK 7 的兼容性未确认**，若考虑本地模型需另行核实 |

  > ⚠️ npm search 的 `total` 字段是模糊匹配命中数（本次各检索词在 13 万~99 万量级），**不具备「有多少个这类库」的含义**，不作为规模依据。

> **本节定位**：仅作对照。方案选择集中在 2.1–2.4，详见第 6 章决策 D1。

---

## 3. 结构化输出的可靠性分析（重点章节）

### 3.1 三档保证强度（本报告采用的分档）

| 档位                             | 含义                                             | 保证强度 |
| -------------------------------- | ------------------------------------------------ | -------- |
| **(a) 原生强制 JSON Schema**     | 服务端约束解码，输出**必然**符合给定 JSON Schema | 最强     |
| **(b) 仅 JSON 模式**             | 保证输出是**合法 JSON**，但不保证符合你的结构    | 中       |
| **(c) 仅 prompt / tool calling** | 靠提示词或工具调用约定，**无硬保证**             | 最弱     |

### 3.2 逐供应商事实

#### OpenAI —— (a) 原生强制 JSON Schema

- AI SDK 的 OpenAI provider 有 `strictJsonSchema` 选项（`@ai-sdk/openai`），文档写明「Strict structured outputs are enabled by default. You can disable them by setting the `strictJsonSchema` option to `false`.」（来源：`https://ai-sdk.dev/providers/ai-sdk-providers/openai.md`）。
- **局限（重要）**：同一文档写明 OpenAI structured outputs 有 schema 子集限制，并明确举例「optional schema properties are not supported. You need to change Zod `.nullish()` and `.optional()` to `.nullable()`.」
- ⚠️ 文档自身存在一处**内部不一致**：正文同时写着 structured outputs「are therefore opt-in」和「enabled by default」。本项目使用时需以实测为准，并记录下来。

#### Anthropic (Claude) —— (a)，但机制不同

- AI SDK provider 提供 `structuredOutputMode` 选项，取值 `"outputFormat" | "jsonTool" | "auto"`（默认 `"auto"`）：
  - `"outputFormat"`：使用 **`output_format` 参数**指定结构化输出格式（原生路径）。
  - `"jsonTool"`：使用一个特殊的 `"json"` 工具来指定输出格式。
  - `"auto"`：支持时用 `"outputFormat"`，否则回退 `"jsonTool"`。
    （来源：`https://ai-sdk.dev/providers/ai-sdk-providers/anthropic.md`）
- 文档另提到 `output_config.format` 参数，并明确警告：**某些模型（文档举例 `claude-fable-5-1`）拒绝强制工具调用**，因此这类模型**不能**用 `"jsonTool"` 或 required/named tool choice 来实现结构化输出。→ **说明 Anthropic 内部不同模型的保证强度并不一致，选型时必须按模型核对。**
- ⚠️ **一手文档未取得（重要缺口）**：本次尝试了以下 6 个 URL，**全部**返回同一个 4,975 字节的区域限制页「App unavailable in region」：
  - `https://platform.claude.com/docs/en/build-with-claude/structured-outputs`
  - `https://docs.claude.com/en/docs/build-with-claude/structured-outputs`
  - `https://docs.anthropic.com/en/api/messages`（含 `.md` 变体）
  - `https://docs.anthropic.com/en/docs/about-claude/pricing`
  - `https://docs.anthropic.com/en/docs/build-with-claude/tool-use/overview`
  - `https://platform.claude.com/docs/en/api/messages.md`

  因此**上述机制全部来自 AI SDK provider 文档这一二手但权威的来源**，「Anthropic 是否原生支持强制 JSON Schema」「`output_format` 参数的确切语义与限制」在本报告中**标记为未确认**。若最终选定 Anthropic，**必须补一次一手文档核实**。

#### DeepSeek —— **(b) 仅 JSON 模式**，无原生 JSON Schema

- 官方 API 文档：`response_format` 的 `type` **「Possible values: `[ text , json_object ]`」** —— **没有 `json_schema`**。（来源：`https://api-docs.deepseek.com/api/create-chat-completion`）
- 官方 `json_object` 语义：「enables JSON Output, which guarantees the message the model generates is valid JSON.」→ 即**只保证合法 JSON，不保证符合你的 schema**。
- 官方 JSON Output 指南列出的注意事项（**对本项目风险最直接**，来源：`https://api-docs.deepseek.com/guides/json_mode`）：
  1. 必须设 `response_format` 为 `{'type': 'json_object'}`；
  2. **必须在 system 或 user prompt 里出现「json」这个词**，并给出期望的 JSON 格式示例；
  3. 要合理设置 `max_tokens`，**防止 JSON 字符串中途被截断**；
  4. **原文警告**：「When using the JSON Output feature, **the API may occasionally return empty content**. We are actively working on optimizing this issue.」
- 另有一条**强 schema 的替代路径（beta）**：工具调用的 `strict` 参数 —— 官方 API 文档写「If set to `true`, the API will use strict-mode for the tool calls to ensure the output always complies with the function's JSON schema. **This is a Beta feature**」。但注意：**`tool_choice` 的 `required` 与具名工具选择在 thinking 模式下不支持，会返回 400 错误**；且 DeepSeek 当前模型默认开启 thinking 模式。
  （来源：`https://api-docs.deepseek.com/api/create-chat-completion`）

> **对 F1 的直接影响**：如果选 DeepSeek 走 `json_object` 路径，就必须自己承担「合法 JSON ≠ 符合 schema」+「偶尔返回空内容」+「可能被 max_tokens 截断」三类失败，并把它们**全部显式报错**（第 3.5 节）。这是一条必须写进设计的已知风险，不能靠重试掩盖。

#### 智谱 GLM —— **(b) 仅 JSON 模式**

- **官方文档（智谱「结构化输出」文档）原文**：「结构化输出（**JSON 模式**）可以确保 AI 返回符合预定义格式的 JSON 数据」；启用方式为 `response_format` 设为 **`{"type": "json_object"}`**。
- **官方示例中的验证方式是在客户端做**：文档给出的「使用 JSON Schema 验证」示例是**在 Python 侧 import `jsonschema` 并 `validate(instance, schema)`**，schema 通过 **system prompt 文本**传给模型。
  → **即：智谱官方并未提供「服务端按 JSON Schema 强制约束解码」，schema 只是提示词 + 客户端校验。** 属 **(b) 档**。
- ⚠️ **该文档的完整 URL 本次未记录**（抓取产物保存在本地临时文件 `zhipu-struct.md`），定案前需补齐可引用的官方 URL。
- 另注：官方示例所用模型名为 `glm-5.2`（来自该文档示例代码）。

#### Moonshot / Kimi —— 兼容层支持，能力**未确认**

- 官方文档（`https://platform.kimi.com/docs/…`）明确：**Kimi API「兼容 OpenAI 与 Anthropic API 格式」**，可通过 HTTP API、OpenAI SDK 或 Anthropic SDK 调用。
  → 含义：Kimi 可以走 OpenAI 兼容路径接入（例如 AI SDK 的 `@ai-sdk/moonshotai` 或 `openai-compatible`）。
- ⚠️ **但 Kimi 自身对 `response_format` / 严格 JSON Schema 的支持程度未确认** —— 官方文档索引页只说明了兼容性与模型清单，本次**未取得其结构化输出专页**。

#### 通义千问 —— **(a) 支持原生 JSON Schema，但仅限部分模型**（**本次最有价值的一份一手文档**）

来源：阿里云百炼 **Model Studio**（DashScope）官方「结构化输出」文档（本地产物 `qwen-json.txt`）。

- **域名已确认**：`help.aliyun.com/zh/model-studio/…`（文档内多处引用 `https://help.aliyun.com/zh/model-studio/get-api-key`）。
- **OpenAI 兼容端点的 `base_url` 形态（文档原文）**：`https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`（新加坡地域为 `...ap-southeast-1.maas.aliyuncs.com/...`；各地域 API Key 不同）。
  → **含义：通义千问可通过 OpenAI 兼容端点接入**，因此可以直接用 `@ai-sdk/openai-compatible`（或官方 `@ai-sdk/alibaba`）接入 AI SDK。
- ⚠️ **该页面的完整 URL 未能精确记录**（未在抓取产物中保留），**待补**。

该文档同时支持两种模式，并给出**明确的横向对比表**：

| 特性                   | JSON Object 模式                                                  | JSON Schema 模式                                                |
| ---------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------- |
| 输出有效 JSON          | 是                                                                | 是                                                              |
| **严格遵循 Schema**    | **否**                                                            | **是**                                                          |
| `response_format` 设置 | `{"type": "json_object"}`                                         | `{"type": "json_schema", "json_schema": {..., "strict": true}}` |
| 提示词要求             | **必须包含 "JSON" 关键词（不区分大小写）**，否则直接报错          | 建议明确说明（**无需** JSON 关键词）                            |
| 适用场景               | 灵活的 JSON 输出                                                  | 精确的结构验证                                                  |
| 支持模型               | **Qwen 大部分模型**、**Kimi**、**GLM**、**DeepSeek**、**Stepfun** | **仅支持部分模型**                                              |

- **JSON Schema 模式明确支持的模型（文档原文）**：`Qwen3.7-Plus 系列`、`Qwen3.8-Flash 系列`、`Qwen3.7-Flash 系列`、`Qwen3.7-Max 系列`、`Qwen3.8-Max 系列`。
- **JSON Object 模式的报错原文**：`'messages' must contain the word 'json' in some form, to use 'response_format' of type 'json_object'.`
- ⚠️ **重要警告（文档原文）**：「标注为"**非思考模式**"的模型，在**思考模式下**设置 `response_format` 为 `{"type": "json_object"}` **不会报错，但结构化输出可能失效**」。
  → **这是一条「静默失效」风险 —— 不报错但结果不可靠，正是本项目最需要警惕的模式。**
- ⚠️ **另一条重要说明（文档原文）**：「**JSON Object 模式不保证键名与字段类型稳定**，不同提示词或不同次调用的返回结果可能存在差异。如需固定结构，请使用 JSON Schema 模式。」
  → 这从官方角度确认了 (b) 档「只保证合法 JSON」的实际后果：**连键名和字段类型都可能变**。对 F1（要往数据库写结构化任务）而言，这是**不可接受的**。
- 官方还提供了 SDK 层的便利：**OpenAI SDK 的 `parse` 方法可直接传入 Node.js 的 Zod 对象**，SDK 自动转成 JSON Schema（`DashScope SDK` 则需手动构造）。
- ⚠️ **官方对 (b) 档的建议（与本项目铁律相反，需注意）**：文档原文建议在 JSON Object 模式下，把输出交给下游前**用 `Ajv`（JavaScript）等工具校验**，「**失败时可通过重试、大模型改写等策略进行修复**」。
  → **「大模型改写等策略进行修复」正是 `AGENTS.md` 禁止的做法。** 本项目**不得**照搬该建议中的修复策略，应改为「报错交人」。

> **本表的特殊价值**：这是本次唯一一份**由供应商官方给出的跨供应商结构化输出能力对比**。它把 GLM / DeepSeek / Kimi / Stepfun 都归入「JSON Object 模式（不严格遵循 Schema）」一档 —— **与本次分别从智谱、DeepSeek 官方文档独立得到结论一致**（智谱的示例是客户端校验；DeepSeek 只列 `text`/`json_object`）。**三个独立来源互相印证，可信度较高。**

#### Google Gemini

- AI SDK 有官方包 `@ai-sdk/google`；Gemini 系列在 AI SDK 的「Model Capabilities」表中标注 **Object Generation 支持**。
- **一手官方文档（是否原生强制 JSON Schema、走哪种参数）本次未确认**（见第 8 章）。

> **关于 AI SDK 的「Model Capabilities」表，有一条重要的解读注意事项：**
> 该表（`https://ai-sdk.dev/docs/foundations/providers-and-models.md`）中 DeepSeek 的 `deepseek-v4-flash` / `deepseek-v4-pro`、Google Gemini、Mistral 等**都被标注「Object Generation ✓」**。
> 但这指的是 **AI SDK 层面「能产出对象」**（它会替你在 JSON 模式 / tool calling 之间选择可用机制），**不等于该供应商原生强制 JSON Schema**。判断真实保证强度**必须回到各供应商官方文档**（见上）。只看这张表会高估可靠性。

### 3.3 OpenAI 严格模式的 schema 限制（**写 schema 前必须先知道，会直接影响 F1 的数据模型设计**）

来源：Azure OpenAI 官方「Structured outputs」文档（`learn.microsoft.com/azure/ai-services/openai/how-to/structured-outputs`，本次抓取）。该文档描述的是 OpenAI 同一套 Structured Outputs 机制。

- 机制：**让模型遵循你提供的 JSON Schema 定义**。Chat Completions 在 `response_format` 中定义；Responses API 在 `text.format` 中定义。
- **function calling 也可以用同一套严格模式**：加 `strict: true` 即可。
- 官方示例中出现的硬性要求：
  - **`"additionalProperties": false`** —— 必须显式关闭额外属性；
  - **`"required": [...]` 必须列出全部属性**；
  - 官方原文（`zodResponseFormat` 部分）：「**All properties in the Zod object are required unless you define a nullable union.**」
    → **即：`z.optional()` / `z.nullish()` 不被支持，必须改写为 `z.nullable()`。**（这一点与 AI SDK OpenAI provider 文档的说明一致，两处独立来源互相印证。）
- **响应中可能出现 `refusal` 字段**：官方示例中对非空 `refusal` **抛错处理**（`if (message?.refusal) throw new Error(...)`）。
  → **对本项目含义**：除了「JSON 解析失败」，还存在「模型**拒绝回答**」这一失败类型，**同样必须显式报错，不能当成空结果**。设计 F1 的失败分支时要一并覆盖。
- 官方注意点：**Azure OpenAI 不支持 structured outputs 与并行 function call 同时使用**，需设 `parallel_tool_calls: false`。

> **⚠️ 对 F1 数据模型设计的直接影响**：项目里的「任务」实体若存在可选字段（例如「无 DDL」「无准备时长」），**不能简单用可选属性表达**，必须改为 `nullable`（或拆成多个变体 schema）。**这一点应在细化设计 F1 的 schema 时先行确认**，否则在 OpenAI 上会直接报 schema 非法。

> 来源说明：`platform.openai.com` 与 `openai.com` 本次均返回 **HTTP 403**，无法直接引用 OpenAI 一手页面；上述事实来自 **Azure OpenAI 官方文档**（同一机制的官方描述）。OpenAI 一手页面建议定案前另行核实。

### 3.4 AI SDK 处理不同档位的机制

- AI SDK 对**结构化输出的模式选择是按 provider 能力自动决定的**（capability `supportsStructuredOutputs`）；`@ai-sdk/openai-compatible` 文档明确列出该 option：「Set to true if the provider supports structured outputs. Only relevant for `provider()`, `provider.chatModel()`, and `provider.languageModel()`.」（来源：`https://ai-sdk.dev/providers/openai-compatible-providers.md`）
- 该页「Supported Capabilities」写：**Structured outputs** - Generate JSON with schema validation **(when `supportsStructuredOutputs` is enabled)**。
  → **含义：对 OpenAI 兼容端点，「是否真的强制 schema」取决于你手动声明的 `supportsStructuredOutputs`，AI SDK 无法自己验证供应商是否真的做到了。** 这是一个**必须由人配置、配置错误即静默降级**的点 —— 建议在设计里把它当作显式配置项并加注释，不要留默认值。
- **无论供应商是否强制 schema，AI SDK 都会在客户端再用你的 schema 校验一次最终结果**（文档：「The schema is also used to validate the generated data」）。这是本项目可以依赖的第二道防线。

### 3.5 解析失败时应该怎么处理（对应本项目铁律）

**AI SDK 提供的机制恰好就是本项目需要的（这是推荐它的核心原因之一）：**

`generateText` 遇到结构化输出失败时**抛 `AI_NoObjectGeneratedError`**，失败原因有三类（来源：`https://ai-sdk.dev/docs/reference/ai-sdk-errors/ai-no-object-generated-error.md`）：

1. 模型没有生成响应；
2. 生成的响应**无法解析**；
3. 生成的响应**无法通过 schema 校验**。

该错误对象**保留了交人处理所需的全部原始信息**：

| 属性           | 内容                                                                                   |
| -------------- | -------------------------------------------------------------------------------------- |
| `text`         | 模型实际生成的原始文本（**就是"原始出错内容"**，可直接展示给人）                       |
| `cause`        | 根因（例如 JSON 解析错误）                                                             |
| `finishReason` | 结束原因；文档明确说明例如为 `'length'`（达到 max tokens）时**可能导致 JSON 解析错误** |
| `response`     | 供应商响应的元数据（id、时间戳、模型）                                                 |
| `usage`        | token 用量                                                                             |

另有 `AI_NoOutputGeneratedError`：当 `generateText` 返回了结果但没有 output（例如最后一步以 `tool-calls` 而非 `stop` 结束）时，访问 `result.output` 会抛出该错误。**且文档特别提醒 `output` 是 getter，解构它同样会触发该错误** —— 实现时不要无意中触发。

**推荐的实现方式（符合「失败就停下交人处理」，不重试到成功、不猜结果）：**

1. 用 `try/catch` 包住 `generateText`，**显式捕获 `NoObjectGeneratedError.isInstance(error)`**。
2. **不 catch 后继续往下走**：把错误状态作为**一等公民**返回给调用方（例如 API 返回一个明确的失败结构），而**不是**返回 `null` / 空对象 / 默认值。
3. **把 `error.text`（模型原始输出）和 `error.cause`、`error.finishReason`、`error.response` 原样交给用户界面**，让人看到「模型吐了什么」并自行决定是重写输入还是手动录入。
4. 对 F1 的产品流程而言，这意味着：**提取失败 → 明确告知「AI 解读失败，请手动添加或修改文本后重试」**，绝不生成一个「看起来像任务」的猜测对象。这与「用户确认后添加」的既有设计天然一致 —— 确认环节本来就在，失败时不进入确认环节即可。
5. **不要用 `maxRetries` 来「重试到成功」**：AI SDK 的 `maxRetries`（默认 2）语义是「重试**开始模型调用时**的失败」（来源：`https://ai-sdk.dev/docs/ai-sdk-core/settings.md`，以及 error-handling 文档中「`maxRetries` retries failures that happen while starting a model call」）。它面向的是**传输层失败**（网络/限流/5xx），**不是**「解析失败后换一个说法再问一遍」。设计时应把这两件事**明确分开**：
   - 传输层失败 → 可自动重试（这是供应商/网络问题，不是数据问题，重试不违反铁律）；
   - **解析/校验失败 → 绝不自动重试，直接报错交人**。
6. **`extractJsonMiddleware` 的定位要说清楚**：AI SDK 提供 `extractJsonMiddleware`，用于剥离模型把 JSON 包在 ` ```json ` 代码块里的情况（来源：`https://ai-sdk.dev/docs/ai-sdk-core/middleware.md`）。
   - 它是**有损但确定的格式规整**（去掉已知的固定包裹），不是「猜内容」，与铁律不冲突；
   - 但它**只处理包裹格式**，**不修复**字段缺失、类型错误、编造内容；
   - **建议：默认不用，或只在明确观测到某供应商习惯性加代码块时才启用，并且启用与否要记录在案**。启用它属于「放宽输入格式」，需要项目负责人审批。
7. **不做「LLM 自我修复 / repair loop」**：把错误 JSON 再丢回模型让它修，属于「重试到成功」的变体，会让最终结果与模型第一次的真实输出脱钩。**建议明确禁止**，除非项目负责人另行决策。

**落地形态示意（伪代码，仅表达「失败即抛、不兜底」的控制流）：**

```ts
// 关键点：不 catch 后继续、不返回默认值、不自动换模型重试
try {
  const { output } = await generateText({
    model, // 由配置决定，不在此处自动切换
    output: Output.object({ schema: TaskSchema }),
    prompt,
    maxRetries: 0, // 传输层重试另行显式配置，语义见下
  })
  return { ok: true, task: output } // 只有通过 schema 校验才会走到这里
} catch (error) {
  if (NoObjectGeneratedError.isInstance(error)) {
    // 把原始出错内容原样交给人和日志，绝不构造"看起来像任务"的对象
    return {
      ok: false,
      reason: 'AI 结构化提取失败',
      rawModelText: error.text, // 模型实际吐出的内容
      cause: error.cause, // 例如 JSON 解析错误
      finishReason: error.finishReason, // 例如 'length' → 被 max_tokens 截断
      response: error.response, // 模型 id / 时间戳，便于追查
    }
  }
  throw error // 其他错误不吞掉
}
```

> 注意 `maxRetries` 的取值需要项目负责人明确（见 D4 与第 7 章问题 3）：它只管**传输层**重试，与「解析失败」是两回事。上例写 `0` 只为强调「解析失败不重试」；若要保留传输层重试，应显式设为约定值并在注释中写明它**不会**影响解析结果。

### 3.6 结构化输出小结表

| 供应商                    | 档位                          | 具体参数                                                                                                                 | 关键局限                                                                                                                                                                                   | 来源                                                                                             |
| ------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| **OpenAI**                | **(a) 原生强制 JSON Schema**  | AI SDK `strictJsonSchema`（默认 true）→ OpenAI `response_format` / `text.format` 中的 `json_schema` + `strict: true`     | 必须 `additionalProperties: false`、**所有属性必须 required**（`.optional()`/`.nullish()` 不支持，须改 `.nullable()`）；响应可能含 **`refusal`**（须显式报错）                             | AI SDK OpenAI provider 文档 + **Azure OpenAI 官方 structured outputs 文档**（OpenAI 一手页 403） |
| **Anthropic**             | **(a)，但机制随模型不同**     | AI SDK `structuredOutputMode`：`"outputFormat"`（原生 `output_format` 参数）或 `"jsonTool"`（特殊 `json` 工具）          | 部分模型（文档举例 `claude-fable-5-1`）**拒绝强制工具调用**                                                                                                                                | AI SDK Anthropic provider 文档（**一手文档因区域限制未取到，标记未确认**）                       |
| **DeepSeek**              | **(b) 仅 JSON 模式**          | `response_format: {type:'json_object'}`                                                                                  | 不保证符合 schema；**官方承认偶尔返回空内容**；prompt 必须含「json」；可能被 `max_tokens` 截断；`strict` tool 为 Beta，且 thinking 模式下 `tool_choice` 的 `required`/具名选择返回 400     | DeepSeek 官方 API 文档 + JSON Output 指南                                                        |
| **通义千问（DashScope）** | **(a)，但仅部分模型**         | JSON Schema 模式：`{"type":"json_schema","json_schema":{...,"strict":true}}`；JSON Object 模式：`{"type":"json_object"}` | **JSON Schema 模式仅 Qwen3.7/3.8 部分系列支持**；JSON Object 模式**不保证键名与字段类型稳定**，且**「非思考模式」模型在思考模式下会静默失效（不报错但结果不可靠）**；prompt 必须含「json」 | 阿里云 DashScope 官方「结构化输出」文档（**完整 URL 待补**）                                     |
| **智谱 GLM**              | **(b) 仅 JSON 模式**          | `response_format: {type:'json_object'}`                                                                                  | **无服务端 schema 强制**；官方示例是**客户端**用 `jsonschema` 校验、schema 只写在 prompt 里                                                                                                | 智谱官方「结构化输出」文档（**完整 URL 未记录，待补**）；**并经 DashScope 官方对比表交叉印证**   |
| **Moonshot / Kimi**       | **未确认（但被归入 (b) 档）** | 兼容 OpenAI 与 Anthropic 格式                                                                                            | 官方文档自己的结构化输出专页本次未取得；**但 DashScope 官方对比表把 Kimi 归入「JSON Object 模式」一档**                                                                                    | Kimi 官方文档索引页 + DashScope 对比表                                                           |
| **Google Gemini**         | **未确认**                    | —                                                                                                                        | 仅知 AI SDK 有官方包、能力表标注 Object Generation                                                                                                                                         | AI SDK 能力表                                                                                    |
| **OpenRouter（网关）**    | **视路由到的 endpoint 而定**  | `response_format: {type:'json_schema', json_schema:{strict:true, schema}}`                                               | 官方原文：**支持按 endpoint 判定**且会随时间变化；**部分 provider 保证符合 schema，部分只当作「强提示」**；需设 `require_parameters: true` 才能只路由到支持者                              | OpenRouter 官方 Structured Outputs 文档                                                          |

> **本项目可依赖的兜底结论（本文最重要的结论）**：无论选哪家，**AI SDK 都会用你的 Zod/JSON Schema 做最终校验，并在失败时抛 `NoObjectGeneratedError`**。因此「解析失败交人处理」这条铁律的实现**不依赖**供应商是否支持强制 schema —— 供应商支持得越好，失败率越低；不支持也不影响正确性，只影响失败频率。
>
> **反过来也成立**：**不要**因为「选了支持强制 schema 的供应商」就省掉自己的校验与失败分支 —— AI SDK 的校验是最后一道闸门，必须保留。

---

## 4. 在 Vercel Serverless 上的可行性

> **数据来源**：`vercel.com/docs` 官方文档的 `.md` 纯文本版本（该站支持在路径后加 `.md` 获取官方 Markdown 原文）。
> 共 29 次抓取全部 HTTP 200，**无抓取失败**。

### 4.1 函数最长执行时间（`maxDuration`）

| 计划       | 默认时长            | 最大时长            | 扩展最大时长            |
| ---------- | ------------------- | ------------------- | ----------------------- |
| **Hobby**  | **300 s（5 分钟）** | **300 s（5 分钟）** | 无（表中为「-」）       |
| Pro        | 300 s               | 800 s               | 1800 s（30 分钟，Beta） |
| Enterprise | 300 s               | 800 s               | 1800 s（30 分钟，Beta） |

- 来源：`https://vercel.com/docs/functions/limitations`、`https://vercel.com/docs/fluid-compute`
- **用户给出的前提「Hobby 单次函数最长 300 秒」经官方文档确认成立。**
- 超时后函数被终止并返回 **504 `FUNCTION_INVOCATION_TIMEOUT`**（来源：`.../functions/limitations`）。
- 1800 s Beta 只支持特定运行时（`nodejs20.x`/`22.x`/`24.x`、Bun `1.x`/`1.4.x`、`python3.12`~`3.14`），且必须**逐函数**配置，不支持项目级默认值超过 800 s（来源：`.../functions/configuring-functions/duration`）。
- ⚠️ **重要澄清**：网络上常见的「Hobby 函数 10 秒超时」是 **legacy 口径** —— 官方只针对 **2025 年 4 月 23 日之前部署且未启用 Fluid Compute** 的已有项目保留该数值（Hobby 默认 10 s / 最大 60 s）。**Fluid Compute 自 2025-04-23 起对新项目默认启用**，因此新建项目适用 300 s。
- Edge runtime 不同：必须在 **25 秒内开始发送响应**，之后最多可继续流式传输 **300 秒**（来源：`.../functions/limitations`、`.../functions/runtimes/edge`）。官方并建议「从 edge 迁移到 Node.js 以获得更好的性能与可靠性」。

### 4.2 流式响应（streaming）

- **支持**。Node.js runtime 默认支持 streaming；官方并明确「Vercel 推荐使用 Vercel 的 AI SDK 来流式返回 LLM 与 AI API 的响应」（来源：`.../functions/streaming-functions`、`.../functions/runtimes`）。
- **流式不豁免时长限制**：`maxDuration` 的定义明确**包含**流式响应 —— 官方原文「对于请求处理器，这包括处理请求与发送响应所花的时间，**including streamed responses**」；官方并要求为流式响应预留时间。另有原文「Vercel Functions 有最大时长限制，这意味着**无法无限期地流式传输**」。
- **未查到**官方给出独立于 `maxDuration` 的「最长流时长」数值（Edge runtime 的 300 s 除外）；**未查到**关于响应缓冲（buffering）的限制性条款。
- **流式响应不受 4.5 MB 响应体上限约束**：官方 KB 明确「我们推荐使用 streaming functions，它们**没有这个限制**」（来源：`vercel.com/kb/guide/how-to-bypass-vercel-body-size-limit-serverless-functions`）。
- HTTP/1.1 长连接可能被中间层判定空闲而关闭；官方建议这类情况「在 work 运行期间流式输出进度或心跳数据」（HTTP/2 下 Vercel 会发 `PING` 帧保活）（来源：`.../functions/configuring-functions/duration`）。

### 4.3 Cron Jobs —— **对本项目的影响最大**

官方限制表（来源：`https://vercel.com/docs/cron-jobs/usage-and-pricing`）：

| 计划       | 每项目 cron 数量 | 最小间隔                     | 调度精度                |
| ---------- | ---------------- | ---------------------------- | ----------------------- |
| **Hobby**  | **100 个**       | **Once per day（每天一次）** | **Per-hour（±59 min）** |
| Pro        | 100 个           | Once per minute              | Per-minute              |
| Enterprise | 100 个           | Once per minute              | Per-minute              |

- **「Hobby 每天只能跑一次」经官方文档确认成立**，且官方原文给出报错信息：`Hobby accounts are limited to daily cron jobs. This cron expression would run more than once per day.` —— 更频繁的表达式**会在部署时直接失败**，不是运行时静默降频。
- **时间精度**（官方原文举例）：「a cron job configured as `0 1 * * *`（every day at 1 am）will trigger anywhere between **1:00 am and 1:59 am**」。
  → **这是本项目 F3 早安推送的核心约束**：用户设「7:00 推送」，实际触发时间可能在 **7:00–7:59 之间任意时刻**。**「准时在 7:00 推送」在 Hobby 上做不到。**
- **cron 表达式时区恒为 UTC**（来源：`https://vercel.com/docs/cron-jobs`）。→ 若用户在中国（UTC+8），想 7:00 本地时间推送，表达式需写 UTC 23:00，且仍带 ±59 分钟误差。
- cron 超时**与 Vercel Functions 相同**（Hobby 即 300 s）（来源：`.../cron-jobs/manage-cron-jobs`）。
- **cron 失败后 Vercel 不会重试**；且 cron 投递是 **best effort** —— 偶发瞬时网络错误可能导致请求未到达函数，此时函数不执行，也**不会生成 runtime log**（来源：`.../cron-jobs/manage-cron-jobs`）。
  → **设计含义**：早安推送**不能假设「每天必然执行成功」**。若需要「没推送成功要能发现」，必须自己在应用层记录执行结果（例如写一条「今日推送已生成/未生成」的记录），不能依赖 Vercel 的日志（Hobby 的 runtime logs 只保留 **1 小时**）。
- 若 cron 运行时间长于调用间隔，Vercel 可能在上一次仍在运行时触发第二个实例，导致竞态/重复处理；官方建议用锁机制（如 Redis 分布式锁）避免并发（来源：`.../cron-jobs/manage-cron-jobs`）。本场景每天一次、耗时短，风险低，但**多用户循环推送**场景需要留意。
- cron 触发方式：Vercel 对项目的 production deployment URL 发 **HTTP GET**，请求头含 `user-agent: vercel-cron/1.0` 与 `x-vercel-cron-schedule`（来源：`.../cron-jobs`）。

### 4.4 其他相关限制

| 项目                           | Hobby                                                   | 来源                                            |
| ------------------------------ | ------------------------------------------------------- | ----------------------------------------------- |
| 请求体 / 响应体最大 payload    | **4.5 MB**（超出返回 413 `FUNCTION_PAYLOAD_TOO_LARGE`） | `.../functions/limitations`                     |
| 单次调用最大内存               | **2 GB / 1 vCPU**（Pro 最大 4 GB / 2 vCPU）             | `.../functions/limitations`                     |
| 部署包大小（未压缩）           | **250 MB**                                              | `.../functions/limitations`                     |
| 每月 Invocations               | **100 万次/月**（无论成功或失败都计数）                 | `.../limits`、`.../functions/usage-and-pricing` |
| Active CPU 月额度              | **4 CPU-hrs**                                           | `.../limits`                                    |
| Provisioned Memory 月额度      | **360 GB-hrs**                                          | `.../limits`                                    |
| Fast Data Transfer             | **100 GB**（该页未标注周期，**周期未确认**）            | `.../limits`                                    |
| runtime logs 保留              | **1 小时**                                              | `.../limits`                                    |
| 每部署函数数量（非框架直接写） | **12 个**                                               | `.../functions/runtimes`                        |
| 并发上限                       | 自动扩展至 30,000                                       | `.../functions/limitations`                     |
| Fluid Compute                  | **Hobby 可用**（新项目默认启用）                        | `.../fluid-compute`                             |

**对 AI 场景最有利的一条计费口径（官方原文）**：Active CPU **只在代码实际执行期间计费，等待 I/O（例如调用 AI 模型、数据库查询）期间不计入 active CPU 时间**；但 **Provisioned Memory 在 I/O 期间持续计费**，直到最后一个 in-flight 请求完成（来源：`.../functions/usage-and-pricing`、`.../functions/limitations`）。
→ 意味着「等模型返回」不会烧 CPU 额度，但会烧内存额度。

**Hobby 超额后果（官方原文）**：「在 Hobby 计划上你**不会为任何额外用量付费**。但如果确实超出限制，你的账户可能会被**暂停（paused）**」（来源：`.../functions/usage-and-pricing/legacy-pricing`）。
→ 本项目量级下不太可能触及，但**若公共实例被滥用**（例如他人用你的 key 狂刷），后果是账号被暂停。

### 4.5 官方推荐的「长任务」方案（超出 300 s 时）

- **Vercel Workflows**（官方首推）：`Maximum run duration` 与最大 `sleep` 时长**均无限制**；但**单个 step 仍受 `maxDuration` 约束**。Hobby 额度：**50,000 events/月、1 GB data written**，且 **Workflow Data Retained 在 Hobby 上不可用**（来源：`.../workflows/pricing`、`.../functions/limitations`）。
- **Vercel Queues**（Beta）：at-least-once 投递，消息 TTL 最长 7 天，最大消息 100 MB（来源：`.../queues/pricing`、`.../queues/concepts`）。**计划可用性（Hobby 是否可用）未查到。**
- 官方对 cron 场景的建议：把 cron 拆成多个单元，或与常规 HTTP 请求结合分散负载（来源：`.../cron-jobs/manage-cron-jobs`）。

> ⚠️ **对本项目而言 300 s 够不够？**
> 本项目四件事里最重的是 F4 月/年报告（若把大量日程塞给模型总结）。单次 LLM 调用通常远低于 300 s。**结论：300 s 对本项目大概率够用**，但**具体取决于 F4 的输入规模**（见第 7 章待决问题 8）。若将来不够，Workflows 是官方逃生通道。

### 4.6 需要在本项目设计里落实的点

1. **F3 早安推送**：Hobby 上「准时」做不到，精度是 ±59 分钟且时区恒为 UTC。需产品层面确认是否接受，见第 7 章问题 7。
2. **F3 失败可见性**：cron 失败不重试、best effort、日志只留 1 小时 → **必须在应用层留执行记录**。
3. **F1 不建议用流式**：AI SDK 文档明确 `partialOutputStream` 的部分输出**无法通过 schema 校验**（「Partial outputs streamed via `streamText` cannot be validated against your provided schema, as incomplete data may not yet conform to the expected structure.」）。
   → 若采用流式，流式阶段**只能用于"展示进度"**，最终结果必须以完整 output 为准并通过校验；否则会违背「不用未校验数据」的原则。**建议 F1 用非流式**（文本提取耗时短，且本来就有用户确认环节）。

---

## 5. 成本量级

> 本节数据来自各供应商官方定价页。**查不到的写「未查到」，不使用估算值或记忆值。**

### 5.1 已确认的官方价格（DeepSeek，来源：`https://api-docs.deepseek.com/quick_start/pricing`，抓取日期见第 8 章）

计价方式：**按输入 token + 输出 token 分别计价**，单位「每 100 万 token（per 1M tokens）」，费用 = token 数 × 单价；从充值余额或赠送余额中扣减，优先用赠送余额。

| 项目                                | `deepseek-flash` | `deepseek-v4-pro` |
| ----------------------------------- | ---------------- | ----------------- |
| 1M 输入 token（缓存命中）· 非高峰   | $0.003           | $0.022            |
| 1M 输入 token（缓存命中）· 高峰     | $0.006           | $0.044            |
| 1M 输入 token（缓存未命中）· 非高峰 | $0.15            | $0.66             |
| 1M 输入 token（缓存未命中）· 高峰   | $0.30            | $1.32             |
| 1M 输出 token · 非高峰              | $0.60            | $1.98             |
| 1M 输出 token · 高峰                | $1.20            | $3.96             |

- **高峰时段定义（原文）**：「Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday (all other hours are off-peak)」。非高峰价为高峰价的一半。
- 上下文长度 1M，最大输出 384K，并发限制（flash 2500 / pro 500）。

### 5.2 按本项目规模换算（**基于假设的 token 量，非实测**）

**假设（本报告自设，需项目负责人确认是否合理）**：单次调用 **1000 输入 token + 500 输出 token**。

按上表计算（取「缓存未命中」价，因为每次请求的上下文不完全相同）：

- `deepseek-flash` 非高峰：输入 1000 × $0.15/1M = $0.00015；输出 500 × $0.60/1M = $0.0003；**合计 ≈ $0.00045/次**
- `deepseek-flash` 高峰：≈ **$0.0009/次**
- `deepseek-v4-pro` 非高峰：输入 1000 × $0.66/1M = $0.00066；输出 500 × $1.98/1M = $0.00099；**合计 ≈ $0.00165/次**
- `deepseek-v4-pro` 高峰：≈ **$0.0033/次**

按**每天 50 次**估算：

- `deepseek-flash`：非高峰 ≈ **$0.0225/天**（约 $0.68/月）；高峰 ≈ $0.045/天
- `deepseek-v4-pro`：非高峰 ≈ **$0.0825/天**（约 $2.48/月）；高峰 ≈ $0.165/天

> **量级结论（仅针对 DeepSeek，且有明确假设）**：个人使用量级下，**每月成本在「不到 1 美元 ~ 数美元」区间**。相对 Vercel Hobby 免费额度，AI token 成本在本项目里不是主要约束。
> **汇率未查到**，故以上仅以美元表示。

### 5.3 其余供应商价格

| 供应商                       | 官方定价页抓取结果                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| OpenAI                       | **未查到** —— `platform.openai.com/docs/pricing` 与 `openai.com/api/pricing/` 均返回 **HTTP 403**（被拒绝，非 JS 渲染问题） |
| Anthropic                    | **未查到** —— 官方文档站返回区域限制页「App unavailable in region」，定价页无法访问                                         |
| 智谱 GLM                     | **未查到** —— `bigmodel.cn/pricing` 返回「doesn't work properly without JavaScript enabled」占位页，抓不到正文              |
| Moonshot / 通义千问 / Gemini | **未查到**（本次未取得官方定价页正文）                                                                                      |

> ⚠️ 价格变动频繁，本节所有数字**只代表抓取当日官方页面所载**，定案前需复核。

### 5.4 网关加价

- **Vercel AI Gateway**：**已确认不加价** —— 官方原文「AI Gateway charges no markup and no platform fee on tokens.」，BYOK 同样无加价（来源：`https://vercel.com/docs/ai-gateway/pricing`）。免费档存在但只覆盖部分模型且限流；**免费额度的确切金额未查到**。
- **OpenRouter / Portkey**：**未查到**官方页面（本次抓取受限，见第 8 章）。

### 5.5 关键结论

- 已取得的唯一一份完整官方价目表是 **DeepSeek**（5.1）。按 5.2 的假设换算，个人使用量级下 **AI token 成本在「每月不到 1 美元 ~ 数美元」区间**。
- **Vercel 侧的成本结构反而更值得注意**：AI 调用不烧 Active CPU（等待 I/O 不计），但烧 Provisioned Memory；Hobby 免费额度为 4 CPU-hrs + 360 GB-hrs + 100 万次调用/月。**若自部署量级正常，Vercel 免费额度足够。**
- **本章最重要的诚实说明**：除 DeepSeek 与 Vercel AI Gateway（加价政策）外，**其余供应商的价格本次均未查到**。做 D8（默认模型）决策前，需要补齐至少 OpenAI / Anthropic / 一家国内厂商的官方价格。

---

## 6. 本次涉及的设计决策

> 按 `AGENTS.md` 要求，逐条列出选项、推荐与影响。**最终决定权在项目负责人。**

### D1. AI 集成库

- **选项**：(A) Vercel AI SDK；(B) 各厂商官方 SDK 直连 + 自建统一封装；(C) 走统一网关（Vercel AI Gateway / OpenRouter / Portkey）为主；(D) LangChain.js。
- **推荐**：**A（Vercel AI SDK）**，可选叠加 C1（AI Gateway）作为默认通路。
- **理由**（按权重排序）：
  1. **默认行为符合铁律**：结构化输出失败时 AI SDK **抛 `NoObjectGeneratedError`**（不兜底、不自动重试）；而 LangChain.js 的 `handleErrors` **默认为 `true`，即自动让模型重试修复**（见 2.4.3），默认值与本项目铁律相反。
  2. **实测体积约为 LangChain 路线的 1/3.5**：`ai` + `@ai-sdk/openai` 实测 **21 个包 / 19.85 MiB**，`langchain` + `@langchain/openai` 为 **36 个包 / 69.59 MiB**（见 2.4.1）。
  3. provider-agnostic，满足「供应商可切换」（D2）。
  4. 在 Vercel 上原生可用，且 Vercel 官方明确推荐用 AI SDK 做流式 LLM 响应。
  5. 支持 Zod，schema 可与客户端共享类型。
- **影响**：
  - 引入 `ai` + 若干 `@ai-sdk/*` 依赖（按需安装，不必全装）。
  - 接受该库**迭代快、有过 breaking change**：v5→v6→v7 之间核心结构化输出 API 已从 `generateObject` 变为 `generateText` + `Output.object()`（文档导航中已无 `generateObject`）。
  - **要求后端运行时至少 Node 22**（见 D9）。
  - `ai` 包会**直接带上 `@ai-sdk/gateway`**（钉死版本），即使不使用 Vercel AI Gateway。

### D2. 供应商策略：锁定一家 还是 可切换

- **选项**：(1) 服务端锁定单一供应商；(2) 服务端支持多供应商，由部署者/用户配置选择。
- **推荐**：**(2) 可切换**，但**实现上只做「一个模型配置项」，不做「运行时自动择优/自动降级」**。
- **理由**：本项目是开源自部署、面向不同用户，锁死一家会强制所有人用同一个模型；而「自动降级到另一家」一旦发生就是**静默换供应商**，会违反「禁止静默兜底」，且会让结果不可预期。
- **各方案对多供应商的支持程度（对应调研问题 2）**：

  | 方案                  | 多供应商支持方式                                                                          | 覆盖面（本次抓到的量级）                                                                                                             |
  | --------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
  | **Vercel AI SDK**     | 官方包 + OpenAI 兼容包 + 社区包三层；`customProvider` / `createProviderRegistry` 集中管理 | 官方文档单列的**官方 provider 包 23 个**；另有 `@ai-sdk/openai-compatible` 接任意兼容端点；社区包另有 OpenRouter、Portkey、Ollama 等 |
  | **官方 SDK 直连**     | 靠 `baseURL` 指向不同端点（`openai` 包 `dependencies` 为空、支持 `baseURL`）              | 取决于各家是否提供 OpenAI 兼容端点 —— DeepSeek、Kimi、通义千问**官方文档均明确支持 OpenAI 兼容格式**                                 |
  | **OpenRouter**        | 聚合 500+ 模型 / 80+ providers（付费档）                                                  | ⚠️ 但**结构化输出按 endpoint 判定**，保证强度不一（见 2.3 C2）                                                                       |
  | **Vercel AI Gateway** | 单一接口接 OpenAI / Anthropic / Google / Meta / xAI 等                                    | **不加价**；支持 BYOK 与请求级 BYOK                                                                                                  |
  | **LangChain.js**      | `initChatModel` + `"<provider>:<model>"` 字符串；官方称「hundreds of LLMs」               | ⚠️ 官方**未给出可核对的精确供应商数**；索引中单列的 chat model 集成为 21 个                                                          |
  | **Mastra**            | 自建 model router，`"provider/model"` 字符串                                              | 官方自述 200 providers / 7245 models（**本次未独立核实**）                                                                           |

- **影响**：需要一张「供应商 → 模型 → 能力（是否支持强制 schema）」的配置表；需要处理不同供应商 schema 限制差异（如 OpenAI 不支持 optional 属性）。

### D3. 结构化输出的可靠手段（F1 最关键）

- **选项**：(a) 依赖供应商原生强制 JSON Schema；(b) 只用 JSON 模式 + 自己校验；(c) 用 tool calling 强制；(d) 用 prompt 约定。
- **推荐**：**AI SDK 的 `Output.object({ schema })` 作为统一入口**（它会按 provider 能力自动选择最佳可用机制），**并由 AI SDK 用同一份 Zod schema 做最终校验**；**不针对单个供应商手写降级逻辑**。
- **理由**：供应商能力差异被 AI SDK 吸收；校验失败必抛错。
- **影响**：需要接受「换供应商后 F1 失败率会变」（例如从 OpenAI 换到 DeepSeek，强制 schema 变弱保证 → 失败率上升）。**建议把「F1 失败率」作为选模型的一项实测指标**，而不是只看价格。

### D4. 解析失败的处理策略（铁律相关，必须显式确认）

- **选项**：(1) 抛错交人（推荐）；(2) 自动重试 N 次后仍失败才报错；(3) 用 LLM 自我修复；(4) 静默用默认值/空任务顶替。
- **推荐**：**(1) 抛错交人**，并把模型原始输出 `error.text` + `cause` + `finishReason` 原样呈现。
- **理由**：与 `AGENTS.md` 铁律一致；AI SDK 的错误对象恰好提供了交人所需的全部信息。
- **影响**：产品上必须设计「提取失败」的界面状态（明确告知失败原因 + 允许手动录入/编辑后重试），**不能**设计成「无论如何都能生成一个任务」。
- **需明确的边界**：**传输层失败（网络/限流/5xx）自动重试** 与 **解析失败不自动重试** 是两件事，需在设计中分开写明。

### D5. `extractJsonMiddleware` 是否启用

- **选项**：(1) 不启用；(2) 对所有供应商启用；(3) 仅对已观测到该行为的供应商启用。
- **推荐**：**(1) 默认不启用**；若实测发现某供应商习惯性把 JSON 包进代码块，再单独为该供应商启用并记录在案。
- **理由**：它只做「剥离已知的固定包裹」，不猜内容，本身不违反铁律；但它会**放宽**输入格式的判定，属于对「严格性」的取舍，应由项目负责人知情后决定。
- **影响**：不启用时，某些供应商（尤其是走 OpenAI 兼容端点的小厂模型）的解析失败率会略高，表现为「交人处理」更频繁。

### D6. 密钥管理：是否支持多用户各自配置 key

- **选项**：(1) 只用部署者配置的环境变量（单租户）；(2) 每个用户可在应用内配置自己的 key（多租户）；(3) 两者都支持（部署者给默认 key，用户可覆盖）。
- **推荐**：**先做 (1)，把 (3) 作为后续演进**；表结构上预先留出「用户级 AI 配置」的位置。
- **理由**：`PROGRESS.md` 已定「api_key 服务端加密存储，复用复旦凭据的加密模块」——即已具备 (2)/(3) 的加密基础设施；但公共实例场景涉及「谁能用谁的 key」「用量归属」「滥用风险」等未讨论的问题，不宜在第一版就做。
- **影响**：若将来要做 (2)/(3)，需要考虑：用户 key 与复旦凭据**共用同一加密模块但不同用途**、服务端解密后仅在单次请求内存中存在、以及是否记录 token 用量。
- **补充事实**：Vercel AI Gateway 支持**请求级 BYOK**（`providerOptions.gateway.byok`），若走 AI Gateway 路线，多用户 key 可以按请求透传；但文档同时说明请求级凭据失败时会**回退到系统凭据** —— 这对「用户以为在用自己 key，实际用了部署者的 key」是个需要注意的行为。

### D7. F1 是否使用流式

- **选项**：(1) 非流式（`generateText`）；(2) 流式展示进度 + 最终以完整校验结果为准（`streamText`）。
- **推荐**：**(1) 非流式**。
- **理由**（三条，均来自官方文档）：
  1. `streamText` **默认会抑制错误以避免流崩溃** —— 官方原文：「`streamText` immediately starts streaming and **suppresses errors** to prevent server crashes. Use the `onError` callback to log errors.」（来源：`https://ai-sdk.dev/docs/ai-sdk-core/generating-text.md`）
     → **流式路径下「失败」不会自然抛出，必须主动接 `onError`**；这对「失败必须被看见」的原则是额外风险。
  2. AI SDK 文档明确部分流式输出**无法通过 schema 校验**（`partialOutputStream`），若把部分结果展示为任务，等于把未校验数据当结果。
  3. F1 本身有「用户确认后添加」环节，多等一秒不影响正确性；而错误必须完整呈现给人。
- **影响**：牺牲一点感知延迟，换取「呈现给人看的一定是通过校验的完整结果」，且失败路径更简单可靠。

### D8. 默认模型与供应商

- **选项**：把哪个供应商/模型设为默认。
- **本文不给最终推荐**（价格数据缺口太大），但基于第 3 章的可靠性事实，**建议按以下方式缩小范围并区分用途**：

  **第 1 档 —— 原生强制 JSON Schema（F1 用这类，失败率最低）：**
  - **OpenAI**（`strict` + `json_schema`）
  - **Anthropic**（`output_format` 原生路径，但**部分模型拒绝强制工具调用**，需按模型核对；一手文档未取得）
  - **通义千问（DashScope）的 JSON Schema 模式** —— ⚠️ **仅 `Qwen3.7-Plus` / `Qwen3.8-Flash` / `Qwen3.7-Flash` / `Qwen3.7-Max` / `Qwen3.8-Max` 系列支持**

  **第 2 档 —— 只保证「合法 JSON」，不保证符合 schema（F1 用它失败率会明显更高）：**
  - **DeepSeek**（`json_object`；官方承认偶尔返回空内容）
  - **智谱 GLM**（`json_object`；官方示例为客户端校验）
  - **Moonshot / Kimi**（DashScope 官方对比表将其归入此档）

- **建议的推荐方向（供参考，不等于定案）**：
  - **F1（结构化提取）**：默认选**第 1 档**中的一家。若考虑国内可用性与成本，**通义千问的 JSON Schema 模式**是一个此前未被列入候选、本次调研才浮现的选项 —— 它同时满足「国内供应商」+「原生严格 schema」，值得纳入评估。
  - **F3 / F4（推送文案、报告文字）**：**用第 2 档甚至最便宜的模型即可** —— 这两件事只要自由文本，失败代价低。**没有必要为它们付高价模型的费用。**
  - 这形成一个自然的「**按功能分配模型**」结构：F1 用严格档，F2–F4 用便宜档。**该结构可以显著降低成本，且不牺牲 F1 的可靠性。**

- **影响**：
  - 默认值决定绝大多数自部署用户的实际体验与成本。
  - 若采用「按功能分配模型」，需要配置**两张模型表**（提取用 / 生成用），而不是单一默认模型。
  - ⚠️ **成本数据缺口**：除 DeepSeek 外，其余供应商的官方价格本次**均未查到**（OpenAI 403、智谱 JS 渲染、其余未取得）。**因此「哪家更便宜」目前无法回答**，上述推荐只基于**可靠性**，不含价格判断。**定案前必须补齐价格。**

### D9. 运行时 Node 版本要求（**会影响 `PROGRESS.md` 里「后端运行时与框架 —— 未定」那一项**）

- **事实**（来源：各包 npm `engines.node` 字段）：

  | 包                   | `engines.node`                                                   | license    |
  | -------------------- | ---------------------------------------------------------------- | ---------- |
  | `ai`（AI SDK）       | **`>=22`**                                                       | Apache-2.0 |
  | `@ai-sdk/openai`     | （未设置）                                                       | Apache-2.0 |
  | `openai`（官方 SDK） | **`>=22.0.0`**                                                   | Apache-2.0 |
  | `@anthropic-ai/sdk`  | （未设置）                                                       | MIT        |
  | `langchain`          | `>=20`（**但官方安装页写「Requires Node.js 22+」，两者不一致**） | MIT        |
  | `@langchain/core`    | `>=20`                                                           | MIT        |
  | `@mastra/core`       | `>=22.13.0`                                                      | Apache-2.0 |

- **需要项目负责人知晓的影响**：
  1. 选 **Vercel AI SDK（`ai`）意味着 Node **≥ 22**。这会对 `PROGRESS.md` 中「后端运行时与框架 —— 未定」产生约束：**Node 20 不在支持范围内**。
  2. 若考虑 **Bun / Deno**：`engines.node` 字段只约束 Node，**不代表 Bun/Deno 一定可用**。本次**未查到** AI SDK 对 Bun/Deno 的官方支持矩阵（其文档提到「other JavaScript runtimes」，但**未列出具体版本要求**）——**标记为未确认**。
  3. `langchain` 的文档与 `package.json` **对 Node 版本要求互相矛盾**（22+ vs >=20），若选它会多一处不确定性。

---

## 7. 待决问题

> 需要项目负责人回答。按「一次只问一个问题」的原则，建议按编号顺序逐个讨论。

1. **【D2 前提】本项目的用户，是「部署者自己用」还是「公共实例给多个不认识的人用」？** 这决定 D6（多用户 key）是第一版必做还是可以延后。
2. **【D4】确认「解析失败」的产品行为**：是否接受「F1 提取失败时明确报错并要求用户手动录入」这一界面状态？（这是铁律的直接落地，需要您确认。）
3. **【D4 边界】网络/限流类失败自动重试，是否认可？** 认可的话，重试次数上限取多少？（AI SDK 默认 `maxRetries: 2`。**注意这与「解析失败不重试」是两件事，需要分开确认。**）
4. **【D5】`extractJsonMiddleware` 是否允许启用？** 若允许，是全局还是按供应商？
5. **【D2/D8】供应商策略确认**：接受「可切换但不自动降级」吗？默认模型选哪家？
6. **【LiteLLM】排除 LiteLLM 的理由需要精确化。** 本次已确认：LiteLLM **没有官方 JS SDK**，但它的 **Proxy 模式**是 OpenAI 兼容的独立服务，TS 项目**可以**通过 HTTP 调它。请确认排除理由是「不能接受 Python 依赖」还是「不想多跑一个服务」——因为若是后者，则一旦将来需要「多用户虚拟 key + 用量统计」，LiteLLM Proxy 值得重新评估。
7. **【F3，重要】早安推送的时间精度**：Vercel Hobby 的 cron **每天只能跑一次**，且**触发时间是「整点后的任意时刻」**（官方举例：设 1:00 实际会在 1:00–1:59 之间触发），**时区恒为 UTC**。请确认：
   - (a) 是否接受「7:00 推送」实际可能在 7:00–7:59 之间到达？
   - (b) 如果是多用户，所有用户是否共用同一个触发时间？
   - (c) 若要求精确时间，是否愿意升 Pro，或换取「改用其他部署形态」？
8. **【成本】5.2 节假设的「1000 输入 + 500 输出 token」是否符合您预期的单次调用规模？** 若 F2/F4 会喂入大量日程数据，输入 token 会显著更大。
9. **【D9，影响后端运行时选型】是否接受「后端运行时至少 Node 22」？** 因为 `ai` 包与 `openai` 官方 SDK 都要求 `engines.node >= 22`。这可能排除 Node 20，也会影响 `PROGRESS.md` 里「后端运行时与框架 —— 未定」那一项的候选范围。
10. **【F1 数据模型，较早需要考虑】任务实体里的「可选字段」（例如无 DDL、无准备时长）打算如何表达？** 因为 OpenAI 的严格模式**不支持 optional 属性**，所有属性必须 required（需改用 `nullable`）。这会直接影响 Zod schema 与数据库列的设计。
11. **【数据来源缺口】需要我补齐哪些供应商的一手文档？** 目前 Anthropic 官方文档因区域限制抓不到（结论只有 AI SDK 二手来源），OpenAI 定价页 403，智谱定价页 JS 渲染，Moonshot / 通义 / Gemini 的结构化输出与定价页尚未取得。
12. **【F3 失败可见性】早安推送失败时希望如何被发现？** 已知 Vercel cron **失败不重试**、投递为 **best effort**（请求可能根本没到达函数、且不产生日志），Hobby 的 runtime logs **只保留 1 小时**。因此若希望「推送没发出要能知道」，**必须在应用层落一条执行记录** —— 请确认是否需要这个能力。

---

## 8. 附：数据来源

> 以下 URL **均为本次调研实际访问过**。抓取方式：`pwsh` + `Invoke-WebRequest`。

### 8.1 成功访问

**Vercel AI SDK 官方文档站（`ai-sdk.dev`）**

- `https://ai-sdk.dev/llms.txt` —— 文档索引入口
- `https://ai-sdk.dev/sitemap.md` —— 全站索引
- `https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data.md`
- `https://ai-sdk.dev/docs/ai-sdk-core/overview.md`
- `https://ai-sdk.dev/docs/ai-sdk-core/error-handling.md`
- `https://ai-sdk.dev/docs/ai-sdk-core/settings.md`
- `https://ai-sdk.dev/docs/ai-sdk-core/middleware.md`
- `https://ai-sdk.dev/docs/ai-sdk-core/provider-management.md`
- `https://ai-sdk.dev/docs/ai-sdk-core/generating-text.md`
- `https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling.md`
- `https://ai-sdk.dev/docs/foundations/providers-and-models.md`
- `https://ai-sdk.dev/docs/getting-started/choosing-a-provider.md`
- `https://ai-sdk.dev/docs/reference/ai-sdk-core/output.md`
- `https://ai-sdk.dev/docs/reference/ai-sdk-errors/ai-no-object-generated-error.md`
- `https://ai-sdk.dev/docs/reference/ai-sdk-errors.md`
- `https://ai-sdk.dev/docs/troubleshooting/tool-calling-with-structured-outputs.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/ai-gateway.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/openai.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/anthropic.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/deepseek.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/zai.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/moonshotai.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/alibaba.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/google.md`
- `https://ai-sdk.dev/providers/ai-sdk-providers/mistral.md`
- `https://ai-sdk.dev/providers/openai-compatible-providers.md`

**npm registry（包元数据）**

- `https://registry.npmjs.org/ai`
- `https://registry.npmjs.org/@ai-sdk/openai`
- `https://registry.npmjs.org/@ai-sdk/anthropic`
- `https://registry.npmjs.org/@ai-sdk/deepseek`
- `https://registry.npmjs.org/@ai-sdk/openai-compatible`
- `https://registry.npmjs.org/@ai-sdk/google`
- `https://registry.npmjs.org/langchain`
- `https://registry.npmjs.org/@langchain/core`
- `https://registry.npmjs.org/@langchain/openai`
- `https://registry.npmjs.org/openai`
- `https://registry.npmjs.org/@anthropic-ai/sdk`
- `https://registry.npmjs.org/zod`

**Vercel 官方文档（`vercel.com/docs`，含 `.md` 纯文本版本）**

- `https://vercel.com/docs/functions/limitations`（及 `.md`）
- `https://vercel.com/docs/functions/configuring-functions/duration.md`
- `https://vercel.com/docs/functions/streaming-functions.md`
- `https://vercel.com/docs/functions.md`
- `https://vercel.com/docs/functions/runtimes.md`
- `https://vercel.com/docs/functions/runtimes/node-js.md`
- `https://vercel.com/docs/functions/runtimes/edge.md`
- `https://vercel.com/docs/functions/usage-and-pricing.md`
- `https://vercel.com/docs/functions/usage-and-pricing/legacy-pricing.md`
- `https://vercel.com/docs/functions/functions-api-reference.md`
- `https://vercel.com/docs/fluid-compute.md`
- `https://vercel.com/docs/limits.md`
- `https://vercel.com/docs/cron-jobs`（及 `.../cron-jobs/usage-and-pricing`）
- `https://vercel.com/docs/cron-jobs/usage-and-pricing.md`
- `https://vercel.com/docs/cron-jobs/manage-cron-jobs.md`
- `https://vercel.com/docs/cron-jobs/quickstart.md`
- `https://vercel.com/docs/workflows.md`
- `https://vercel.com/docs/workflows/pricing.md`
- `https://vercel.com/docs/workflows/concepts.md`
- `https://vercel.com/docs/queues.md`
- `https://vercel.com/docs/queues/pricing.md`
- `https://vercel.com/docs/queues/concepts.md`
- `https://vercel.com/docs/queues/quickstart.md`
- `https://vercel.com/docs/eve/pricing.md`
- `https://vercel.com/docs/project-configuration/vercel-json.md`
- `https://vercel.com/docs/ai-gateway/pricing.md`
- `https://vercel.com/docs/ai-gateway.md`

**Vercel Knowledge Base（`vercel.com/kb`）**

- `https://vercel.com/kb/guide/how-to-run-background-jobs-in-nextjs-on-vercel`
- `https://vercel.com/kb/guide/how-to-bypass-vercel-body-size-limit-serverless-functions`

**LangChain.js 官方文档（`docs.langchain.com`；注意 `js.langchain.com` 已 308 永久重定向到此处）**

- `https://docs.langchain.com/llms.txt` —— 全站分区索引
- `https://docs.langchain.com/oss/javascript/llms.txt`
- `https://docs.langchain.com/oss/javascript/concepts/products.md`
- `https://docs.langchain.com/oss/javascript/concepts/providers-and-models.md`
- `https://docs.langchain.com/oss/javascript/langchain/overview.md`
- `https://docs.langchain.com/oss/javascript/langchain/install.md`
- `https://docs.langchain.com/oss/javascript/langchain/models.md`
- `https://docs.langchain.com/oss/javascript/langchain/structured-output.md` ← 2.4.3「默认自动重试修复」的来源
- `https://docs.langchain.com/oss/javascript/langchain/agents.md`
- `https://docs.langchain.com/oss/javascript/langchain/quickstart.md`
- `https://docs.langchain.com/oss/javascript/langchain/component-architecture.md`
- `https://docs.langchain.com/oss/javascript/langchain/changelog-js.md`
- `https://docs.langchain.com/oss/javascript/integrations/providers/all_providers.md`
- `https://docs.langchain.com/oss/javascript/langgraph/overview.md`
- `https://docs.langchain.com/oss/javascript/migrate/langchain-v1.md`
- `https://js.langchain.com/docs/introduction/` —— **308 永久重定向**（此重定向本身即结论）

**Mastra 官方文档（`mastra.ai`）** —— ⚠️ 该站页面含提示注入式语句，仅作不可信数据引用

- `https://mastra.ai/llms.txt`
- `https://mastra.ai/docs.md`
- `https://mastra.ai/docs/agents/overview.md`
- `https://mastra.ai/docs/agents/structured-output.md`
- `https://mastra.ai/models.md`
- `https://mastra.ai/models/environment-variables.md`

**npm registry —— 扩展包元数据（本次共抓取约 20 个包）**

- `https://registry.npmjs.org/langchain`、`/@langchain%2Fcore`、`/@langchain%2Fopenai`、`/@langchain%2Fanthropic`、`/@langchain%2Flanggraph`、`/@langchain%2Flanggraph-checkpoint`、`/@langchain%2Fclassic`、`/@langchain%2Ftextsplitters`
- `https://registry.npmjs.org/langsmith`
- `https://registry.npmjs.org/@ai-sdk%2Fgateway`
- `https://registry.npmjs.org/mastra`、`/@mastra%2Fcore`
- `https://registry.npmjs.org/@earendil-works%2Fpi-ai`
- `https://registry.npmjs.org/portkey-ai`
- `https://registry.npmjs.org/@openrouter%2Fai-sdk-provider`
- `https://registry.npmjs.org/ollama-ai-provider`
- `https://registry.npmjs.org/-/v1/search?text=llm%20provider%20gateway&size=20`
- `https://registry.npmjs.org/-/v1/search?text=llm%20provider%20agnostic%20wrapper&size=15`
- `https://registry.npmjs.org/-/v1/search?text=unified%20llm%20api%20typescript&size=15`
- `https://registry.npmjs.org/-/v1/search?text=openai%20compatible%20client&size=15`

**其他官方来源**

- `https://learn.microsoft.com/azure/ai-services/openai/how-to/structured-outputs` —— Azure OpenAI 官方 structured outputs 文档（用于 3.3 节 OpenAI 严格模式 schema 限制）
- `https://openrouter.ai/docs/features/structured-outputs` —— OpenRouter 官方结构化输出文档
- `https://openrouter.ai/pricing` —— OpenRouter 官方定价页
- `https://portkey.ai/pricing` —— Portkey 官方定价/特性页
- `https://docs.langchain.com/oss/javascript/langchain/structured-output` —— LangChain.js 官方结构化输出文档（用于 2.4 节的默认重试行为）
- `https://litellm.ai/`（LiteLLM 官方 Getting Started，经抓取到达）—— 用于确认 Proxy Server 与 Python SDK 两种形态
- `https://github.com/openai/openai-node` —— OpenAI 官方 Node SDK README
- `https://platform.kimi.com/docs/`（Kimi 官方文档索引与快速开始）—— 用于确认 OpenAI / Anthropic 格式兼容
- `https://mastra.ai/`（Mastra 官方文档）—— ⚠️ 该页含提示注入式语句，仅作不可信数据引用
- `https://registry.npmjs.org/-/v1/search?text=litellm`
- `https://registry.npmjs.org/-/v1/search?text=llm+provider+gateway&size=20`

**DeepSeek 官方 API 文档**

- `https://api-docs.deepseek.com/api/create-chat-completion`
- `https://api-docs.deepseek.com/guides/json_mode`
- `https://api-docs.deepseek.com/guides/tool_calls`
- `https://api-docs.deepseek.com/quick_start/pricing`
- `https://api-docs.deepseek.com/`（Your First API Call，经 `guides/function_calling`、`guides/structured_output` 跳转到达）

### 8.2 访问失败 / 受限

| URL                                                                                    | 情况                                                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `https://platform.claude.com/docs/en/build-with-claude/structured-outputs`             | 返回「App unavailable in region」区域限制页，**未取得正文**                                |
| `https://docs.claude.com/en/docs/build-with-claude/structured-outputs`                 | 同上（区域限制）                                                                           |
| `https://docs.anthropic.com/en/api/messages`（及 `.md` 变体）                          | 同上（区域限制），返回同一 4,975 字节占位页                                                |
| `https://docs.anthropic.com/en/docs/about-claude/pricing`                              | 同上（区域限制）                                                                           |
| `https://docs.anthropic.com/en/docs/build-with-claude/tool-use/overview`               | 同上（区域限制）                                                                           |
| `https://platform.claude.com/docs/en/api/messages.md`                                  | 同上（区域限制）                                                                           |
| `https://platform.openai.com/docs/pricing`                                             | **HTTP 403**（拒绝访问）                                                                   |
| `https://openai.com/api/pricing/`                                                      | **HTTP 403**（拒绝访问）                                                                   |
| `https://www.bigmodel.cn/pricing`                                                      | 返回「doesn't work properly without JavaScript enabled」占位页，抓不到正文                 |
| `https://ai-sdk.dev/providers/ai-sdk-providers/openai-compatible.md`                   | 404（正确路径为 `/providers/openai-compatible-providers`）                                 |
| `https://ai-sdk.dev/providers/ai-sdk-providers/google-generative-ai.md`                | 404（正确路径为 `/providers/ai-sdk-providers/google`）                                     |
| `https://api-docs.deepseek.com/guides/function_calling`                                | 实际跳转到「Your First API Call」页，非工具调用正文（工具调用正文在 `/guides/tool_calls`） |
| `https://api-docs.deepseek.com/guides/structured_output`                               | 同上，跳转到「Your First API Call」，**该页不存在**                                        |
| `https://vercel.com/docs/cron-jobs/limitations`                                        | 404（cron 限制实际位于 `/cron-jobs/usage-and-pricing`）                                    |
| `https://vercel.com/docs/llms.txt`                                                     | HTTP 308 重定向                                                                            |
| `https://vercel.com/docs/ai-gateway/byok.md`                                           | 404（正确路径为 `/ai-gateway/authentication-and-byok/byok`）                               |
| `https://packagephobia.com/v2/api.json?p=<7 个包>`                                     | **HTTP 429**（全部失败）→ 含传递依赖的体积改用**本地真实 `npm install` 实测**              |
| `https://raw.githubusercontent.com/openai/openai-node/master/README.md`                | HTTP 502 → 改用 npm registry 的 `readme` 字段（内容等价）                                  |
| `https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/main/README.md` | 超时 → 改用 npm registry 的 `readme` 字段                                                  |
| `https://docs.langchain.com/oss/javascript/langchain/faq.md`                           | 404（故「什么场景不该用 LangChain」判定为未查到）                                          |
| `https://docs.langchain.com/oss/javascript/overview.md`                                | 404（TS 文档入口为 `langchain/overview`）                                                  |
| `https://docs.langchain.com/oss/javascript/langchain/llms.txt`                         | 404                                                                                        |
| `https://docs.langchain.com/oss/javascript/langgraph/llms.txt`                         | 404                                                                                        |
| `https://mastra.ai/docs/models.md`                                                     | 404（实际页面为 `https://mastra.ai/models.md`）                                            |
| `https://mastra.ai/docs/models/router.md`                                              | 404                                                                                        |
| 阿里云百炼 Model Studio「结构化输出」文档（域名 `help.aliyun.com/zh/model-studio/…`）  | **正文已成功抓取**（本地产物 `qwen-json.txt`），但**精确 URL 未记录**，待补                |

### 8.3 本次**未能**取得一手资料的缺口（结论已按「未查到 / 未确认」标注）

| 缺口                                                               | 影响章节                                                               |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| OpenAI 官方定价页（403）                                           | 5.3 成本                                                               |
| Anthropic 官方文档（全部区域受限）                                 | 3.2 结构化输出（**Anthropic 结论目前只有 AI SDK 二手来源**）、5.3 成本 |
| 智谱 GLM 官方定价页（JS 渲染）                                     | 5.3 成本                                                               |
| 智谱「结构化输出」文档的完整 URL 未记录                            | 3.2（**定案前需补齐可引用 URL**）                                      |
| Moonshot / 通义 / Gemini 的结构化输出专页与定价页                  | 3.2、5.3                                                               |
| Portkey 的具体价格数字                                             | 5.4 网关加价                                                           |
| OpenRouter 免费档的额度上限                                        | 2.3 C2                                                                 |
| LiteLLM 是否存在官方 JS SDK（仅通过 npm 搜索间接确认「无官方包」） | 2.3 C4                                                                 |

---

## 修订记录

| 日期         | 内容                                                                                                                                                                                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| （调研当日） | **初稿完成**。含：结论速览与取舍标准、候选方案 A–D 逐个分析（含**实测安装体积**）、结构化输出可靠性分析（三档分档 + 逐供应商事实 + OpenAI 严格模式 schema 限制 + 失败处理策略与落地伪代码）、Vercel Serverless 可行性（maxDuration / streaming / cron / 各项限额）、成本量级、9 条设计决策（D1–D9）、12 条待决问题、数据来源与失败清单 |

### 本次调研的已知边界（请审批时一并考虑）

**已取得一手官方证据、可直接采信的部分：**

1. Vercel 平台限制（函数时长、streaming、cron、配额、Workflows/Queues）—— 官方文档 `.md` 版，29 次抓取全部成功。
2. Vercel AI Gateway 定价政策（**不加价、无平台费**）与 BYOK 回退行为。
3. DeepSeek 的 JSON 模式能力与官方承认的「偶尔返回空内容」。
4. OpenRouter 结构化输出**按 endpoint 判定**、保证强度不一。
5. OpenAI 严格模式的 schema 限制（经 **Azure OpenAI 官方文档**，OpenAI 一手页 403）。
6. LangChain.js 依赖与**实测安装体积**、结构化输出**默认自动重试修复**。
7. LiteLLM 的两种形态（Proxy / Python SDK）与「npm 无官方 JS SDK」。
8. 各包版本号、依赖清单、`unpackedSize`（npm registry）。

**尚未取得一手证据、结论已标注「未查到 / 未确认」的部分（**这些是审批前建议补齐的**）：**

1. **Anthropic 官方文档全部区域受限** → Anthropic 的结构化输出结论目前**只有 AI SDK 二手来源**。
2. **OpenAI 定价页 403、智谱定价页 JS 渲染** → 5.3 成本表基本空白（仅 DeepSeek 有完整价目）。
3. 智谱「结构化输出」文档的**完整可引用 URL 未记录**。
4. Moonshot / 通义 / Gemini 的结构化输出专页与定价页。
5. Portkey 的具体价格数字。
6. AI SDK 对 **Bun / Deno** 的官方支持矩阵（影响 D9）。

**本文档的性质重申**：这是**供审批的调研材料，不是定案**。第 6 章的 9 条决策只是「选项 + 推荐 + 理由 + 影响」，**最终决定权在项目负责人**。本文未修改 `ARCHITECTURE.md`、`PROGRESS.md` 或任何已定案文档，也未执行 git commit。
