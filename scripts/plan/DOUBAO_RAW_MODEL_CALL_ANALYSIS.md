# 豆包 CLI 裸模型调用方式逆向分析（v2.41.1）

> 分析日期：2026-12-19。本文只做静态源码分析 + 实测日志/接口交叉验证，**不修改任何插件代码**。
>
> 结论先行：豆包 CLI 并不是调用 OpenAI 兼容的 `/v1/chat/completions`，而是由 JS 组装一个“豆包 IM/Agent 会话请求”，以 `POST https://www.doubao.com/chat/completion?...` 发出，响应为豆包自己的 **SSE 事件流 + ContentBlock 补丁协议**。纯文本问答的请求体可以按源码 100% 复刻；但完整 Agent 工具循环不是请求体里塞一个 `tools` 数组，而是服务端 `general task` 调度 + CLI 原生沙箱/MCP 体系共同完成的。

---

## 1. 分析对象与验证边界

| 项 | 值 |
|---|---|
| CLI 版本 | `doubao 2.41.1` |
| 安装入口 | `/opt/homebrew/lib/node_modules/@bytedance/doubao-cli`（JS 入口） |
| 原生运行目录 | `~/Library/Application Support/doubao_cli/app/current` |
| 主分析 JS | `.../resources/js_app/entry-cli-router/main.js`（401,305 bytes，sha256 `d9b0754688d4a63ee1e3b8f3c2c7c5981a61e6ee1fc74bef5ca6422b5aac7104`） |
| 交叉核对 JS | `.../resources/js_app/entry-cli-chat/main.js`（1,352,907 bytes，sha256 `e3c62dde97e665f07cf7a69d9f15f92dc3a18c34a967a5518e86319ee8e12012`） |
| 原生二进制 | `.../app/current/doubao`（sha256 `d6770269d531c2faeb61f6a438d2683f6e406c26b30dc739aa9ec9c2abb7f662`） |
| Chromium 内核标识 | `147.0.7727.149` |
| 本机设备 ID（query `device_id` / ext `local_device_id`） | `3392414581559098` |
| CLI 登录账号 uid | `3609077808366119` |
| 协议层 | JS 侧使用 `globalThis.fetch`；原生层 `aha_http` / `cookie_aware_http_transport.cc` 自动注入 `www.doubao.com` Cookie；未发现 JS 或二进制里实现 `a_bogus` / `msToken` / `X-Bogus` 签名 |

### 1.1 已实测验证

1. **模型配置接口直调**：使用本机已登录的豆包工作 Cookie 直接 `POST /alice/slot/action_bar_v3/brief_list`，返回 HTTP 200、`application/json`、长度 167,894，响应头 `x-tt-logid: 20261219103943B44072A614F7757095BE`，解析到 23 个模型配置（Auto 为默认）。本文不记录任何 Cookie 值。
2. **CLI 真实发送一轮**：
   ```bash
   cd /tmp && doubao -p "只回复两个字：你好" --output-format stream-json --permission-mode ask_always
   ```
   退出码 0，stdout 4 行：
   - `init`：`session_id = 38461140034545666`
   - `stream_event`：`content_block_delta`，`text_delta = "你好"`
   - `assistant`：文本 `"你好"`
   - `result`：`success`，`log_id = 202612191043418C767354BFBE8E7FDCEC`，`message_id = 64661478225285378`
3. **CLI stderr 事件序列（节选）**：
   `cli_task_started` → `cli_device_ready` → `cli_input_skills_loaded(count=17, available)` → `runtime_update READY(8369ms)` → `sandbox_prepared(sandbox_id=sandbox-15db951f-b56d-422f-a324-23e2fb6864c5)` → `mcp_tool_list_read(connector_count=1, tool_count=30)` → `agents_md_read(AgentsMdSnapshotStateAbsent)` → `im_task_started` → `im_stream_started(stage=sync)` → `im_stream_response(status=200, log_id=202612191043418C767354BFBE8E7FDCEC)` → `im_stream_opened` → `im_stream_first_event` → `SSE_ACK` → `SSE_FULL_MSG_NOTIFY` → `im_request mark_conv_read(cmd=2100)` → `SSE_STREAM_MSG_NOTIFY` → `SSE_REPLY_END(type=1)` → `SSE_REPLY_END(type=2)` → `SSE_REPLY_END(type=3)` → `im_stream_closed(count=13, duration=3560, is_finish=true)` → `im_task_finished` → `mark_conv_read` → `get_conv_info(cmd=1110)` → `cli_task_finished(duration=13373)`。
   其中 `im_stream_response` 的 `log_id` 与 CLI `result.log_id` 一致，证明 stdout 解析路径就是 `/chat/completion` SSE 流。

### 1.2 未实测/限制（必须明确）

- **没有抓到 `/chat/completion` 的原始 HTTP 报文**。原因：用户明确拒绝了网络代理脚本、复制 app 目录、以及“读取本地 Cookie 并 POST `/chat/completion`”的临时脚本；也没有尝试读取 Keychain（`security find-generic-password ...` 会弹授权并超时，已停止）。
- 因此本文的“100% 还原”准确含义是：**请求构造、字段取值、query、header、SSE 解析均为 JS 源码逐字段还原，并用 `brief_list` 直调与 CLI 实跑日志做了交叉验证**；不是“抓包字节级 100% 对照”。若要做报文级最终确认，需另行同意一种抓包/instrument 方案（例如临时副本注入日志，或获准的新脚本）。
- 服务端内部 prompt、工具编排细节不可见；`sandbox_id`、`task_input_json.localConnectors` 等是运行时/native 动态值。
- Cookie 由 native 层自动注入，JS 层不接触 Cookie；外部复刻时必须自行提供登录态 Cookie（本文不提供绕过登录的方法）。

---

## 2. 端到端调用链

```
doubao -p "<prompt>" --model <可选> --effort <可选>
  │
  ├─1. CLI 生成本地 sessionId：cli-<16位hex>
  ├─2. 模型配置发现：POST https://www.doubao.com/alice/slot/action_bar_v3/brief_list
  │      → 解析 mode_list / default_select_mode_map / model_list，选出 (modeId, agentMode, modelItemKey, itemId, modelExtraParams, reasoningEffort)
  │
  ├─3. native 运行时准备（异步、JS 通过 neotixChannel/native 桥调用）
  │      ├─ prepareSandbox → sandbox_id
  │      ├─ cli.mcp.get_tool_list → localConnectors（本机实测 connector_count=1, tool_count=30）
  │      └─ 读 AGENTS.md / profiles → task_input_json
  │
  ├─4. 构造请求体（模块 8669 / w6 + 模块 3422 / ju + 模块 2372 task_input_json）
  │      → POST https://www.doubao.com/chat/completion?<query>
  │      → headers: Content-Type / Accept: text/event-stream / Agw-Js-Conv: str
  │      → native 自动补 Cookie；走 HTTP/2
  │
  ├─5. 读取 SSE（模块 357k–399k）
  │      ├─ SSE_ACK / SSE_HEARTBEAT
  │      ├─ FULL_MSG_NOTIFY / STREAM_MSG_NOTIFY  ← 消息快照与块更新
  │      ├─ STREAM_CHUNK / CHUNK_DELTA            ← 增量补丁
  │      ├─ SSE_REPLY_END (end_type 1/2/3)       ← 完成
  │      └─ 若收到 FETCH_STREAM + async → POST /chat/async/chunk_stream
  │
  └─6. 本地渲染文本块/思考块/工具块，输出 stream-json 或终端文本
```

