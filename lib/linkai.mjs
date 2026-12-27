// LinkAI (token.cdn01.us) API 客户端 —— 零依赖，Node 20+ / Bun 通用。
//
// 站点是 LinkAI / sub2api 系 AI API 网关，前端用 axios：
//   baseURL  = <site>/api/v1
//   请求头    Authorization: Bearer <auth_token>（有 token 时）
//             Accept-Language: <locale>；GET 自动带 timezone 查询参数
//             X-User-UI-Request: 1（/auth/me、/user/*、/keys* 等用户侧接口）
//   响应信封  { code: 0, data: ... } → 成功解包为 data
//             { code: <非0>, message, reason, metadata } → 失败，HTTP 状态码同 code（如 401/409）
// 登录      POST /auth/login        { email, password, turnstile_token?, ... } → { access_token, refresh_token, expires_in, user, requires_2fa? }
// 刷新      POST /auth/refresh      { refresh_token } → { access_token, refresh_token, expires_in }
// 当前用户  GET  /auth/me           → user（含 id / email / balance / frozen_balance …）
// 签到状态  GET  /user/checkin      → { checked_in_today, reward_today, min_reward, max_reward, ... }
// 执行签到  POST /user/checkin      → { reward, ... }；重复签到 → HTTP 409 或 code "ALREADY_CHECKED_IN" / 文案含「今日已签到」

export const DEFAULT_SITE_URL = "https://token.cdn01.us";
export const SITE_TIMEZONE = "Asia/Shanghai";

// 站点前端 `on()` 里标了 X-User-UI-Request 的路由前缀（见 app.js 分包）。
const USER_UI_PATHS = [
  "/auth/me",
  "/auth/revoke-all-sessions",
  "/auth/oauth/bind-token",
  "/user",
  "/keys",
  "/groups/available",
  "/groups/rates",
  "/channels/available",
  "/usage",
  "/announcements",
  "/redeem",
  "/subscriptions",
  "/channel-monitors",
];

export class LinkaiError extends Error {
  constructor(message, info = {}) {
    super(message || "LinkAI request failed");
    this.name = "LinkaiError";
    this.status = Number.isFinite(Number(info.status)) ? Number(info.status) : 0;
    this.code = info.code;
    this.reason = info.reason;
    this.metadata = info.metadata;
  }
}

