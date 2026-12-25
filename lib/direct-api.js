/**
 * 豆包网页大模型接口直连客户端。
 *
 * 直连模式不经过 `doubao` CLI，而是带着登录 Cookie 直接请求豆包网页版使用的大模型接口：
 *   - 模型目录：POST /alice/slot/action_bar_v3/brief_list（读取 action_type=11 的模型菜单配置）；
 *   - 对话生成：POST /chat/completion（SSE 流式返回，支持真实思考块与正文增量）。
 *
 * 接口字段对齐官方客户端（豆包 CLI / 网页端）的请求结构：模型通过
 * option.model_config.model_item_key + model_extra_params + mode_id/agent_mode 指定，
 * 推理强度通过 1–7 的数字档位（none/minimal/low/medium/high/xhigh/max）传递。
 *
 * @module dsh-connect-doubao-cli/direct-api
 */

import { randomUUID } from 'node:crypto'
import { arch, release } from 'node:os'
import { DIRECT_BASE_URL, cookieValue } from './direct-auth.js'

/** 豆包网页端默认 bot id（与官方 CLI 一致）。 */
export const DIRECT_BOT_ID = '7338286299411103781'
/** 旧网页端接口版本（仅保留导出兼容；brief_list 也已对齐为 CLI 的 pc_version）。 */
export const DIRECT_PC_VERSION = '3.36.0'
/** 官方豆包 CLI（桌面端）的 aid；/chat/completion 与 brief_list 都使用它。 */
export const DIRECT_CHAT_AID = '1072024'
/** 官方豆包 CLI 2.41.1 的 pc_version / doubao_pc_version（从原生 UA 的 DoubaoCli/x.y.z 提取）。 */
export const DIRECT_CLI_PC_VERSION = '2.41.1'
/** 官方豆包 CLI 的 runtime_version（内嵌 Chromium/web runtime 版本，与 CLI 版本不同）。 */
export const DIRECT_CLI_RUNTIME_VERSION = '3.50.3'
/** 官方豆包 CLI 2.41.1 内嵌 Chromium 版本。 */
export const DIRECT_CLI_CHROMIUM_VERSION = '147.0.7727.149'
/** 兼容旧导出：CLI 客户端版本。 */
export const DIRECT_CLI_VERSION = DIRECT_CLI_PC_VERSION

/** 当前平台 → CLI query / UA 使用的平台描述。 */
export function buildCliPlatformInfo({ platform = process.platform, osRelease = release(), archName = arch() } = {}) {
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : platform
  const hostOs = platform === 'darwin' ? 'Mac' : platform === 'win32' ? 'Windows' : 'Linux'
  const osArch = archName === 'x64' ? 'x64' : archName === 'ia32' ? 'x86' : archName
  return { os, osVersion: String(osRelease ?? ''), osArch, hostOs }
}