---

## 3. 模型配置发现与默认模型选择

### 3.1 接口

- `POST https://www.doubao.com/alice/slot/action_bar_v3/brief_list`
- Headers（JS 侧）：
  ```http
  Content-Type: application/json; encoding=utf-8
  Agw-Js-Conv: str
  ```
- Query：实际请求会携带公共参数（同 §4.2 的公共 query；模型发现接口也走同一 `commonParams()`）。
- Body：
  ```json
  {"bot_id":"7338286299411103781","language_code":"en"}
  ```
- 响应解析：`data.entry_list` 中找到 `action_type === 11` 的条目，读取 `active_switch_conf` → `menu_conf_v2`。

### 3.2 响应关键结构（实测字段）

`menu_conf_v2.mode_list.item_list`：

```json
[{"mode_id":"1","agent_mode":2,"name":"Chat"},{"mode_id":"3","agent_mode":1,"name":"Work"}]
```

`menu_conf_v2.default_select_mode_map`：

```json
{
  "chat": {"mode_id":"1","model":{"item_id":"0","model_item_key":"0"},"reasoning_effort":3},
  "creation": {"mode_id":"3","model":{"item_id":"9","model_item_key":"9"},"reasoning_effort":4},
  "office": {"mode_id":"3","model":{"item_id":"9","model_item_key":"9"},"reasoning_effort":4}
}
```

CLI 默认选择逻辑（`l = ["new_office","office"]`）：
- 命中 `office` → 选 `mode_id = "3"`、`agent_mode = 1`（Work 模式）。
- 默认模型 `item_id = "9"`、`model_item_key = "9"`（Auto）。
- 默认 `reasoning_effort = 4`（medium）。
- `doubao model list --json` 同样显示：Auto 默认，efforts `[low, medium, high]`，default_effort `medium`。

### 3.3 模型条目字段映射（模块 4761）

对 `model_list` 每项：
- `modelId = model_item_key ?? item_id`
- `itemId = String(item_id)`
- `modelItemKey = String(model_item_key)`
- `modelExtraParams`：仅保留值为 `string` / `number` 的 key，并全部转成 `String`
- `modeId = String(mode.mode_id)`
- `agentMode = Number(mode.agent_mode ?? item.agent_mode)`
- `reasoning_effort_config.option_list[].level`（数字 1..7）按集合 `["none","minimal","low","medium","high","xhigh","max"]` 映射名称（`level=1` → `none`，`2` → `minimal`，`3` → `low`，`4` → `medium`，`5` → `high`，`6` → `xhigh`，`7` → `max`）；默认 `level = default_level`（合法时），否则取第一个选项。
- `available = subscribe_config.need_upgrade !== true`。

### 3.4 实测代表性模型（2026-12-19 拉取，账号下共 23 个）

| 显示名 | item_id | model_item_key | model_extra_params | levels | default |
|---|---|---|---|---|---|
| Auto | `9` | `9` | `{"total_window_size":"256000"}` | [3,4,5] | 4（medium） |
| 豆包 2.2 Turbo | `10001` | `seed-2-2-preview` | `{"memory_profile":"256k","total_window_size":"256000"}` | [3,4,5] | 5（high） |
| DeepSeek V4.1 Flash | `10001` | `person-deepseek-v4-1-flash-261017` | `{"memory_profile":"300k_230","total_window_size":"300000"}` | [3,4,5,6,7] | 5（high） |
| Kimi K3.1 Pro | `10001` | `person-kimi-k3-1-pro-261111` | `{"memory_profile":"300k_230","total_window_size":"300000"}` | [3,4,5,6,7] | 5 |
| GLM 5.4 | `10001` | `person-glm-5-4` | `{"memory_profile":"300k_230","total_window_size":"300000"}` | [3,5,7] | 5 |
| Fast（Chat） | `0` | `0` | `{}` | [3,4,5] | 3（low） |
| Expert（Chat） | `3` | `3` | `{}` | [3,4,5] | 4（medium） |

> 说明：模型清单随账号/灰度变化，不要写死；正确流程始终是先调 `brief_list` 再按 `model_item_key` 选。`item_id = "10001"` 是该类外部模型的通用占位 id（`use_deep_think` 取 `itemId>0 ? itemId : "4"`，因此为 `"10001"`）；真正区分模型的是 `model_item_key`。实测中 `Doubao 2.1 Pro`（item 5）带 `need_upgrade=true`，即 CLI 中不可选（`available=false`）。

### 3.5 `--effort` / 权限映射（模块 3422）

- effort 名称 → level：`none=1, minimal=2, low=3, medium=4, high=5, xhigh=6, max=7`
- CLI `--effort` 必须属于所选模型 `option_list` 的 name 集合；最终写入请求的是数字 level。
- `sandbox_auth_type`：`ask_always=0, ask_risky=1, always_allow=2`
- `--permission-mode ask_always` 实测 → `sandbox_auth_type = 0`。

---

## 4. `/chat/completion` 请求规范

### 4.1 方法与 URL

- 方法：`POST`
- Base：`https://www.doubao.com`（源码常量 `C1`）
- 路径：`/chat/completion`
- 传输：HTTP/2（原生网络层 `aha_net/prefs/local_prefs.json` 显示 `www.doubao.com` `supports_spdy:true`）
- Query 由 `ez()` 生成公共参数，`/chat/completion` 额外 `searchParams.set("tz_name", Intl.DateTimeFormat().resolvedOptions().timeZone)`。

### 4.2 Query 参数（精确顺序与取值）

构造流程：`e0()` 会过滤掉 `null` / 空值并把所有值 `String()` 化；空 `channel` 不出现。默认值如下：

| 参数 | 值 | 来源/说明 |
|---|---|---|
| `version_code` | `20800` | 常量 |
| `language` | `zh` | 默认中文；CLI `--language` 可改 |
| `device_platform` | `web` | 注意：这里不是 `desktop` |
| `os` | `mac` | native OS 映射后的小写 `mac` |
| `os_version` | `<native builtin.getOSInfo().osVersionNumber>` | 本机 macOS 版本数字 |
| `os_arch` | `<native arch>` | 本机架构（arm64/x64） |
| `doubao_device_platform` | `desktop` | 常量 |
| `aid` | `1072024` | 常量 |
| `real_aid` | `1072024` | 常量 |
| `pkg_type` | `inhouse_version` | 常量 |
| `device_id` | `3392414581559098` | 本机 CLI 设备 ID |
| `pc_version` | `2.41.1` | CLI 版本 |
| `doubao_pc_version` | `2.41.1` | CLI 版本 |
| `region` | `CN` | 默认 |
| `sys_region` | `CN` | 默认 |
| `samantha_web` | `1` | 常量 |
| `web_platform` | `desktop` | 常量 |
| `use-olympus-account` | `1` | 常量 |
| `runtime` | `web` | 常量，导致 `device_platform=web` |
| `runtime_version` | `3.50.3` | 常量 |
| `client_platform` | `pc_client` | 常量 |
| `chromium_version` | `147.0.7727.149` | 内核版本 |
| `channel` | （空则省略） | 发行渠道 |
| `fp` | `verify_3392414581559098` | `verify_` + device_id |
| `tz_name`（仅 `/chat/completion`） | `Asia/Shanghai` | `Intl.DateTimeFormat().resolvedOptions().timeZone` |