/** 把用户输入（可能带尾部斜杠/空格）规整成站点根地址，只接受 http(s)。 */
export function normalizeSiteUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new LinkaiError("站点地址为空");
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new LinkaiError(`站点地址不是合法 URL：${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new LinkaiError("站点地址只支持 http/https");
  return u.origin + u.pathname.replace(/\/+$/, "");
}

function isUserUiPath(path) {
  return USER_UI_PATHS.some((p) => path === p || path.startsWith(p + "/"));
}

export class LinkaiClient {
  /**
   * @param {{ siteUrl?: string, fetchImpl?: typeof fetch, timeoutMs?: number, timezone?: string }} opts
   */
  constructor(opts = {}) {
    this.siteUrl = normalizeSiteUrl(opts.siteUrl || DEFAULT_SITE_URL);
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20_000;
    this.timezone = opts.timezone || SITE_TIMEZONE;
  }

  get apiBase() {
    return `${this.siteUrl}/api/v1`;
  }

  /**
   * 发一个请求并解开 { code, data } 信封。
   * @param {"GET"|"POST"|"PUT"|"PATCH"|"DELETE"} method
   * @param {string} path  以 / 开头的 /api/v1 相对路径，如 "/auth/login"
   * @param {{ token?: string, body?: unknown, query?: Record<string, string|number|undefined>, timeoutMs?: number }} [opts]
   */
  async request(method, path, opts = {}) {
    const m = String(method || "GET").toUpperCase();
    let url;
    try {
      url = new URL(this.apiBase + path);
    } catch {
      throw new LinkaiError(`非法接口路径：${path}`);
    }
    if (m === "GET" && !url.searchParams.has("timezone")) url.searchParams.set("timezone", this.timezone);
    for (const [k, v] of Object.entries(opts.query || {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const headers = {
      Accept: "application/json",
      "Accept-Language": "zh-CN",
      "User-Agent": "magpie-linkai-daily/0.1 (+https://github.com/soehi/magpie-linkai-daily)",
    };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (isUserUiPath(path) || path.startsWith("/payment/")) headers["X-User-UI-Request"] = "1";
    let payload;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(opts.body);
    }
    const timeout = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : this.timeoutMs;
    let res;
    try {
      res = await this.fetchImpl(url.href, {
        method: m,
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      const reason = e?.name === "TimeoutError" ? `请求超时（${timeout}ms）` : e?.code || e?.message || String(e);
      throw new LinkaiError(`无法连接站点：${reason}`, { status: 0, code: "NETWORK" });
    }
    const text = await res.text().catch(() => "");
    let data;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    // 信封：{ code: 0, data } 成功；{ code: 非0, message, reason } 失败
    if (data && typeof data === "object" && "code" in data) {
      if (data.code === 0) return data.data;
      throw new LinkaiError(data.message || data.detail || `LinkAI error ${data.code}`, {
        status: res.status || (Number.isFinite(Number(data.code)) ? Number(data.code) : 0),
        code: data.code,
        reason: data.reason,
        metadata: data.metadata,
      });
    }
    if (!res.ok) {
      throw new LinkaiError(data?.message || data?.detail || `HTTP ${res.status}`, {
        status: res.status,
        code: res.status,
      });
    }
    return data;
  }

  /** 账号密码登录。返回登录响应；若 requires_2fa 为真，调用方应拒绝。 */
  login(email, password) {
    const body = { email: String(email || "").trim(), password: String(password || "") };
    if (!body.email || !body.password) throw new LinkaiError("邮箱和密码都不能为空");
    return this.request("POST", "/auth/login", { body });
  }

  /** 用 refresh_token 换取新的 access_token（站点响应字段同登录：access_token / refresh_token / expires_in）。 */
  refresh(refreshToken) {
    if (!refreshToken) throw new LinkaiError("没有 refresh_token，无法刷新");
    return this.request("POST", "/auth/refresh", { body: { refresh_token: String(refreshToken) } });
  }

  /** 当前登录用户（含 balance / frozen_balance）。 */
  me(accessToken) {
    return this.request("GET", "/auth/me", { token: accessToken });
  }

  /** 今日签到状态：{ checked_in_today, reward_today, min_reward, max_reward }。 */
  checkinStatus(accessToken) {
    return this.request("GET", "/user/checkin", { token: accessToken });
  }

  /** 执行签到：返回 { reward, ... }；今日已签到时抛 LinkaiError（status 409 / code ALREADY_CHECKED_IN）。 */
  performCheckin(accessToken) {
    return this.request("POST", "/user/checkin", { token: accessToken, body: {} });
  }

  /** 密钥列表（/keys 页面数据），首页展示用。 */
  listKeys(accessToken, page = 1, pageSize = 10) {
    return this.request("GET", "/keys", { token: accessToken, query: { page, page_size: pageSize } });
  }
}

/** 判定错误是否表示「今日已签到」（站点前端 CheckinButton 的同一套规则）。 */
export function isAlreadyCheckedIn(err) {
  if (!err) return false;
  if (Number(err.status) === 409) return true;
  if (String(err.code) === "ALREADY_CHECKED_IN") return true;
  const msg = String(err.message || "");
  return /今日已签到|already checked/i.test(msg);
}

/**
 * 从登录/刷新响应提取令牌三元组。
 * @param {any} data  解包后的 data
 * @param {{ now?: number }} [opts]
 */
export function tokensFromResponse(data, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (data && data.requires_2fa === true) {
    throw new LinkaiError("该账号开启了 2FA，本插件暂不支持两步验证登录", { code: "REQUIRES_2FA" });
  }
  if (!data || typeof data.access_token !== "string" || !data.access_token.trim()) {
    throw new LinkaiError("站点响应里没有 access_token");
  }
  const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : 0;
  return {
    accessToken: data.access_token.trim(),
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token.trim() ? data.refresh_token.trim() : "",
    expiresIn,
    expiresAt: expiresIn ? now + expiresIn * 1000 : 0,
  };
}

/**
 * 拼出「浏览器打开后已登录」的链接：走站点自身 /auth/callback 的 hash 令牌入口
 * （OAuthCallbackView 读 #access_token / #refresh_token / #expires_in / #token_type / #redirect，
 * 调 store.setToken 写入 localStorage 后 replace 到 redirect）。redirect 必须是站内绝对路径。
 */
export function buildLoginUrl(siteUrl, account, redirect = "/keys", now = Date.now()) {
  const base = normalizeSiteUrl(siteUrl);
  if (!account || !account.accessToken) throw new LinkaiError("没有可用的 access_token");
  let safeRedirect = typeof redirect === "string" ? redirect.trim() : "";
  if (!safeRedirect.startsWith("/") || safeRedirect.startsWith("//") || safeRedirect.includes("://") || /[\r\n]/.test(safeRedirect)) {
    safeRedirect = "/keys";
  }
  // 与站点 OAuthCallbackView.D() 同一套消毒规则（它也会把非法值回退到 /dashboard）
  if (!safeRedirect.startsWith("/keys")) safeRedirect = "/keys";
  const hash = new URLSearchParams();
  hash.set("access_token", account.accessToken);
  if (account.refreshToken) hash.set("refresh_token", account.refreshToken);
  const expiresIn = account.expiresAt ? Math.max(1, Math.ceil((account.expiresAt - now) / 1000)) : Number(account.expiresIn) || 0;
  if (expiresIn > 0) hash.set("expires_in", String(expiresIn));
  hash.set("token_type", "Bearer");
  hash.set("redirect", safeRedirect);
  return `${base}/auth/callback#${hash.toString()}`;
}

/** 首次登录后抓取用户资料；失败不影响令牌保存。 */
export async function fetchUserProfile(client, account) {
  try {
    const u = await client.me(account.accessToken);
    if (u && typeof u === "object") {
      account.user = {
        id: u.id,
        email: u.email || account.email || "",
        balance: Number(u.balance) || 0,
        frozen_balance: Number(u.frozen_balance) || 0,
        role: u.role || undefined,
        run_mode: u.run_mode || undefined,
      };
      if (u.email) account.email = u.email;
      return account.user;
    }
  } catch {
    // 忽略：资料可稍后刷新
  }
  return account.user || null;
}