/** 与官方 CLI native 层同模板的完整 User-Agent。 */
export function buildCliUserAgent({ platform = process.platform, chromiumVersion = DIRECT_CLI_CHROMIUM_VERSION, cliVersion = DIRECT_CLI_PC_VERSION } = {}) {
  const platformToken = platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64'
  const major = String(chromiumVersion).split('.')[0] || '147'
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 DoubaoCli/${cliVersion}`
}

/** 官方豆包 CLI 的 User-Agent（服务端按 UA + 平台版本识别桌面端客户端）。 */
export const DIRECT_CLI_USER_AGENT = buildCliUserAgent()
/** 推理强度档位：下标 + 1 即接口传的 reasoning_effort 数字。 */
export const EFFORT_LEVELS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** 官方客户端判定「登录已失效」的错误码（十六进制常量来自客户端源码）。 */
const LOGIN_REQUIRED_CODES = new Set([0x2a51ec61, 0x2a51ec66, 0x2a51ec74, 0x2a7070e1, 0x2a52137d, 0x2a521386])
const LOGIN_EXPIRED_PATTERN = /登录.{0,4}(过期|失效|异常)|未登录|请重新登录|login[^a-z]*(invalid|expired|required)|not[^a-z]*login/i
/** 官方客户端归类为 capacity_exceeded（限流/服务繁忙）的错误码：710022004、710012007。 */
const RATE_LIMIT_CODES = new Set([0x2a521374, 0x2a51ec67])
/** 官方 CLI 归类为 permission_denied（Access denied / 没有访问权限）的错误码。 */
const PERMISSION_DENIED_CODES = new Set([
  710012e3, 0x2a520c05, 0x2a51ec6c, 0x2a521375, 0x2a52137a, 0x2a52137b, 0x2a521380,
  0x2a521372, 0x2a521381, 0x2a521373, 0x27fea5c7, 0x2a51ec68, 0x2a51ec69, 0x2a51ec6a,
  0x2a51ec6b, 0x2a51ec9c, 0x2a51ec9d, 0x2a51ec9e, 0x2a706975, 0x2a70b795, 0x2a707530,
  0x2a70c350, 0x2a70846a,
])
/** 触发风控/验证码的错误码（常见于请求过频或指纹异常）。 */
const RISK_CONTROL_PATTERN = /验证码|风控|verify|captcha|too many|rate limit/i
/** 服务端频率限制（常见文案「当前服务访问频繁，请稍后重试」）或 HTTP 429。 */
const RATE_LIMIT_PATTERN = /访问频繁|请求频繁|操作频繁|过于频繁|稍后重试|too many|rate[-\s]?limit/i
/** 限流时自动重试的等待时间（毫秒）：最多重试 3 次（共约 50 秒）。 */
const DEFAULT_RATE_LIMIT_RETRY_DELAYS_MS = [5000, 15000, 30000]
/** 一次限流失败后，同一客户端后续请求（含标题生成、时间线摘要等旁路调用）先等待的冷却时间。 */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 15000
/** 服务端 Retry-After 头的最大生效等待时间，避免异常值把单次任务拖到超时。 */
const MAX_RETRY_AFTER_MS = 60000

/** 直连接口错误。 */
export class DirectApiError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number, loginRequired?: boolean, riskControl?: boolean, rateLimited?: boolean, permissionDenied?: boolean, retryAfterMs?: number }} [options]
   */
  constructor(message, { code = '', status = 0, loginRequired = false, riskControl = false, rateLimited = false, permissionDenied = false, retryAfterMs = 0 } = {}) {
    super(message)
    this.name = 'DirectApiError'
    this.code = String(code ?? '')
    this.status = status
    this.loginRequired = loginRequired
    this.riskControl = riskControl
    this.rateLimited = rateLimited
    this.permissionDenied = permissionDenied
    this.retryAfterMs = retryAfterMs
  }
}

/** 读取响应头 Retry-After（秒数或 HTTP 日期），返回毫秒（0 表示未提供或无效）。 */
export function parseRetryAfterMs(headers, nowMs = Date.now()) {
  const raw = headers?.get?.('retry-after')
  if (raw === null || raw === undefined) return 0
  const text = String(raw).trim()
  if (text === '') return 0
  const seconds = Number(text)
  if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1000)))
  const date = Date.parse(text)
  if (Number.isFinite(date)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - nowMs))
  return 0
}

/** 判断错误码/文案是否表示登录已失效。 */
export function isLoginRequiredCode(code, message = '') {
  const num = Number(code)
  if (Number.isFinite(num) && LOGIN_REQUIRED_CODES.has(num)) return true
  return typeof message === 'string' && LOGIN_EXPIRED_PATTERN.test(message)
}

/** 判断服务端 extra.decision 是否来自 shark_admin 风控验证（实际不是频率限制）。 */
function parseSharkVerify(extra) {
  if (extra === null || typeof extra !== 'object') return undefined
  const raw = extra.decision ?? extra.extra?.decision
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const decision = JSON.parse(raw)
    if (decision !== null && typeof decision === 'object') {
      if (decision.from === 'shark_admin' && (decision.type === 'verify' || decision.subtype)) {
        return String(decision.subtype || decision.type || 'verify')
      }
      if (decision.type === 'verify') return String(decision.subtype || decision.type)
    }
  } catch {
    if (/shark_admin/.test(raw) && /verify/.test(raw)) return 'verify'
  }
  return undefined
}

function toApiError(code, message, status = 0, extra = undefined) {
  const codeText = code === undefined || code === null ? '' : String(code)
  const text = message === undefined || message === null ? '' : String(message)
  const loginRequired = isLoginRequiredCode(codeText, text)
  const raw = text || (codeText !== '' ? `code ${codeText}` : '未知错误')
  if (loginRequired) {
    return new DirectApiError(`豆包直连登录已失效（${raw}）`, {
      code: codeText !== '' ? codeText : 'DIRECT_LOGIN_REQUIRED',
      status,
      loginRequired: true,
    })
  }
  const sharkVerify = parseSharkVerify(extra)
  if (sharkVerify !== undefined) {
    return new DirectApiError(`豆包直连触发服务端风控验证（shark_admin / ${sharkVerify}）`, {
      code: codeText !== '' ? codeText : 'DIRECT_VERIFY_REQUIRED',
      status,
      riskControl: true,
    })
  }
  const riskControl = RISK_CONTROL_PATTERN.test(text)
  const codeNum = Number(codeText)
  if (status === 429 || (Number.isFinite(codeNum) && RATE_LIMIT_CODES.has(codeNum)) || RATE_LIMIT_PATTERN.test(text)) {
    return new DirectApiError(`豆包直连接口限流（${raw}）`, {
      code: codeText !== '' ? codeText : 'RATE_LIMITED',
      status,
      riskControl,
      rateLimited: true,
    })
  }
  if (status === 403 || (Number.isFinite(codeNum) && PERMISSION_DENIED_CODES.has(codeNum))) {
    return new DirectApiError(`豆包直连接口拒绝访问（${raw}）`, {
      code: codeText !== '' ? codeText : 'PERMISSION_DENIED',
      status,
      riskControl,
      permissionDenied: true,
    })
  }
  return new DirectApiError(raw, {
    code: codeText,
    status,
    riskControl,
  })
}

/** 推理强度名称 → 接口数字档位（不在档位表里返回 undefined）。 */
export function effortToNumber(effort) {
  const index = EFFORT_LEVELS.indexOf(String(effort ?? ''))
  return index >= 0 ? index + 1 : undefined
}

/** 接口数字档位 → 推理强度名称。 */
export function effortFromNumber(level) {
  const num = Number(level)
  return Number.isInteger(num) && num >= 1 && num <= EFFORT_LEVELS.length ? EFFORT_LEVELS[num - 1] : undefined
}

/**
 * 构造与官方豆包 CLI 2.41.1 一致的公共 query 参数（e4 顺序；空 channel 被过滤）。
 * brief_list 与 /chat/completion 共用同一套 CLI 指纹，只有 /chat/completion 额外加 tz_name。
 * @param {{ deviceId?: string, fp?: string }} [device] - 设备参数。
 * @returns {URLSearchParams}
 */
function buildCliQueryParams(device = {}) {
  const info = buildCliPlatformInfo()
  const deviceId = String(device?.deviceId ?? '')
  const fp = deviceId !== '' ? `verify_${deviceId}` : String(device?.fp ?? '')
  const params = new URLSearchParams()
  const set = (key, value) => params.set(key, String(value))
  set('version_code', '20800')
  set('language', 'zh')
  set('device_platform', 'web') // runtime 非空时 CLI 把 device_platform 改为 web，原值写入 doubao_device_platform
  set('os', info.os)
  if (info.osVersion !== '') set('os_version', info.osVersion)
  if (info.osArch !== '') set('os_arch', info.osArch)
  set('doubao_device_platform', 'desktop')
  set('aid', DIRECT_CHAT_AID)
  set('real_aid', DIRECT_CHAT_AID)
  set('pkg_type', 'inhouse_version')
  set('device_id', deviceId)
  set('pc_version', DIRECT_CLI_PC_VERSION)
  set('doubao_pc_version', DIRECT_CLI_PC_VERSION)
  set('region', 'CN')
  set('sys_region', 'CN')
  set('samantha_web', '1')
  set('web_platform', 'desktop')
  set('use-olympus-account', '1')
  set('runtime', 'web')
  set('runtime_version', DIRECT_CLI_RUNTIME_VERSION)
  set('client_platform', 'pc_client')
  set('chromium_version', DIRECT_CLI_CHROMIUM_VERSION)
  if (typeof device?.channel === 'string' && device.channel !== '') set('channel', device.channel)
  if (fp !== '') set('fp', fp)
  return params
}

/** brief_list 的 CLI 公共 query 参数（不含 tz_name）。 */
export function buildQueryParams(device = {}) {
  return buildCliQueryParams(device)
}

/**
 * /chat/completion 的 query 参数：公共参数 + CLI 在 SSE 请求上追加的 tz_name。
 * @param {{ deviceId?: string, fp?: string }} [device] - 设备参数。
 * @returns {URLSearchParams}
 */
export function buildChatQueryParams(device = {}) {
  const params = buildCliQueryParams(device)
  let tz = ''
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch { tz = '' }
  params.set('tz_name', tz || 'Asia/Shanghai')
  return params
}

function sameId(a, b) {
  return a !== undefined && a !== null && b !== undefined && b !== null && String(a) !== '' && String(a) === String(b)
}

function stringifyExtraParams(raw) {
  const out = {}
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        out[key] = String(value)
      }
    }
  }
  return out
}

/** 官方客户端判定登录失效的方式之一：响应头 x-tt-flow-login（或 x-tt-agw-login）为 "0"。 */
function isLoginExpiredHeader(headers) {
  if (headers === null || headers === undefined || typeof headers.get !== 'function') return false
  const value = headers.get('x-tt-flow-login') ?? headers.get('x-tt-agw-login')
  return value !== null && value !== undefined && String(value).trim() === '0'
}

/** 按官方客户端逻辑，用 { model_item_key, item_id } 或字符串引用在模型列表里找默认模型。 */
function findModelByRef(models, ref) {
  if (ref === undefined || ref === null) return undefined
  if (typeof ref === 'string' || typeof ref === 'number') {
    const text = String(ref).trim()
    if (text === '') return undefined
    return models.find(model => model.id === text) ?? models.find(model => model.itemId === text)
  }
  if (typeof ref === 'object') {
    const key = ref.model_item_key
    if (key !== undefined && key !== null && String(key).trim() !== '') {
      const found = models.find(model => model.id === String(key).trim())
      if (found !== undefined) return found
    }
    const itemId = ref.item_id
    if (itemId !== undefined && itemId !== null && String(itemId).trim() !== '') {
      return models.find(model => model.itemId === String(itemId).trim())
    }
  }
  return undefined
}

function modelOptionOf(item, mode, defaultValue = {}) {
  if (item === null || typeof item !== 'object') return undefined
  const { defaultId, rememberedEffort } = defaultValue
  const itemId = item.item_id === undefined || item.item_id === null ? '' : String(item.item_id)
  const modelItemKey = item.model_item_key !== undefined && item.model_item_key !== null && String(item.model_item_key) !== ''
    ? String(item.model_item_key)
    : undefined
  const id = modelItemKey ?? itemId
  if (id === '') return undefined
  const extraParams = stringifyExtraParams(item.model_extra_params)
  const effortConfig = item.reasoning_effort_config
  const optionList = Array.isArray(effortConfig?.option_list) ? effortConfig.option_list : []
  const efforts = []
  for (const option of optionList) {
    const name = effortFromNumber(option?.level)
    if (name !== undefined && !efforts.includes(name)) efforts.push(name)
  }
  const defaultLevel = effortFromNumber(effortConfig?.default_level)
  // 与官方客户端一致：default_level 不在可选档位里时回落到第一档；会话记住的强度优先。
  let defaultEffort = defaultLevel !== undefined && efforts.includes(defaultLevel) ? defaultLevel : efforts[0]
  if (rememberedEffort !== undefined && efforts.includes(rememberedEffort)) defaultEffort = rememberedEffort
  const agentModeRaw = mode?.agent_mode ?? item.agent_mode
  return {
    id,
    name: itemId === '9' ? 'Auto' : (typeof item.name === 'string' && item.name !== '' ? item.name : id),
    isDefault: defaultId !== undefined && sameId(id, defaultId),
    efforts,
    defaultEffort,
    available: item.subscribe_config?.need_upgrade !== true,
    itemId,
    modelItemKey,
    modelExtraParams: extraParams,
    modeId: mode?.mode_id !== undefined && mode?.mode_id !== null ? String(mode.mode_id) : '',
    agentMode: agentModeRaw === undefined || agentModeRaw === null ? '' : agentModeRaw,
  }
}

/**
 * 解析 /alice/slot/action_bar_v3/brief_list 的响应，得到与 `doubao model list --json`
 * 同构的模型目录（并额外带上直连请求需要的 modelItemKey / modelExtraParams / modeId / agentMode）。
 *
 * @param {any} payload - 接口 JSON。
 * @returns {Array<Record<string, any>>}
 */
export function parseActionBarModels(payload) {
  const root = payload?.data ?? payload ?? {}
  let entryList = Array.isArray(root?.entry_list) ? root.entry_list : undefined
  if (entryList === undefined) entryList = Array.isArray(root?.data?.entry_list) ? root.data.entry_list : []
  const entry = entryList.find(item => Number(item?.action_type) === 11
    && (Number(item?.active_switch_conf?.switch_type) === 1
      || item?.action_bar_key === 'coco_deep_thinking'
      || (item?.active_switch_conf?.menu_conf_v2 !== null && item?.active_switch_conf?.menu_conf_v2 !== undefined)
      || (item?.active_switch_conf?.menu_conf !== null && item?.active_switch_conf?.menu_conf !== undefined)))
  const conf = entry?.active_switch_conf
  if (conf === null || typeof conf !== 'object') return []

  if (conf.use_menu_conf_v2 === true) {
    const menu = conf.menu_conf_v2 ?? {}
    const modes = Array.isArray(menu.mode_list?.item_list) ? menu.mode_list.item_list : []
    const modeMap = menu.default_select_mode_map ?? {}
    // 优先 new_office（网页版当前模式），其次 office；都没有再退回 mode_id=0 / agent_mode=1 / 第一个模式
    const preferredModeIds = [modeMap?.new_office?.mode_id, modeMap?.office?.mode_id].filter(value => value !== undefined)
    let mode
    for (const id of preferredModeIds) {
      mode = modes.find(item => sameId(item?.mode_id, id))
      if (mode !== undefined) break
    }
    if (mode === undefined) mode = modes.find(item => sameId(item?.mode_id, '0')) ?? modes.find(item => Number(item?.agent_mode) === 1) ?? modes[0]
    let rawModels
    const useModeModelList = menu.use_mode_model_list === true
    if (useModeModelList) {
      rawModels = modes.find(item => mode !== undefined && sameId(item?.mode_id, mode?.mode_id))?.model_list?.item_list
    }
    if (!Array.isArray(rawModels)) rawModels = menu.model_list?.item_list
    if (!Array.isArray(rawModels)) rawModels = []
    // 官方客户端在 use_mode_model_list=true 时直接用模式自带模型列表，不再按 support_models 过滤。
    if (!useModeModelList && mode !== undefined && Array.isArray(mode.support_models) && mode.support_models.length > 0) {
      rawModels = rawModels.filter(item => mode.support_models.some((support) => {
        if (support?.model_item_key !== undefined && support?.model_item_key !== null
          && sameId(support.model_item_key, item?.model_item_key)) return true
        if (support?.item_id !== undefined && support?.item_id !== null && sameId(support.item_id, item?.item_id)) return true
        return support?.model_item_key === undefined && support?.item_id === undefined && sameId(support, item?.model_item_key ?? item?.item_id)
      }))
    }
    const modeKey = String(mode?.mode_id ?? '0')
    const switchMemory = conf.switch_memory_v2 ?? root.switch_memory_v2 ?? {}
    // 官方客户端默认模型来源：switch_memory_v2.default_select_model_by_mode_id[modeId] → 当前模式 default_model → 首个模型；
    // 旧字段 menu.default_select_model_by_mode_id / menu.default_model 仅作兼容兜底。
    const defaultRefs = [
      switchMemory?.default_select_model_by_mode_id?.[modeKey],
      mode?.default_model,
      menu.default_select_model_by_mode_id?.[modeKey],
      menu.default_model,
    ]
    // 官方客户端会话级记住的推理强度（1~7），对当前模型同样可选时优先于模型自身默认档位。
    const rememberedEffort = effortFromNumber(switchMemory?.default_reasoning_effort)
    const models = rawModels.map(item => modelOptionOf(item, mode, { defaultId: undefined, rememberedEffort })).filter(Boolean)
    let defaultModel
    for (const ref of defaultRefs) {
      defaultModel = findModelByRef(models, ref)
      if (defaultModel !== undefined) break
    }
    if (defaultModel === undefined) defaultModel = models[0]
    if (defaultModel !== undefined) defaultModel.isDefault = true
    return models
  }

  const legacyList = Array.isArray(conf.menu_conf?.item_list) ? conf.menu_conf.item_list : []
  const models = legacyList.map(item => modelOptionOf(item, undefined, undefined)).filter(Boolean)
  if (models.length > 0 && !models.some(model => model.isDefault)) models[0].isDefault = true
  return models
}

/** 直连模式固定使用 Chat 模式（agent_mode=2）。Work/Task 模式（agent_mode=1）会启用豆包服务端的
 *  云沙箱/内置 Bash/云盘文件工具并自行跑完整工具循环，模型不会按 DSH 的文本标签协议调用本地工具，
 *  还会误以为运行在豆包 Linux 沙箱中、看不到用户本机项目；Chat 模式下模型只做纯对话，
 *  由适配器通过 `<dsh_tool_call>` 标签把工具调用交给 DSH 在本地执行。 */
export const DIRECT_AGENT_MODE = '2'

/**
 * 构造与官方豆包 CLI 2.41.1 `w6` 同形的 /chat/completion 请求体（无状态单轮：
 * 把压平后的整段提示词作为一条用户消息）。agent_mode 固定 Chat `2`，避免服务端云沙箱；
 * 其余字段——client_meta / option / general_task_param / ext——按 CLI 源码逐字段生成。
 *
 * @param {object} input
 * @param {string} input.text - 完整提示词。
 * @param {Record<string, any>} [input.model] - 模型条目（parseActionBarModels 的产物或 { id }）。
 * @param {string} [input.effort] - DSH 选定的推理强度名称。
 * @param {{ deviceId?: string, fp?: string }} [input.device] - 设备参数。
 * @param {number} [input.now] - 时间戳（测试用）。
 * @param {() => string} [input.uuid] - id 生成器（测试用）。
 * @param {string} [input.workspace] - general_task_param 里的工作目录（默认 process.cwd()）。
 * @param {number} [input.sandboxAuthType] - CLI permission → sandbox_auth_type（默认 0 ask_always）。
 */
export function buildCompletionPayload({ text, model, effort, device = {}, now = Date.now(), uuid = randomUUID, workspace = '', sandboxAuthType = 0 } = {}) {
  const item = model ?? {}
  const itemId = item.itemId !== undefined && item.itemId !== null && String(item.itemId) !== '' ? String(item.itemId) : ''
  const modelItemKey = item.modelItemKey !== undefined && item.modelItemKey !== null && String(item.modelItemKey) !== ''
    ? String(item.modelItemKey)
    : (item.id !== undefined && item.id !== null && String(item.id) !== '' ? String(item.id) : '')
  const extraParams = item.modelExtraParams !== null && typeof item.modelExtraParams === 'object' ? item.modelExtraParams : {}
  const modeId = item.modeId !== undefined && item.modeId !== null ? String(item.modeId) : ''
  const agentMode = DIRECT_AGENT_MODE
  const effortNum = effortToNumber(effort)
  const deepThink = itemId !== '' && Number(itemId) > 0 ? String(Number(itemId)) : '4'
  const deviceId = String(device?.deviceId ?? '')
  const hostInfo = buildCliPlatformInfo()
  const workspaceDir = typeof workspace === 'string' && workspace.trim() !== '' ? workspace : process.cwd()
  const permission = Number.isFinite(Number(sandboxAuthType)) ? Number(sandboxAuthType) : 0
  // 与官方 CLI 一致：local_conversation_id 与 unique_key 使用同一个本地 sessionId；两个 UUID 独立生成。
  const localConversationId = `cli-${uuid().replace(/-/g, '').slice(0, 16)}`
  const localMessageId = uuid()
  const blockId = uuid()

  const taskParam = {
    runtime_type: 2,
    workspace: workspaceDir,
    sandbox_auth_type: permission,
    local_device_id: deviceId,
    local_app_id: DIRECT_CHAT_AID,
  }
  const taskInputJson = JSON.stringify({ schema_version: 1, agents_md: { state: 2, files: [] } })
  const generalTaskParam = {
    action: 0,
    thread_local_message_id: [localMessageId],
    runtime_type: 2,
    client_option: {
      enable_sandbox: true,
      sandbox_auth_type: permission,
      os: hostInfo.hostOs,
      shared_folder_path: [workspaceDir],
      workspace: workspaceDir,
    },
    agent_task_param: taskParam,
    agent_task_param_change: {
      runtime_changed: false,
      device_changed: false,
      sandbox_auth_type_changed: false,
    },
    need_modify_conversation: false,
    task_input_json: taskInputJson,
  }
  const generalTaskParamJson = JSON.stringify(generalTaskParam)

  // 官方 `ju` 生成的消息 ext；新会话附带 sub_conv_firstmet_type 与 conversation_init_ext（JSON 字符串）。
  const conversationInitExt = { agent_task_param: JSON.stringify(taskParam) }
  if (modelItemKey !== '') conversationInitExt.model_item_key = modelItemKey
  if (effortNum !== undefined) conversationInitExt.reasoning_effort = String(effortNum)
  if (modeId !== '') conversationInitExt.mode_id = modeId

  const messageExt = {
    is_acp: 'false',
    use_deep_think: deepThink,
    agent_mode: agentMode,
    ...(modeId !== '' ? { mode_id: modeId } : {}),
    ...(modelItemKey !== '' ? { model_item_key: modelItemKey, model_extra_params: JSON.stringify(extraParams) } : {}),
    ...(effortNum !== undefined ? { reasoning_effort: String(effortNum) } : {}),
    general_task_param: generalTaskParamJson,
    sub_conv_firstmet_type: '1',
    conversation_init_ext: JSON.stringify(conversationInitExt),
  }
  // 顶层 ext = 消息 ext 过滤掉模型相关键（与 CLI w6 的过滤集合一致）。
  const extFilteredKeys = new Set([
    'model_item_key', 'model_extra_params', 'reasoning_effort', 'mode_id',
    'conversation_mode', 'conversation_init_ext', 'no_replace_for_regen',
  ])
  const ext = Object.fromEntries(Object.entries(messageExt).filter(([key]) => !extFilteredKeys.has(key)))

  // model_extra_params 需要是对象（CLI w6 会把 ext 里的 JSON 字符串解析成对象）。
  const modelConfig = { model_item_key: modelItemKey, model_extra_params: extraParams }
  if (effortNum !== undefined) modelConfig.reasoning_effort = effortNum

  const option = {
    send_message_scene: '',
    create_time_ms: now,
    collect_id: '',
    is_audio: false,
    answer_with_suggest: false,
    tts_switch: false,
    need_deep_think: Number.isInteger(Number(deepThink)) && Number(deepThink) > 0 ? Number(deepThink) : 0,
    ...(agentMode !== '' ? { agent_mode: Number(agentMode) } : {}),
    click_clear_context: false,
    from_suggest: false,
    is_regen: false,
    is_replace: false,
    is_from_click_option: false,
    is_from_click_softlink: false,
    disable_sse_cache: false,
    select_text_action: '',
    is_select_text: false,
    resend_for_regen: false,
    scene_type: 0,
    unique_key: localConversationId,
    start_seq: 0,
    need_create_conversation: true,
    conversation_init_ext: conversationInitExt,
    regen_query_id: [],
    edit_query_id: [],
    regen_instruction: '',
    no_replace_for_regen: false,
    message_from: 0,
    shared_app_name: '',
    shared_app_id: '',
    sse_recv_event_options: { support_chunk_delta: true },
    support_lazy_fetch_stream: true,
    general_task_param: generalTaskParam,
    recovery_option: {
      is_recovery: false,
      req_create_time_sec: Math.floor(now / 1000),
      append_sse_event_scene: 0,
    },
    message_storage_type: 0,
    related_deleted_message_ids: {},
    connector_info_list: [],
    model_config: modelConfig,
    aggregate_params: {
      conversation_mode: '',
      mode_id: modeId,
      model_item_key: modelItemKey,
      agent_mode: agentMode,
      reasoning_effort: effortNum === undefined ? '' : String(effortNum),
      provider_id: typeof extraParams.provider_id === 'string' ? extraParams.provider_id : '',
    },
  }

  return {
    client_meta: {
      local_conversation_id: localConversationId,
      conversation_id: '',
      bot_id: DIRECT_BOT_ID,
      last_section_id: '',
      last_message_index: 0,
      local_permissions: [],
    },
    messages: [{
      local_message_id: localMessageId,
      content_block: [{
        block_type: 10000,
        block_id: blockId,
        parent_id: '',
        content: { text_block: { text: String(text ?? '') } },
      }],
      message_status: 0,
    }],
    option,
    user_context: [],
    ext,
  }
}

/**
 * 解析单个 SSE 事件块（以空行分隔的一段文本）。
 * @param {string} block
 * @returns {{ event: string, data: string } | undefined}
 */
export function parseSseBlock(block) {
  let event = ''
  const dataLines = []
  for (const line of String(block ?? '').split(/\r?\n/)) {
    if (line === '' || line.startsWith(':')) continue
    const index = line.indexOf(':')
    const field = index === -1 ? line : line.slice(0, index)
    let value = index === -1 ? '' : line.slice(index + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') dataLines.push(value)
  }
  if (dataLines.length === 0) return undefined
  return { event, data: dataLines.join('\n') }
}

/**
 * 创建 /chat/completion 的 SSE 增量解析状态机：
 *   - block_type=10040 两次切换进入/退出思考阶段，思考阶段内的 text_block 走 onThought；
 *   - block_type=10000 的 text_block.text、patch_op.content 里的 {"text"} 与紧凑 {"text"} 走 onText；
 *   - 工具/搜索/加载类 block 以进度文本回调 onProgress（仅作过程展示）。
 *
 * @param {object} [handlers]
 * @param {(delta: string) => void} [handlers.onText]
 * @param {(delta: string) => void} [handlers.onThought]
 * @param {(title: string) => void} [handlers.onThoughtTitle] - 思考标题块（thinking_block 的 streaming_title / finish_title）变化时回调。
 * @param {(text: string) => void} [handlers.onProgress]
 */
export function createStreamParser({ onText = () => {}, onThought = () => {}, onThoughtTitle = () => {}, onProgress = () => {} } = {}) {
  let thinkingCount = 0
  let inThinking = false
  let conversationId = ''
  /** 当前思考阶段已回调过的标题（标题变化才再发一次）。 */
  let thinkingTitle = ''

  const emit = (delta) => {
    if (typeof delta !== 'string' || delta === '') return
    if (inThinking) onThought(delta)
    else onText(delta)
  }

  const handleContentBlock = (block) => {
    if (block === null || typeof block !== 'object') return
    const blockType = Number(block.block_type ?? 0)
    const content = block.content ?? {}
    if (blockType === 10040) {
      thinkingCount += 1
      const entering = thinkingCount === 1
      inThinking = entering
      const blockTitle = content?.thinking_block ?? {}
      const finishTitle = typeof blockTitle.finish_title === 'string' ? blockTitle.finish_title.trim() : ''
      const streamingTitle = typeof blockTitle.streaming_title === 'string' ? blockTitle.streaming_title.trim() : ''
      const title = finishTitle !== '' ? finishTitle : streamingTitle
      if (entering) thinkingTitle = ''
      if (title !== '' && title !== thinkingTitle) {
        thinkingTitle = title
        onThoughtTitle(title)
      }
      if (!entering) thinkingTitle = ''
      return
    }
    if (blockType === 10000) {
      const text = content?.text_block?.text
      if (typeof text === 'string' && text !== '') emit(text)
      return
    }
    if (blockType === 10101) {
      const text = content?.loading_block?.text_loading?.text
      if (typeof text === 'string' && text !== '') onProgress(text)
      return
    }
    if (blockType === 10024) {
      const title = content?.generic_tool_block?.title
      if (typeof title === 'string' && title !== '') onProgress(`[工具] ${title}`)
      return
    }
    if (blockType === 10025) {
      const summary = content?.search_query_result_block?.summary
      if (typeof summary === 'string' && summary !== '') onProgress(`[搜索] ${summary}`)
    }
  }

  const processBlocks = (obj) => {
    for (const patch of Array.isArray(obj?.patch_op) ? obj.patch_op : []) {
      const blocks = patch?.patch_value?.content_block
      if (Array.isArray(blocks)) for (const block of blocks) handleContentBlock(block)
    }
    const nested = obj?.content?.content_block
    if (Array.isArray(nested)) for (const block of nested) handleContentBlock(block)
    if (Array.isArray(obj?.content_block)) for (const block of obj.content_block) handleContentBlock(block)
    if (Array.isArray(obj?.blocks)) for (const block of obj.blocks) handleContentBlock(block)
  }

  const handleObject = (obj, eventName) => {
    if (obj === null || typeof obj !== 'object') return
    if (eventName === 'gateway-error') {
      const code = obj.code ?? obj.error_code ?? ''
      const message = obj.message || obj.msg || JSON.stringify(obj).slice(0, 200)
      throw toApiError(code, `gateway-error: ${message}`, 0, obj.extra ?? obj)
    }
    if (eventName === 'SSE_ACK') {
      const cid = obj?.ack_client_meta?.conversation_id
      if (cid !== undefined && cid !== null && String(cid) !== '' && String(cid) !== '0') conversationId = String(cid)
      return
    }
    const errorCodeRaw = obj.error_code ?? obj.error?.code
    const errorCodeNum = errorCodeRaw === undefined || errorCodeRaw === null || errorCodeRaw === '' ? 0 : Number(errorCodeRaw)
    if (eventName === 'STREAM_ERROR' || (Number.isFinite(errorCodeNum) && errorCodeNum !== 0)) {
      const message = obj.error_msg || obj.error?.message || obj.msg || obj.message || ''
      throw toApiError(errorCodeRaw ?? '', eventName === 'STREAM_ERROR' ? (message || '流式响应返回错误') : message, 0, obj.extra ?? obj)
    }
    if (typeof obj.text === 'string') {
      emit(obj.text)
      return
    }
    processBlocks(obj)
    for (const patch of Array.isArray(obj.patch_op) ? obj.patch_op : []) {
      const pv = patch?.patch_value
      if (pv !== null && typeof pv === 'object' && typeof pv.content === 'string' && pv.content !== '') {
        try {
          const parsed = JSON.parse(pv.content)
          if (typeof parsed?.text === 'string') emit(parsed.text)
        } catch {
          // 非 JSON 的 patch 内容忽略
        }
      }
    }
  }

  const handleData = (rawData, eventName = '') => {
    const text = String(rawData ?? '').trim()
    if (text === '' || text === '[DONE]') return
    let obj
    try {
      obj = JSON.parse(text)
    } catch {
      return
    }
    if (Array.isArray(obj)) {
      for (const item of obj) handleObject(item, eventName)
      return
    }
    handleObject(obj, eventName)
  }

  return {
    handleBlock(rawBlock) {
      const parsed = parseSseBlock(rawBlock)
      if (parsed !== undefined) handleData(parsed.data, parsed.event)
    },
    handleData,
    finish() {
      return { conversationId, thinkingCount }
    },
    get conversationId() {
      return conversationId
    },
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 把直连错误转成给用户看的文案（登录失效/服务端限流时追加操作指引）。 */
export function formatDirectError(error) {
  const message = messageOf(error)
  if (error instanceof DirectApiError && error.loginRequired) {
    return `${message}。请在 DSH 设置 →「豆包 CLI」→「直连登录」重新扫码登录（或更新自动签到里的 Cookie）。`
  }
  if (error instanceof DirectApiError && error.riskControl && !error.rateLimited && !error.permissionDenied) {
    return `${message}。这是豆包服务端的风控验证，不是普通频率限制；请先在豆包网页或客户端完成验证，或重新扫码登录直连后再试。`
  }
  if (error instanceof DirectApiError && error.permissionDenied) {
    return `${message}。这是豆包服务端返回的访问权限/风控拒绝（与原版 CLI 的 permission_denied 同类），不是登录失效；请稍等后重试，持续出现可切换模型或先在本机原版 CLI 验证账号是否被限制。`
  }
  if (error instanceof DirectApiError && error.rateLimited) {
    return `${message}。这是豆包服务端对短时间内请求过多的限流提示，请稍等 30 秒–几分钟再试，或切换到其他模型；持续出现时请减少长工具链的连续调用。`
  }
  return message
}

/** 可被 AbortSignal 打断的 sleep；被中止时以 signal.reason（通常是 AbortError）拒绝。 */
function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortError = () => signal?.reason ?? Object.assign(new Error('调用已中止'), { name: 'AbortError' })
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 创建直连客户端：模型目录、流式对话与与 cli.runTask 同形的 runTask。
 *
 * @param {object} deps
 * @param {{ resolveCookie: () => Promise<string>, deviceParams: () => { deviceId?: string, webId?: string, fp?: string } }} deps.auth
 * @param {() => { timeoutSeconds?: number }} [deps.getConfig]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {string} [deps.baseUrl]
 * @param {() => number} [deps.now]
 * @param {(modelId: string) => any} [deps.findModel]
 * @param {number[]} [deps.rateLimitRetryDelaysMs] - 服务端限流时每次自动重试前的等待毫秒数（顺序即重试次序）。
 * @param {number} [deps.rateLimitCooldownMs] - 一次限流失败后同一客户端后续请求的冷却毫秒数（0 表示关闭）。
 * @param {{ info?: Function, warn?: Function }} [deps.log]
 */
export function createDirectClient({
  auth,
  getConfig = () => ({ timeoutSeconds: 900 }),
  fetchImpl = globalThis.fetch,
  baseUrl = DIRECT_BASE_URL,
  now = () => Date.now(),
  findModel,
  rateLimitRetryDelaysMs = DEFAULT_RATE_LIMIT_RETRY_DELAYS_MS,
  rateLimitCooldownMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  log = console,
} = {}) {
  /** 最近一次限流结束后，同一客户端后续请求需要等待到的时间戳（含标题生成/时间线摘要等旁路调用）。 */
  let rateLimitCooldownUntil = 0
  /** 普通 JSON 接口（brief_list）也使用 CLI 的桌面端 UA/指纹，不再混用浏览器 UA + origin/referer。 */
  function headersFor(cookie, accept) {
    const csrf = cookieValue(cookie, 'passport_csrf_token') || cookieValue(cookie, 'passport_csrf_token_default') || ''
    return {
      accept,
      'accept-language': 'zh-CN,zh;q=0.9',
      'content-type': 'application/json; encoding=utf-8',
      'agw-js-conv': 'str',
      ...(csrf !== '' ? { 'x-tt-passport-csrf-token': csrf } : {}),
      'user-agent': DIRECT_CLI_USER_AGENT,
      cookie,
    }
  }

  /** /chat/completion 使用与官方 CLI JS 层一致的请求头（Content-Type / Accept / Agw-Js-Conv）。 */
  function chatHeadersFor(cookie) {
    return {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'agw-js-conv': 'str',
      'user-agent': DIRECT_CLI_USER_AGENT,
      cookie,
    }
  }

  /**
   * 拉取直连模型目录。
   * @param {string} [cookieArg] - 显式 Cookie（不传时从 auth 解析）。
   * @returns {Promise<{ models: Array<Record<string, any>>, error: string }>}
   */
  async function fetchModels(cookieArg) {
    let cookie = typeof cookieArg === 'string' && cookieArg !== '' ? cookieArg : ''
    try {
      if (cookie === '') cookie = await auth.resolveCookie()
    } catch {
      cookie = ''
    }
    if (cookie === '') {
      return { models: [], error: '直连模式尚未登录：请在 DSH 设置 →「豆包 CLI」→「直连登录」扫码登录' }
    }
    const url = `${baseUrl}/alice/slot/action_bar_v3/brief_list?${buildQueryParams(auth.deviceParams()).toString()}`
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: headersFor(cookie, 'application/json, text/plain, */*'),
        body: JSON.stringify({ bot_id: DIRECT_BOT_ID, language_code: 'en' }),
      })
      const text = await response.text()
      if (isLoginExpiredHeader(response.headers) || response.status === 401) {
        const reason = isLoginExpiredHeader(response.headers) ? '服务端响应头标记登录已失效' : `HTTP ${response.status}`
        const error = new DirectApiError(`豆包直连登录已失效（${reason}）`, { code: 'DIRECT_LOGIN_REQUIRED', status: response.status, loginRequired: true })
        return { models: [], error: formatDirectError(error) }
      }
      if (response.status === 429) {
        return { models: [], error: formatDirectError(toApiError('', text.slice(0, 200) || 'HTTP 429', 429)) }
      }
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        return { models: [], error: `拉取直连模型目录失败：接口返回了非 JSON 内容（HTTP ${response.status}）` }
      }
      if (!response.ok) return { models: [], error: `拉取直连模型目录失败：HTTP ${response.status}` }
      const code = payload?.code ?? payload?.error_code
      if (code !== undefined && code !== null && String(code) !== '' && Number(code) !== 0) {
        const error = toApiError(code, payload?.msg || payload?.message || payload?.error?.message || '拉取模型目录失败', response.status)
        return { models: [], error: formatDirectError(error) }
      }
      const models = parseActionBarModels(payload)
      if (models.length === 0) return { models: [], error: '豆包网页接口没有返回可用模型（可能接口结构已变化）' }
      return { models, error: '' }
    } catch (error) {
      return { models: [], error: `拉取直连模型目录失败：${messageOf(error)}` }
    }
  }

  /**
   * 请求 /chat/completion 并按 SSE 流式回调文本/思考增量。
   * @param {object} options
   * @param {string} options.text - 完整提示词。
   * @param {Record<string, any>} [options.model] - 模型条目。
   * @param {string} [options.effort] - 推理强度。
   * @param {string} [options.cookie] - 显式 Cookie。
   * @param {{ deviceId?: string, webId?: string, fp?: string }} [options.device] - 设备参数。
   * @param {AbortSignal} [options.signal]
   * @param {(delta: string) => void} [options.onText]
   * @param {(delta: string) => void} [options.onThought]
   * @param {(title: string) => void} [options.onThoughtTitle]
   * @param {(text: string) => void} [options.onProgress]
   */
  async function chatStream({ text, model, effort, cookie, device, signal, onText, onThought, onThoughtTitle, onProgress } = {}) {
    let useCookie = typeof cookie === 'string' && cookie !== '' ? cookie : ''
    if (useCookie === '') {
      try { useCookie = await auth.resolveCookie() } catch { useCookie = '' }
    }
    if (useCookie === '') {
      throw new DirectApiError('直连模式尚未登录', { code: 'DIRECT_LOGIN_REQUIRED', loginRequired: true })
    }
    const dev = device ?? auth.deviceParams()
    const url = `${baseUrl}/chat/completion?${buildChatQueryParams(dev).toString()}`
    const cfg = typeof getConfig === 'function' ? (getConfig() ?? {}) : {}
    const payload = buildCompletionPayload({ text, model, effort, device: dev, now: now(), workspace: typeof cfg.workspace === 'string' ? cfg.workspace : '' })
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: chatHeadersFor(useCookie),
      body: JSON.stringify(payload),
      signal,
    })
    const retryAfterMs = parseRetryAfterMs(response.headers, now())
    if (isLoginExpiredHeader(response.headers)) {
      throw new DirectApiError('豆包直连登录已失效（服务端响应头 x-tt-flow-login / x-tt-agw-login 为 0）', {
        code: 'DIRECT_LOGIN_REQUIRED',
        status: response.status,
        loginRequired: true,
      })
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      const detail = `豆包直连接口 HTTP ${response.status}${body ? `：${body.slice(0, 200)}` : ''}`
      if (response.status === 401) {
        throw new DirectApiError(`豆包直连登录已失效（${detail}）`, { code: 'DIRECT_LOGIN_REQUIRED', status: 401, loginRequired: true })
      }
      if (response.status === 429) {
        throw new DirectApiError(`豆包直连接口限流（${detail}）`, { code: 'RATE_LIMITED', status: 429, rateLimited: true, retryAfterMs })
      }
      throw new DirectApiError(detail, { status: response.status })
    }
    const contentType = String(response.headers?.get?.('content-type') ?? '')
    const parser = createStreamParser({ onText, onThought, onThoughtTitle, onProgress })
    /** 把响应头 Retry-After 补给限流类错误，供 runTask 决定额外等待时长。 */
    const enrichRateLimit = (error) => {
      if (retryAfterMs > 0 && error instanceof DirectApiError && error.rateLimited && !(error.retryAfterMs > 0)) {
        error.retryAfterMs = retryAfterMs
      }
      return error
    }
    const handleBlock = (block) => {
      try {
        parser.handleBlock(block)
      } catch (error) {
        throw enrichRateLimit(error)
      }
    }

    if (!contentType.includes('text/event-stream')) {
      const bodyText = await response.text()
      let obj
      try { obj = JSON.parse(bodyText) } catch { /* 不是 JSON */ }
      if (obj !== null && typeof obj === 'object') {
        const code = obj.code ?? obj.error_code ?? obj.error?.code
        const message = obj.msg || obj.message || obj.error?.message || obj.error_msg || ''
        if (code !== undefined && code !== null && String(code) !== '' && Number(code) !== 0) {
          throw enrichRateLimit(toApiError(code, message || bodyText.slice(0, 200), response.status, obj.extra ?? obj))
        }
        if (obj.error || obj.error_code !== undefined || obj.error_msg) {
          throw enrichRateLimit(toApiError(code ?? '', message || '豆包直连接口返回错误', response.status, obj.extra ?? obj))
        }
      }
      if (/^\s*event:\s*gateway-error/m.test(bodyText)) {
        for (const block of bodyText.split(/\r?\n\r?\n/)) {
          if (block.trim() !== '') handleBlock(block)
        }
      }
      throw new DirectApiError(`豆包直连接口返回了非流式响应（${contentType || '未知类型'}）：${bodyText.slice(0, 200)}`, { status: response.status })
    }

    if (response.body === null || response.body === undefined || typeof response.body.getReader !== 'function') {
      const bodyText = await response.text()
      for (const block of bodyText.split(/\r?\n\r?\n/)) {
        if (block.trim() !== '') handleBlock(block)
      }
      return parser.finish()
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let match
        while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const rawBlock = buffer.slice(0, match.index)
          buffer = buffer.slice(match.index + match[0].length)
          if (rawBlock.trim() !== '') handleBlock(rawBlock)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') handleBlock(buffer)
    } catch (error) {
      try { await reader.cancel() } catch { /* 忽略取消失败 */ }
      throw error
    } finally {
      try { reader.releaseLock?.() } catch { /* 忽略 */ }
    }
    return parser.finish()
  }

  /**
   * 与 cli.runTask 同形的一次直连调用：收集增量、处理超时/中止并返回统一 outcome。
   * @param {Record<string, any>} task
   */
  async function runTask(task) {
    const config = getConfig() ?? {}
    const prompt = typeof task?.prompt === 'string' ? task.prompt : ''
    let model = task?.modelEntry
    if (model === undefined && typeof findModel === 'function') {
      try { model = findModel(task?.model) } catch { model = undefined }
    }
    if (model === undefined) model = { id: String(task?.model ?? ''), name: String(task?.model ?? '') }
    const timeoutMs = Number.isFinite(task?.timeoutMs) && task.timeoutMs > 0
      ? task.timeoutMs
      : Math.max(1000, Number(config.timeoutSeconds ?? 900) * 1000)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    timer.unref?.()
    const onAbort = () => controller.abort()
    if (task?.signal?.aborted) controller.abort()
    else task?.signal?.addEventListener?.('abort', onAbort, { once: true })

    let collected = ''
    let retries = 0
    try {
      let cookie = ''
      try { cookie = await auth.resolveCookie() } catch { cookie = '' }
      let firstAttempt = true
      for (;;) {
        // 同一客户端刚触发过限流：首个请求先等冷却结束，避免标题生成、时间线摘要等后续调用立刻再次撞上限流。
        if (firstAttempt) {
          firstAttempt = false
          const cooldownRemaining = rateLimitCooldownUntil - now()
          if (cooldownRemaining > 0 && !timedOut && !task?.signal?.aborted) {
            const seconds = Math.max(1, Math.ceil(cooldownRemaining / 1000))
            task?.onActivity?.({ kind: 'progress', text: `豆包直连接口限流冷却中，等待约 ${seconds} 秒后继续` })
            log?.warn?.(`[doubao-cli] 直连处于限流冷却期，等待 ${seconds} 秒后继续请求`)
            await sleepWithSignal(cooldownRemaining, controller.signal)
          }
        }
        // 只有在这轮尝试还没有输出任何内容（正文或思考）时，限流错误才值得自动重试。
        let emitted = false
        try {
          await chatStream({
            text: prompt,
            model,
            effort: task?.effort,
            cookie,
            device: auth.deviceParams(),
            signal: controller.signal,
            onText: delta => {
              emitted = true
              collected += delta
              task?.onText?.(delta)
            },
            onThought: delta => {
              emitted = true
              task?.onThought?.(delta)
            },
            onThoughtTitle: title => {
              emitted = true
              task?.onThoughtTitle?.(title)
            },
            onProgress: text => task?.onActivity?.({ kind: 'progress', text }),
          })
          rateLimitCooldownUntil = 0
          return { ok: true, text: collected, errors: [], code: '', logId: '', aborted: false, timedOut: false }
        } catch (error) {
          if (error instanceof DirectApiError && error.rateLimited) {
            const cooldownMs = Math.max(0, Number(rateLimitCooldownMs) || 0)
            if (cooldownMs > 0) rateLimitCooldownUntil = Math.max(rateLimitCooldownUntil, now() + cooldownMs)
          }
          const canRetry = error instanceof DirectApiError
            && error.rateLimited === true
            && !emitted
            && retries < rateLimitRetryDelaysMs.length
            && !task?.signal?.aborted
            && !timedOut
          if (!canRetry) throw error
          const baseDelayMs = Math.max(0, Number(rateLimitRetryDelaysMs[retries]) || 0)
          const headerDelayMs = error instanceof DirectApiError && Number(error.retryAfterMs) > 0 ? Number(error.retryAfterMs) : 0
          const delayMs = Math.max(baseDelayMs, headerDelayMs)
          retries += 1
          const waitSeconds = Math.max(1, Math.ceil(delayMs / 1000))
          task?.onActivity?.({ kind: 'progress', text: `豆包直连接口限流，${waitSeconds} 秒后自动重试（第 ${retries}/${rateLimitRetryDelaysMs.length} 次）` })
          log?.warn?.(`[doubao-cli] 直连触发服务端限流，${Math.round(delayMs / 100) / 10} 秒后自动重试（第 ${retries}/${rateLimitRetryDelaysMs.length} 次）：${messageOf(error)}`)
          await sleepWithSignal(delayMs, controller.signal)
        }
      }
    } catch (error) {
      if (Boolean(task?.signal?.aborted)) {
        return { ok: false, text: collected, errors: ['调用已中止'], code: 'ABORTED', logId: '', aborted: true, timedOut: false }
      }
      if (timedOut || error?.name === 'AbortError') {
        const seconds = Math.max(1, Math.round(timeoutMs / 1000))
        return {
          ok: false,
          text: collected,
          errors: [`豆包直连请求超时（${seconds} 秒）。可在 DSH 设置 →「豆包 CLI」里调大「单次任务超时」后重试。`],
          code: 'TIMEOUT',
          logId: '',
          aborted: false,
          timedOut: true,
        }
      }
      const retryNote = retries > 0 && error instanceof DirectApiError && error.rateLimited ? `（已自动重试 ${retries} 次）` : ''
      const message = `${formatDirectError(error)}${retryNote}`
      const code = error instanceof DirectApiError && error.code !== ''
        ? error.code
        : (error instanceof DirectApiError && error.loginRequired ? 'DIRECT_LOGIN_REQUIRED' : 'DOUBAO_DIRECT_ERROR')
      log?.warn?.(`[doubao-cli] 直连调用失败：${message}`)
      return { ok: false, text: collected, errors: [message], code, logId: '', aborted: false, timedOut: false }
    } finally {
      clearTimeout(timer)
      task?.signal?.removeEventListener?.('abort', onAbort)
    }
  }

  return { fetchModels, chatStream, runTask }
}