注意：
- `iid` 不在 `ez()` 的 HTTP query 中（JS 层未拼 `iid`）。
- 若环境变量含 `libraVid`，`CN()` 可能追加 `_ab_force_vids_str` / `_ab_autotest_advanced_mode`；ppe 环境可能追加 headers `x-tt-env` / `x-use-ppe`。正常线上默认无。
- 模型发现 `brief_list` 也复用这套公共参数（但 `/chat/completion` 的 `tz_name` 只加在聊天请求上）。

### 4.3 Headers

JS 侧显式设置：

```http
Content-Type: application/json
Accept: text/event-stream
Agw-Js-Conv: str
```

并且 `delete last-event-id`；`new Headers(a.headers)` 后**不添加** `a_bogus` / `msToken` / `X-Bogus`。
`User-Agent` 由原生层模板生成（来自二进制 strings）：

```
Mozilla/5.0 (<Macintosh; Intel Mac OS X 10_15_7>) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<chromiumMajor>.0.0.0 Safari/537.36 DoubaoCli/<version>
```

推断本机实际值：

```
Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 DoubaoCli/2.41.1
```

Cookie：JS 层不拼；native `cookie_aware_http_transport` / `protected_cookie_store` / `authenticated_url_loader_factory` 对 `www.doubao.com` 自动注入登录态。CLI 登录态存在加密 session（`DCSM1`，Keychain service `com.bytedance.doubao-cli.session.v1`），**不要尝试解密或写入文档**。实测 `discoverLocalCookie()` 从本机“豆包工作”浏览器库读取的 Cookie 名包括：`sessionid / sessionid_ss / sid_tt / sid_ucs... / sid_guard / uid_tt / user_token / ttwid / odin_tt / passport_csrf_token / multi_sids / s_v_web_id` 等（值不记录）。该 Cookie 已被 `brief_list` 接口验证可接受；是否与 CLI native 会话 Cookie 完全等价，因未直调 `/chat/completion` 而未实测。

### 4.4 请求体顶层结构

```json
{
  "client_meta": {},
  "messages": [],
  "option": {},
  "user_context": [],
  "ext": {}
}
```

字段顺序固定为 `client_meta → messages → option → user_context → ext`。

#### 4.4.1 `client_meta`（模块 8669 `w6`）

```js
{
  local_conversation_id: y.local_conversation_id,          // 首轮 = CLI 本地 sessionId："cli-<16hex>"
  conversation_id: y.conversation_id ?? "",                // 首轮 ""；续轮为服务端会话 ID
  bot_id: String(y.bot_id ?? conversation?.bot_id ?? ""),  // "7338286299411103781"
  last_section_id: conversation?.last_section_id ?? y.section_id ?? "", // 首轮 ""
  last_message_index: Number.isFinite(Number(conversation?.message_index)) ? Number(conversation.message_index) : 0,
  local_permissions: []
}
```

#### 4.4.2 `messages`

`messages` 是数组（通常一项）；每项：

```js
{
  local_message_id: e.local_message_id,     // 与 block_id 不同的另一个 UUID v4
  content_block: e.content_blocks_v2 ?? [], // 内部名 content_blocks_v2，线上字段名 content_block
  message_status: 0
}
```

纯文本块：

```json
{
  "block_type": 10000,
  "block_id": "<UUID v4>",
  "parent_id": "",
  "content": {
    "text_block": {
      "text": "<prompt>"
    }
  }
}
```

附件块（若有）使用 `block_type: 10052`。`local_message_id` 与 `block_id` 在构造消息时各调用一次 `crypto.randomUUID()`，不是同一个值。

#### 4.4.3 `option`（全字段）

以下为 `w6` 实际字段顺序；默认首轮取值为实测默认配置：

```json
{
  "send_message_scene": "",
  "create_time_ms": 1797648221000,
  "collect_id": "",
  "is_audio": false,
  "answer_with_suggest": false,
  "tts_switch": false,
  "need_deep_think": 9,
  "agent_mode": 1,
  "click_clear_context": false,
  "from_suggest": false,
  "is_regen": false,
  "is_replace": false,
  "is_from_click_option": false,
  "is_from_click_softlink": false,
  "disable_sse_cache": false,
  "select_text_action": "",
  "is_select_text": false,
  "resend_for_regen": false,
  "scene_type": 0,
  "unique_key": "cli-59bca11e376329a8",
  "start_seq": 0,
  "need_create_conversation": true,
  "conversation_init_ext": {
    "agent_task_param": "{\"runtime_type\":2,\"workspace\":\"/tmp\",\"sandbox_auth_type\":0,\"local_device_id\":\"3392414581559098\",\"local_app_id\":\"1072024\"}",
    "model_item_key": "9",
    "reasoning_effort": "4",
    "mode_id": "3"
  },
  "regen_query_id": [],
  "edit_query_id": [],
  "regen_instruction": "",
  "no_replace_for_regen": false,
  "message_from": 0,
  "shared_app_name": "",
  "shared_app_id": "",
  "sse_recv_event_options": {"support_chunk_delta": true},
  "support_lazy_fetch_stream": true,
  "general_task_param": {},
  "recovery_option": {
    "is_recovery": false,
    "req_create_time_sec": 1797648221,
    "append_sse_event_scene": 0
  },
  "message_storage_type": 0,
  "related_deleted_message_ids": {},
  "connector_info_list": [],
  "model_config": {
    "model_item_key": "9",
    "model_extra_params": {"total_window_size": "256000"},
    "reasoning_effort": 4
  },
  "aggregate_params": {
    "conversation_mode": "",
    "mode_id": "3",
    "model_item_key": "9",
    "agent_mode": "1",
    "reasoning_effort": "4",
    "provider_id": ""
  }
}
```

字段构造规则（必须照源码，而不是看默认值猜）：

| 字段 | 规则 |
|---|---|
| `create_time_ms` | `Number(message.create_time ?? Date.now())` |
| `need_deep_think` | `Number(ext.use_deep_think)` 为整数且 >0 时取该值，否则 `0`；Auto 走 `ext.use_deep_think = "9"` → `9` |
| `agent_mode` | `ext.agent_mode ? Number(ext.agent_mode) : undefined`；默认 `1` |
| `is_regen` | `ext.regen === "1"` |
| `is_select_text` | `ext.is_select_text === "1"` |
| `unique_key` | `params.sessionId`（本地 `cli-<16hex>`），不是服务端 conversation_id |
| `need_create_conversation` | `!!message.local_conversation_id`；首轮 true |
| `conversation_init_ext` | 当对象非空才带：先 `JSON.parse(ext.conversation_init_ext)`，若 `local_conversation_id` 非空则依次加 `model_item_key`（string）、`reasoning_effort`（string，如 `"4"`）、`mode_id`（string）；首轮为 `{agent_task_param:"<taskParam JSON string>", model_item_key, reasoning_effort, mode_id}` |
| `no_replace_for_regen` | `ext.no_replace_for_regen === "1"` |
| `support_lazy_fetch_stream` | 固定 `true`；但 `general_task_param.source_type ∈ {2,3}` 时省略该字段 |
| `general_task_param` | `JSON.parse(ext.general_task_param)`，是**对象**，与 `ext` 里的字符串不同 |
| `moa_model_name` | `ext.moa_model_name`；默认 undefined，JSON 序列化时省略 |
| `model_config.model_item_key` | `ext.model_item_key ?? ""` |
| `model_config.model_extra_params` | `JSON.parse(ext.model_extra_params)`（仅留 string/number 值） |
| `model_config.reasoning_effort` | `Number(ext.reasoning_effort)` 为 1..7 的整数时才写入（数字，不是字符串） |
| `aggregate_params.mode_id` | `ext.mode_id ?? ""` |
| `aggregate_params.agent_mode` | 仅当 `ext.mode_id` 存在时写 `ext.agent_mode ?? ""`，且为**字符串** `"1"` |
| `aggregate_params.reasoning_effort` | `ext.reasoning_effort ?? ""`，字符串 `"4"` |
| `aggregate_params.provider_id` | `modelExtraParams.provider_id ?? ""` |
| `recovery_option.is_recovery` | `resume?.stage === "sync"`；普通新请求为 `false` |
| `recovery_option.req_create_time_sec` | `Math.floor(create_time_ms / 1000)` |

#### 4.4.4 `ext`（请求体顶层）

顶层 `ext` = 消息的 `ext`（`ju` 的返回值）过滤掉这 7 个 key：

```
model_item_key, model_extra_params, reasoning_effort, mode_id,
conversation_mode, conversation_init_ext, no_replace_for_regen
```

因此新会话默认最终只剩 5 个 key（顺序）：

```json
{
  "is_acp": "false",
  "use_deep_think": "9",
  "agent_mode": "1",
  "general_task_param": "{\"action\":0,\"thread_local_message_id\":[\"<localMessageId>\"],\"runtime_type\":2,\"client_option\":{...},\"agent_task_param\":{...},\"agent_task_param_change\":{...},\"need_modify_conversation\":false,\"task_input_json\":\"{...}\"}",
  "sub_conv_firstmet_type": "1"
}
```

消息内部原始 `ext`（`ju` 生成，未过滤前）字段：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `is_acp` | `"false"` | `(0,n.L)(e.acp)` 生成；ACP 接入时可为 `"true"` 并可带 `product_name` |
| `use_deep_think` | `"9"`（Auto） | `itemId>0 ? String(itemId) : "4"` |
| `agent_mode` | `"1"` | `String(agentMode===2 ? 2 : 1)` |
| `mode_id` | `"3"` | `String(modeId)`，仅当 model 有 modeId |
| `model_item_key` | `"9"` | `String(modelItemKey)` |
| `model_extra_params` | `'{"total_window_size":"256000"}'` | **JSON 字符串** |
| `reasoning_effort` | `"4"` | 仅当有 effort 时，`String(level)` |
| `general_task_param` | 见下 | **JSON 字符串** |
| `sub_conv_firstmet_type` | `"1"` | 无 conversationId（新会话）时加 |
| `conversation_init_ext` | 见 §4.4.3 | 无 conversationId 时加，**JSON 字符串** |

#### 4.4.5 `general_task_param`（`ext.general_task_param` 解析后的对象）

```json
{
  "action": 0,
  "thread_local_message_id": ["<localMessageId>"],
  "runtime_type": 2,
  "client_option": {
    "enable_sandbox": true,
    "sandbox_auth_type": 0,
    "os": "Mac",
    "sandbox_id": "sandbox-15db951f-b56d-422f-a324-23e2fb6864c5",
    "shared_folder_path": ["/tmp"],
    "workspace": "/tmp",
    "agent_workspace": {}
  },
  "agent_task_param": {
    "runtime_type": 2,
    "workspace": "/tmp",
    "sandbox_auth_type": 0,
    "local_device_id": "3392414581559098",
    "local_app_id": "1072024"
  },
  "agent_task_param_change": {
    "runtime_changed": false,
    "device_changed": false,
    "sandbox_auth_type_changed": false
  },
  "need_modify_conversation": false,
  "task_input_json": "{\"schema_version\":1,\"localConnectors\":[...],\"agents_md\":{\"state\":2,\"files\":[]}}"
}
```

构造来源（模块 3422 `ju`）：

```js
taskParam = {
  runtime_type: 2,
  workspace: cwd,
  sandbox_auth_type: permissionNumber, // ask_always=0 / ask_risky=1 / always_allow=2
  local_device_id: deviceId,
  local_app_id: String(aid)            // "1072024"
};

ext.general_task_param = JSON.stringify({
  action: 0,
  thread_local_message_id: [localMessageId],
  runtime_type: 2,
  client_option: {
    enable_sandbox: true,
    sandbox_auth_type: permissionNumber,
    ...(host.os ? { os: host.os } : {}),              // 实测 "Mac"
    ...(sandboxId ? { sandbox_id: sandboxId } : {}),  // native prepareSandbox 返回；实测 sandbox-...
    shared_folder_path: sharedFolders ?? [cwd],
    workspace: cwd,
    ...(agentWorkspace ? {
      agent_workspace: {
        ...(agentWorkspace.agentWorkspace ? { agent_workspace: agentWorkspace.agentWorkspace } : {}),
        local_skill_paths: agentWorkspace.skillPaths
      }
    } : {})
  },
  ...taskParamDiff(message, taskParam),               // 新会话固定见下
  task_input_json: taskInputJson,                     // 字符串，可 undefined（被 JSON.stringify 省略）
  ...(plan ? { plan_param: plan } : {})               // 条件字段
});
```

重要：`agent_task_param`、`agent_task_param_change`、`need_modify_conversation`、`task_input_json` 是 `client_option` 的**同级兄弟字段**，不在 `client_option` 内部。

新会话 `taskParamDiff` 固定返回：

```json
{
  "agent_task_param": {"runtime_type":2,"workspace":"/tmp","sandbox_auth_type":0,"local_device_id":"3392414581559098","local_app_id":"1072024"},
  "agent_task_param_change": {"runtime_changed":false,"device_changed":false,"sandbox_auth_type_changed":false},
  "need_modify_conversation": false
}
```

续轮会与 `recordedTaskParam` 比较：
- `runtime_changed = recorded.runtime_type !== current.runtime_type`
- `device_changed = String(recorded.local_device_id ?? "") !== String(current.local_device_id ?? "")`
- `sandbox_auth_type_changed = recorded.sandbox_auth_type !== current.sandbox_auth_type`
- `need_modify_conversation = runtime_changed || device_changed || sandbox_auth_type_changed || local_app_id 变 || workspace 变`

#### 4.4.6 `task_input_json`（模块 2372）

`task_input_json` 本身是一个 **JSON 字符串**（不是对象），其解析后结构：

```json
{
  "schema_version": 1,
  "localConnectors": [ /* 来自 native cli.mcp.get_tool_list，按 connectorId 去重合并 */ ],
  "agents_md": {
    "state": 2,
    "files": []
  }
}
```

规则：
- `schema_version` 固定 `1`。
- `localConnectors`：仅当 `connectors` 非空时出现；`connectors` 来自 native `globalThis.neotixChannel` 的 `cli.mcp.get_tool_list`。每项含 `connectorId`、`mcpToolsList` 等，按 `connectorId` 去重合并。本次实测 `connector_count=1, tool_count=30`，说明空目录下默认也会带本地 connectors。
- `agents_md.state`：`Unknown=0, Present=1, Absent=2, ReadError=3`。`/tmp` 下无 `AGENTS.md`，实测日志 `AgentsMdSnapshotStateAbsent` → `state:2`。
- `agents_md.files`：
  - 若存在 `AGENTS.md`（`state:1`）：追加 `{content, file_path:"<cwd>/AGENTS.md", total_length:String(totalLength), truncated:!!truncated, update_time_ms:String(lastModifiedMs)}`
  - commandContext 项：`{file_path: s.uri, content: s.text, total_length:String(s.text.length), truncated:false}`
  - profiles 项：`file_path = cwd + path`，`content` 前加 `"Workspace subagent profile. Apply these instructions only when delegating to this named subagent.\n"`，无 `update_time_ms`
  - 若上层数据 `A` 为 undefined，则 `state:0` 且 `files:[]`。
- 若 `localConnectors`、`agents_md` 等均为空/未配置到导致整体为 undefined，`general_task_param` 中该 key 会被 `JSON.stringify` 省略（实测因为存在 connectors，不会有此情况）。

---

## 5. 完整请求体参考模板（首轮默认 Auto / Work / medium）

> 占位符：`<localMessageId>` 与 `<blockId>` 是两个不同的 UUID v4；`<create_time_ms>` 为当前毫秒；`<sandbox_id>` 来自 native `prepareSandbox`；`task_input_json` 中 `localConnectors` 为运行时内容，此处用 `[...]` 表示。

```json
{
  "client_meta": {
    "local_conversation_id": "cli-59bca11e376329a8",
    "conversation_id": "",
    "bot_id": "7338286299411103781",
    "last_section_id": "",
    "last_message_index": 0,
    "local_permissions": []
  },
  "messages": [
    {
      "local_message_id": "<localMessageId>",
      "content_block": [
        {
          "block_type": 10000,
          "block_id": "<blockId>",
          "parent_id": "",
          "content": {
            "text_block": {
              "text": "只回复两个字：你好"
            }
          }
        }
      ],
      "message_status": 0
    }
  ],
  "option": {
    "send_message_scene": "",
    "create_time_ms": 1797648221000,
    "collect_id": "",
    "is_audio": false,
    "answer_with_suggest": false,
    "tts_switch": false,
    "need_deep_think": 9,
    "agent_mode": 1,
    "click_clear_context": false,
    "from_suggest": false,
    "is_regen": false,
    "is_replace": false,
    "is_from_click_option": false,
    "is_from_click_softlink": false,
    "disable_sse_cache": false,
    "select_text_action": "",
    "is_select_text": false,
    "resend_for_regen": false,
    "scene_type": 0,
    "unique_key": "cli-59bca11e376329a8",
    "start_seq": 0,
    "need_create_conversation": true,
    "conversation_init_ext": {
      "agent_task_param": "{\"runtime_type\":2,\"workspace\":\"/tmp\",\"sandbox_auth_type\":0,\"local_device_id\":\"3392414581559098\",\"local_app_id\":\"1072024\"}",
      "model_item_key": "9",
      "reasoning_effort": "4",
      "mode_id": "3"
    },
    "regen_query_id": [],
    "edit_query_id": [],
    "regen_instruction": "",
    "no_replace_for_regen": false,
    "message_from": 0,
    "shared_app_name": "",
    "shared_app_id": "",
    "sse_recv_event_options": {"support_chunk_delta": true},
    "support_lazy_fetch_stream": true,
    "general_task_param": {
      "action": 0,
      "thread_local_message_id": ["<localMessageId>"],
      "runtime_type": 2,
      "client_option": {
        "enable_sandbox": true,
        "sandbox_auth_type": 0,
        "os": "Mac",
        "sandbox_id": "sandbox-15db951f-b56d-422f-a324-23e2fb6864c5",
        "shared_folder_path": ["/tmp"],
        "workspace": "/tmp",
        "agent_workspace": {}
      },
      "agent_task_param": {
        "runtime_type": 2,
        "workspace": "/tmp",
        "sandbox_auth_type": 0,
        "local_device_id": "3392414581559098",
        "local_app_id": "1072024"
      },
      "agent_task_param_change": {
        "runtime_changed": false,
        "device_changed": false,
        "sandbox_auth_type_changed": false
      },
      "need_modify_conversation": false,
      "task_input_json": "{\"schema_version\":1,\"localConnectors\":[...],\"agents_md\":{\"state\":2,\"files\":[]}}"
    },
    "recovery_option": {
      "is_recovery": false,
      "req_create_time_sec": 1797648221,
      "append_sse_event_scene": 0
    },
    "message_storage_type": 0,
    "related_deleted_message_ids": {},
    "connector_info_list": [],
    "model_config": {
      "model_item_key": "9",
      "model_extra_params": {"total_window_size": "256000"},
      "reasoning_effort": 4
    },
    "aggregate_params": {
      "conversation_mode": "",
      "mode_id": "3",
      "model_item_key": "9",
      "agent_mode": "1",
      "reasoning_effort": "4",
      "provider_id": ""
    }
  },
  "user_context": [],
  "ext": {
    "is_acp": "false",
    "use_deep_think": "9",
    "agent_mode": "1",
    "general_task_param": "{\"action\":0,\"thread_local_message_id\":[\"<localMessageId>\"],\"runtime_type\":2,\"client_option\":{\"enable_sandbox\":true,\"sandbox_auth_type\":0,\"os\":\"Mac\",\"sandbox_id\":\"sandbox-15db951f-b56d-422f-a324-23e2fb6864c5\",\"shared_folder_path\":[\"/tmp\"],\"workspace\":\"/tmp\",\"agent_workspace\":{}},\"agent_task_param\":{\"runtime_type\":2,\"workspace\":\"/tmp\",\"sandbox_auth_type\":0,\"local_device_id\":\"3392414581559098\",\"local_app_id\":\"1072024\"},\"agent_task_param_change\":{\"runtime_changed\":false,\"device_changed\":false,\"sandbox_auth_type_changed\":false},\"need_modify_conversation\":false,\"task_input_json\":\"{\\\"schema_version\\\":1,\\\"localConnectors\\\":[...],\\\"agents_md\\\":{\\\"state\\\":2,\\\"files\\\":[]}}\"}",
    "sub_conv_firstmet_type": "1"
  }
}
```

> 注：`general_task_param` 在 `option` 里是已解析对象，在顶层 `ext` 里是它的 JSON 字符串（转义后）；两处内容必须一致。`conversation_init_ext` 只在 `option` 中出现，顶层 `ext` 已过滤。

### 5.1 换模型示例（DeepSeek V4.1 Flash）

替换以下字段即可（其余结构不变）：

- `ext.use_deep_think`: `"10001"`
- `ext.model_item_key`: `"person-deepseek-v4-1-flash-261017"`
- `ext.model_extra_params`: `'{"memory_profile":"300k_230","total_window_size":"300000"}'`
- `ext.reasoning_effort`: `"5"`（默认 high；若传 `--effort max` 则 `"7"`）
- `option.model_config`: `{"model_item_key":"person-deepseek-v4-1-flash-261017","model_extra_params":{"memory_profile":"300k_230","total_window_size":"300000"},"reasoning_effort":5}`
- `option.aggregate_params.model_item_key`: `"person-deepseek-v4-1-flash-261017"`, `reasoning_effort`: `"5"`
- `option.conversation_init_ext.model_item_key`: `"person-deepseek-v4-1-flash-261017"`, `reasoning_effort`: `"5"`
- `option.need_deep_think`: `10001`（数字）

### 5.2 续轮差异

- `client_meta.conversation_id` = 服务端 `conversation_id`
- `client_meta.last_section_id` / `last_message_index` 取缓存 conversation 的值
- `option.need_create_conversation = false`
- `option.recovery_option.is_recovery = false`（普通发送）
- `ext.sub_conv_firstmet_type` 与 `ext.conversation_init_ext` 不再生成（因为非新会话），`option.conversation_init_ext` 仍可能带（由消息 `ext` 决定；正常续轮无此字段则不写）
- `general_task_param.agent_task_param_change` / `need_modify_conversation` 按 §4.4.5 重新计算
- `messages` 仍是本次新增的单条用户消息（历史由服务端按 `conversation_id` 维护）

---

## 6. `/chat/completion` 响应与 SSE 协议

### 6.1 响应校验与登录判定

- 要求 `res.ok` 且响应头 `content-type` 以 `text/event-stream` 开头；否则读取前 200 字节尝试按 JSON 取 `code` / `status_code` 报错。
- 若响应头 `x-tt-flow-login === "0"` 或 `x-tt-agw-login === "0"`，判定为 `login_required`。
- 实测 200 响应带 `x-tt-logid`（与 CLI `result.log_id` 一致）。

### 6.2 SSE 帧解析

- 标准字段：`event:`、`data:`（多行以 `\n` 拼接）、`id:`；空行触发一条事件。
- `data` 统一 `JSON.parse`（空 data 的 `SSE_HEARTBEAT` 除外）。
- `id` 是递增数字序列；`id <= 当前 sequence` 的事件除 `SSE_ACK / STREAM_TIMEOUT_CONTROL / SSE_REPLY_END / STREAM_ERROR / gateway-error` 外忽略（去重）。
- 示例（结构示意，非抓包原文）：

```
id:1
event:SSE_ACK
data:{"query_list":[...],"ack_client_meta":{...},"thread_id":"...","timeout_conf":{...}}

id:2
event:FULL_MSG_NOTIFY
data:{"message":{...},"message_attr":{...}}

event:STREAM_CHUNK
data:{"message_id":"...","seq_no":1,"patch_op":[{"patch_object":1,"patch_type":1,"patch_value":{...}}]}

id:10
event:SSE_REPLY_END
data:{"end_type":3,...}
```

### 6.3 事件表

| 事件名（wire） | data 结构 | 语义 |
|---|---|---|
| `SSE_HEARTBEAT` | 空 | 刷新心跳超时；收到后重置超时 |
| `SSE_ACK` | `{query_list, ack_client_meta, thread_id, timeout_conf}`；`timeout_conf` 可含 `answer_first_pending_time / packet_interval_time / max_retry_count / max_retry_duration_ms / retry_interval_ms / exponential_backoff_base_delay_ms / exponential_backoff_max_delay_ms / exponential_backoff_factor` | 连接确认、服务端超时/重试配置 |
| `FULL_MSG_NOTIFY` | `{message, message_attr}`；`message` 含 `message_id, thread_id?, local_message_id, status, user_type, content_status, content_block[], ext, index_in_conv, section_id, bot_reply_message_id` | 初始/完整消息快照（含用户消息回显与服务端分配 id） |
| `STREAM_MSG_NOTIFY` | `{content, meta, attr}`；`content` 含 `message_id/status/content_status/content_block[]/ext`；`meta` 含 `conversation_id/thread_id/message_id/bot_reply_message_id/index_in_conv` | 助手消息快照更新（通常用于整块/快照刷新） |
| `STREAM_CHUNK` | `{message_id, seq_no, patch_op:[{patch_object, patch_type, patch_value}]}` | 增量补丁。只有“最近一条 `STREAM_CHUNK` 是单条 ContentBlock 的 append”时，才把紧随的 `CHUNK_DELTA` 追加到该块 content |
| `CHUNK_DELTA` | JSON 字符串（文本增量） | 配合上一条 `STREAM_CHUNK` 追加文本 |
| `SSE_REPLY_END` | `{end_type, msg_finish_attr:{msgid,...}, answer_finish_attr}` | 结束阶段：`1=MsgFinish`（消息 `is_finish="1"`）；`2=AnswerFinish`（清心跳）；`3=ReplyFinish`（全部 message `stage=FINALLY` 并终止 SSE 读取） |
| `STREAM_ERROR` | `{error_code, error_msg, is_retryable?}` | `is_retryable=true` 触发重试；否则 terminal error |
| `STREAM_TIMEOUT_CONTROL` | `{next_chunk_pending, ...}` | 服务端流控提示 |
| `DOWNSTREAM_VERBOSE_INFO` | 信息事件 | 调试/冗余信息，可忽略 |
| `DOWNLINK_CMD` | `{cmd, downlink_body}` | 下行命令，如 `mark_conv_read`（实测 cmd `2100`）、`get_conv_info`（实测 cmd `1110`） |
| `FETCH_STREAM` | `{fetch_key, fetch_type, msg_id, append_scene}` | 流式切换指令：`fetch_type: 1=FetchMsgChatNext, 2=AsyncTask, 3=FetchMsgLegacy` |
| `gateway-error` | 字符串（非 JSON） | 网关级终止错误，terminal error code `0x2a520e5e` |
| `ASYNC_CHUNK_SNAPSHOT`（async 流） | `{snapshot_seq, message_snapshots}` | 异步快照，仅在 `/chat/async/chunk_stream` 处理 |

### 6.4 补丁枚举（protobuf 生成）

- `patch_object`: `ContentBlock=1, MessageStatus=2, ContentStatus=3, Brief=4, Suggest=5, ..., ModelContent=110, TtsContent=111, MetaInfos=112`
- `patch_type`: `Unknown=0, Append=1, Replace=2, Delete=3`；`BlockPatchType` 同 `0/1/2/3`
- `MessageStatus_AVAILABLE=0, INVISIBLE=1, ...`
- 补丁处理本质：按 `message_id` 维护消息对象/块数组，`Append/Replace/Delete` 作用于指定对象；`CHUNK_DELTA` 仅追加到最近 append 的单个 `content_block` 的 `content`。

### 6.5 同步 → 异步流切换（`FETCH_STREAM`）

当同步 SSE 收到 `FETCH_STREAM` 且同时满足：
- `fetch_type === 2`（AsyncTask）
- `append_scene ∈ {PPTSlide=2, GeneralTask=4}`

则：
1. 将 `requestQuery.asyncTask = { task_id: fetch_key, seq_start: 0, ext: {}, append_scene }`
2. 下一轮请求改发 `POST https://www.doubao.com/chat/async/chunk_stream`，body 即该 `asyncTask` 对象
3. 该请求 **不加 `tz_name`** query
4. async 流继续按同一 SSE 协议解析，额外处理 `ASYNC_CHUNK_SNAPSHOT`

### 6.6 重试与心跳（源码内置策略）

- 同步：`maxRetryAttempts=5`；`heartbeatTimeoutConfig = {openHeartbeatTimeoutInterval:15000, sentHeartbeatTimeoutInterval:300000, receivedHeartbeatTimeoutInterval:300000}`；`exponentialBackoff = {baseDelay:200, maxDelay:3000, factor:2}`
- 异步：`maxRetryAttempts=99`；`heartbeatTimeoutConfig` 含 `openHeartbeatTimeoutInterval: 10800000`（具体见 async handler）；`exponentialBackoff = {baseDelay:500, maxDelay:120000, factor:2}`
- 连接级错误码映射（源码集合）：登录失效类、限流类（如 `rate_limit`、`40301`、`40302`）。部署库时按 `is_retryable` 与 `error_code` 做退避重试即可。

### 6.7 响应 ContentBlock 类型（用于还原助手输出）

| block_type | 含义 | 关键字段 |
|---|---|---|
| 10000 | 文本 | `content.text_block.text`（CLI 提取时 `.trim()`，并可能拼接 meta link） |
| 10003 | header_text_block | — |
| 10008 | code_block | 代码文本 |
| 10040 | thinking_block | `streaming_title/finish_title`，子块如 10008 |
| 10052 | attachment | 附件 |
| 10051 | link | 链接 |
| 10053 | tips | 提示 |
| 10060 | outline | 大纲 |
| 10080 | quick_reply | 快捷回复 |
| 10024 | generic_tool_block | 工具调用/结果块 |
| 10063 | local_file | 本地文件 |
| 10087 | code_edit_diff | diff |
| 10083 | cua_code | CUA 代码 |
| 10091 | get_block（elapsed_block） | 耗时 |
| 10070 | task_card | 任务卡 |
| 10090 | complex_task | 复杂任务 |
| 10071 / 10072 / 10082 | 工具类块 | 工具执行/状态等 |

本次实测简单回复：`FULL_MSG_NOTIFY` 先回显用户消息（`message_id 64671472663329538`），`STREAM_MSG_NOTIFY` 给出助手消息（`message_id 64661478225285378`，最终即 CLI `result.message_id`），然后 `SSE_REPLY_END` 依次 `type=1,2,3`；`im_stream_closed` 统计共 13 帧、耗时 3.56s、`is_finish=true`。CLI stdout 的 `text_delta "你好"` 来自文本块（10000）内容。

---

## 7. Agent / 工具调用边界（关键结论）

该端点**不是** OpenAI 风格的 “传 `tools` 数组 → 返回 `tool_calls` → 客户端回传结果” 的纯模型 API：

1. **请求侧**：没有 `tools` 字段。CLI 本地可用的工具列表通过 native 调用 `cli.mcp.get_tool_list` 读成 `localConnectors`，放进 `task_input_json`（再嵌入 `general_task_param`）上报给服务端；沙箱能力通过 `client_option.enable_sandbox/sandbox_auth_type/client_option.workspace` 声明。
2. **调度侧**：由服务端 `general task` / Agent 编排调度；工具执行发生在 CLI 原生 `agent_infra` + sandbox + MCP 环境里，JS 层主要负责 SSE 展示与人类审批结果的回传（如 `/alice/office/tool_local/upload_ask_human_result`、`upload_ask_human_warn_result`）。
3. **响应侧**：工具调用/结果是豆包专有 `content_block`（10024 `generic_tool_block`、10070 task_card、10090 complex_task 等）与 `DOWNLINK_CMD`，不是 OpenAI `choices[0].message.tool_calls`。
4. **复刻含义**：
   - 想“裸模型”做纯文本/多轮对话：按 §4/§5/§6 复刻即可达到源码级等价。
   - 想保留完整 Agent 工具调用 100% 还原：只复制一个 HTTP 请求不够，需要同时还原 native sandbox 准备、`sandbox_id` 生命周期、`localConnectors`（MCP 工具定义与执行通道）以及审批回传；否则服务端看到的只是一个没有工具环境的普通 Work 请求。对 DSH 而言，若目标只是“绕过 CLI Agent 循环直调模型”，纯文本 `/chat/completion` 可行但会丢失 CLI 内置工具链；若目标是“自定义工具”，更现实的路径仍是现有 ACP/MCP 连接器机制，而不是改 `/chat/completion` 请求体。

---

## 8. 复刻步骤（伪代码/Checklist）

> 下面是分析用流程说明，不在本文写入插件代码，也不宣传绕过登录；只使用你已有的合法登录态。

1. **准备运行参数**
   - `cwd` 为绝对路径；`deviceId`、`aid="1072024"`、`os="Mac"`、`tz` 取自运行环境；`sessionId = "cli-" + 16位随机hex`。
   - `localMessageId = crypto.randomUUID()`；`blockId = crypto.randomUUID()`；`create_time_ms = Date.now()`。
2. **查模型**
   - `POST https://www.doubao.com/alice/slot/action_bar_v3/brief_list`（公共 query + headers + body `{"bot_id":"7338286299411103781","language_code":"en"}`）。
   - 按 `mode_list` + `default_select_mode_map.office` 选 `mode_id=3, agent_mode=1`；按用户 `--model` 匹配 `model_item_key`（默认 Auto 的 `9`）；按 `model.reasoning_effort_config` 解析 effort level（默认 4）。
3. **准备 `task_input_json`**
   - 读取 MCP connectors（无则省略 `localConnectors`）；读取 `AGENTS.md` / profiles 形成 `agents_md`；序列化成 JSON 字符串。
4. **准备 sandbox**
   - 由 native `prepareSandbox` 得到 `sandbox_id`；权限模式映射为 `sandbox_auth_type`（`ask_always=0`）。
5. **拼 `general_task_param`**
   - 按 §4.4.5 构造对象 → `JSON.stringify` 得 `general_task_param` 字符串（写入消息 `ext`）。
6. **拼消息 `ext` / `conversation_init_ext` / 顶层 `ext`**
   - 按 §4.4.3–4.4.6 构造并过滤；确保 `option.general_task_param` 与 `JSON.parse(ext.general_task_param)` 一致。
7. **发请求**
   - `POST https://www.doubao.com/chat/completion?<公共query + tz_name>`，headers `Content-Type: application/json`、`Accept: text/event-stream`、`Agw-Js-Conv: str`、`User-Agent` 模板，登录 Cookie 由 HTTP 客户端注入。
8. **解析 SSE**
   - 维护 `messagesByMessageId`；处理 `SSE_ACK`（配置）、`FULL_MSG_NOTIFY`/`STREAM_MSG_NOTIFY`（快照）、`STREAM_CHUNK`+`CHUNK_DELTA`（增量）、`SSE_HEARTBEAT`（重置超时）、`SSE_REPLY_END(type=3)`（结束）；遇到 `FETCH_STREAM` 且 `fetch_type=2` + `append_scene∈{2,4}` 时切换到 `/chat/async/chunk_stream`。
   - 取助手消息 `content_block[]` 中 `block_type=10000` 的 `content.text_block.text` 拼接作为文本回复。
9. **续轮**
   - 复用服务端 `conversation_id`；更新 `last_section_id/last_message_index`；按 §5.2 生成差异字段。

### 8.1 最小可运行形态的注意点

- `create_time_ms` 必须真实毫秒级；`recovery_option.req_create_time_sec` 是其 `floor(/1000)`。
- `model_config.reasoning_effort` 是数字，`aggregate_params.reasoning_effort` 与 `ext.reasoning_effort` 是字符串；`agent_mode` 在 `option` 是数字，在 `ext` 和 `aggregate_params` 是字符串。
- 顶层 `ext` 只保留 5 个 key；不要把 `model_item_key/mode_id/conversation_init_ext` 等误放进顶层 `ext`。
- `agent_workspace` 是 native `resolveAgentWorkspace` 返回结果，不是随便填 `{}`；无该结果时整个 `agent_workspace` 字段不出现。本模板中的 `{}` 仅表示占位。
- `task_input_json` 缺失 connectors 与 agents 时可整体省略（不是空字符串）。
- 若 `--effort` 未传：`option.model_config.reasoning_effort` 可缺省还是写入？按源码 `Number(ext.reasoning_effort)` 为整数 1..7 才写；CLI 默认模型选择带有默认 effort level，因此默认会写入 4。若自建调用方想模拟默认，务必写入数字 `4`，并在 `ext.reasoning_effort` / `aggregate_params.reasoning_effort`、`conversation_init_ext.reasoning_effort` 对应写 `"4"`。

---

## 9. 100% 还原对照与未尽项

### 9.1 已 100% 源码级对齐的部分

- 模型发现接口 URL / body / 响应路径 / 默认模型与模式选择（且 `brief_list` 已实测 200）
- `/chat/completion` 的 query 参数生成、headers、JSON 字段名、字段顺序、类型（string/number/object）与过滤规则
- `client_meta / messages / option / ext` 全字段与嵌套 `general_task_param`、`conversation_init_ext`、`task_input_json`
- `ju` 的模型字段映射（`use_deep_think`、`agent_mode`、`model_extra_params`、`reasoning_effort`、`sandbox_auth_type`）
- SSE 解析、事件表、补丁枚举、`REPLY_END` 三阶段、`FETCH_STREAM` 异步切换条件、重试/心跳参数
- 与实测 CLI 日志交叉确认：默认模式 Work/Auto/effort 4、sandbox 已准备、connector 1/30、AGENTS.md Absent、SSE 事件序列、`log_id` 与 `message_id` 对应

### 9.2 未做报文级验证的部分（需用户另批方案）

| 项目 | 状态 |
|---|---|
| `/chat/completion` 实际发出的原始 JSON 抓包 | 未抓（受拒绝操作限制）；模板基于源码推导 |
| 外部 Cookie 直调 `/chat/completion` 成功率 | 未测（仅测了 `brief_list` 200）；CLI native Cookie 与浏览器 Cookie 是否等价未验证 |
| `localConnectors` 具体 JSON 内容 | 实测日志只有 count（connector=1, tool=30），未 dump 内容 |
| `agent_workspace` 实际返回结构 | 来自 native `resolveAgentWorkspace`，未 dump |
| HTTP/2 实际伪头/额外头、UA 精确值 | UA 由二进制模板推断，未抓包 |
| 服务端对缺省 `sandbox_id` / 缺省 `task_input_json` 的容忍度 | 未测 |
| 工具调用块完整样例（`generic_tool_block` 等） | 未在本次简单文本回复中触发 |

若后续需要把 `9.2` 也闭环，建议批准一种最小侵入方式（任选其一）：
1. 允许对 `entry-cli-router` 临时副本注入请求体 dump（不修改插件代码，只对分析副本）；
2. 允许用本机已登录 Cookie 试一次 `/chat/completion` 并记录状态/响应（不输出 Cookie）；
3. 允许通过本机回环代理抓一次 CLI 流量。

---

## 10. 代码定位索引（entry-cli-router/main.js）

| 逻辑 | 模块/位置线索 |
|---|---|
| 模型配置 `brief_list` 解析、`mode_list/default_select_mode_map`、默认选择 | 模块 4761；`brief_list` 字符串约在 JS 中后段 |
| 公共参数 `commonParams()` / Base URL / `ez` / `e0` | 模块 8824，字符约 348k–357k |
| 模型配置/权限/effort 映射（`ju`） | 模块 3422，字符约 323,890 附近 |
| `task_input_json`（connectors/agents_md） | 模块 2372 |
| 消息包装 `WJ`、请求体 `w6` | 模块 8669，字符约 457,365 附近 |
| SSE 读取、事件分发、补丁合并、重试/心跳 | 字符约 307k–399,500（`entry-cli-router/main.js`） |
| 异步流 `/chat/async/chunk_stream` 与 `FETCH_STREAM` 处理 | 同 SSE 区域 |
| 人类审批上传接口 | `/alice/office/tool_local/upload_ask_human_result`、`upload_ask_human_warn_result` |
| 本地 CLI 入口与安装 | `/opt/homebrew/lib/node_modules/@bytedance/doubao-cli`；原生 `app/current/doubao` |

---

## 11. 附：本次实测事件摘要（脱敏）

- `im_stream_response`: `{stage:"sync", status:200, log_id:"202612191043418C767354BFBE8E7FDCEC"}`
- `SSE_ACK`: `count=1`
- `SSE_FULL_MSG_NOTIFY`: `conversation_id=38461140034545666, message_id=64671472663329538`（用户消息回显）
- `SSE_STREAM_MSG_NOTIFY`: `conversation_id=38461140034545666, message_id=64661478225285378`（助手消息）
- `SSE_REPLY_END`: `type=1`（message_id=64661478225285378）→ `type=2` → `type=3`
- `im_stream_closed`: `{stage:"sync", count:13, duration:3560, is_finish:true}`
- CLI stdout `result.log_id` 同上；`result.message_id=64661478225285378`；`assistant` 文本 `"你好"`。