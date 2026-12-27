// 账号会话 + 签到逻辑 + 每日调度判定（纯逻辑，不碰 HTTP 服务，便于单测）。
import {
  LinkaiClient,
  LinkaiError,
  tokensFromResponse,
  fetchUserProfile,
  isAlreadyCheckedIn,
  buildLoginUrl,
  normalizeSiteUrl,
  DEFAULT_SITE_URL,
} from "./linkai.mjs";
import { zonedDayAndTime, normalizeTime, hmToMinutes } from "./store.mjs";

const REFRESH_MARGIN_MS = 60_000; // 到期前 1 分钟就提前刷新
// 失败后的重试节奏（同一自然日内）：按 attempt 次数拉长间隔，避免 429/封禁风暴
const RETRY_BACKOFF_MS = [0, 30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000, 12 * 60 * 60_000];

/**
 * 管理一个已保存账号的令牌生命周期：过期自动用 refresh_token 刷新；刷新失败再用保存的密码重登。
 */
export class AccountSession {
  /**
   * @param {{ store: import('./store.mjs').StateStore, clientFactory?: (siteUrl:string)=>LinkaiClient, now?: ()=>number }} deps
   */
  constructor(deps) {
    this.store = deps.store;
    this.now = deps.now || (() => Date.now());
    this.clientFactory = deps.clientFactory || ((siteUrl) => new LinkaiClient({ siteUrl }));
    this.refreshing = null; // 并发单飞
  }

  get account() {
    return this.store.state.account;
  }

  get siteUrl() {
    return this.store.state.settings.siteUrl || DEFAULT_SITE_URL;
  }

  client(siteUrl) {
    return this.clientFactory(siteUrl || this.siteUrl);
  }

  /** 保存账号（密码登录成功后的令牌），并抓取一次用户资料。 */
  async adoptLogin(email, password, rememberPassword = false) {
    const client = this.client();
    const data = await client.login(email, password);
    const tokens = tokensFromResponse(data, { now: this.now() });
    const account = {
      email: String(email || "").trim(),
      password: rememberPassword ? String(password || "") : "",
      ...tokens,
      savedAt: new Date(this.now()).toISOString(),
    };
    await fetchUserProfile(client, account);
    this.store.state.account = account;
    this.store.save();
    return account;
  }

  /** 直接粘贴 access_token（+ 可选 refresh_token）保存；会调 /auth/me 校验。 */
  async adoptToken(accessToken, refreshToken = "", email = "") {
    const token = String(accessToken || "").trim().replace(/^Bearer\s+/i, "");
    if (!token) throw new LinkaiError("access_token 不能为空");
    const client = this.client();
    let user = null;
    try {
      user = await client.me(token);
    } catch (e) {
      throw new LinkaiError(`令牌校验失败：${e?.message || e}`, { status: e?.status, code: e?.code, reason: e?.reason });
    }
    const account = {
      email: String(email || user?.email || "").trim(),
      password: "",
      accessToken: token,
      refreshToken: String(refreshToken || "").trim(),
      expiresIn: 0,
      expiresAt: 0,
      user: user
        ? {
            id: user.id,
            email: user.email || email,
            balance: Number(user.balance) || 0,
            frozen_balance: Number(user.frozen_balance) || 0,
            role: user.role || undefined,
          }
        : undefined,
      savedAt: new Date(this.now()).toISOString(),
    };
    this.store.state.account = account;
    this.store.save();
    return account;
  }

  clearAccount() {
    this.store.state.account = null;
    this.store.save();
  }

  /** 令牌是否快过期（无 expiresAt 视为未知，不主动刷新）。 */
  tokenExpiring(account = this.account) {
    if (!account?.accessToken) return true;
    if (!account.expiresAt) return false;
    return this.now() + REFRESH_MARGIN_MS >= account.expiresAt;
  }

  /**
   * 返回一个可用的 access_token：必要时先刷新再回退密码重登。
   * 并发调用共享同一次刷新。失败抛 LinkaiError。
   */
  async ensureToken({ force = false } = {}) {
    const account = this.account;
    if (!account) throw new LinkaiError("尚未保存账号（先登录或粘贴令牌）", { code: "NO_ACCOUNT" });
    if (!force && account.accessToken && !this.tokenExpiring(account)) return account.accessToken;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this._renew(account).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async _renew(account) {
    const client = this.client();
    // 1) refresh_token 换新
    if (account.refreshToken) {
      try {
        const data = await client.refresh(account.refreshToken);
        const t = tokensFromResponse(data, { now: this.now() });
        account.accessToken = t.accessToken;
        if (t.refreshToken) account.refreshToken = t.refreshToken;
        account.expiresIn = t.expiresIn;
        account.expiresAt = t.expiresAt;
        this.store.save();
        return account.accessToken;
      } catch (e) {
        console.error(`[magpie-linkai-daily] refresh failed: ${e?.message || e}`);
      }
    }
    // 2) 用保存的密码重登
    if (account.email && account.password) {
      const data = await client.login(account.email, account.password);
      const t = tokensFromResponse(data, { now: this.now() });
      account.accessToken = t.accessToken;
      if (t.refreshToken) account.refreshToken = t.refreshToken;
      account.expiresIn = t.expiresIn;
      account.expiresAt = t.expiresAt;
      this.store.save();
      return account.accessToken;
    }
    throw new LinkaiError("令牌已过期且无法刷新（没有可用的 refresh_token 或密码），请重新登录", {
      code: "TOKEN_EXPIRED",
      status: 401,
    });
  }

  /** 已登录 /keys 的 URL（必要先确保令牌新鮮）。 */
  async loginUrl(redirect = "/keys") {
    const token = await this.ensureToken();
    const account = { ...this.account, accessToken: token };
    return buildLoginUrl(this.siteUrl, account, redirect, this.now());
  }

  /** 刷新余额/用户资料。 */
  async refreshProfile() {
    const token = await this.ensureToken();
    const client = this.client();
    const user = await client.me(token);
    if (user && typeof user === "object") {
      const account = this.account;
      account.user = {
        id: user.id,
        email: user.email || account.email || "",
        balance: Number(user.balance) || 0,
        frozen_balance: Number(user.frozen_balance) || 0,
        role: user.role || undefined,
      };
      if (user.email) account.email = user.email;
      if (user.plan_name !== undefined) account.user.plan_name = user.plan_name;
      this.store.save();
    }
    return this.account?.user || null;
  }
}

/**
 * 执行一次签到（不负责调度）：GET 状态 → 未签则 POST。
 * 返回 { outcome: "claimed"|"already"|"failed", reward, msg, raw? }。
 * 401 时强制刷新令牌重试一次。
 */
export async function performCheckin(session, now = Date.now()) {
  const client = session.client();
  const status = await callWithAuthRetry(session, client, (t) => client.checkinStatus(t));
  const todayReward = Number(status?.reward_today) || 0;
  if (status && status.checked_in_today === true) {
    return { outcome: "already", reward: todayReward, msg: `今日已签到${todayReward ? `，获得 ¥${todayReward.toFixed(2)}` : ""}` };
  }
  try {
    const r = await callWithAuthRetry(session, client, (t) => client.performCheckin(t));
    const reward = Number(r?.reward) || 0;
    return { outcome: "claimed", reward, msg: `签到成功，获得 ¥${reward.toFixed(2)} 余额`, raw: r };
  } catch (e) {
    if (isAlreadyCheckedIn(e)) {
      return { outcome: "already", reward: todayReward, msg: `今日已签到${todayReward ? `，获得 ¥${todayReward.toFixed(2)}` : ""}` };
    }
    throw e;
  }
}

/** 带 401 重试（强制刷新令牌一次）的调用。 */
async function callWithAuthRetry(session, client, fn) {
  const token = await session.ensureToken();
  try {
    return await fn(token);
  } catch (e) {
    if (Number(e?.status) !== 401 && e?.code !== "INVALID_TOKEN" && e?.code !== "UNAUTHORIZED") throw e;
    const fresh = await session.ensureToken({ force: true });
    return await fn(fresh);
  }
}

export function recordCheckin(store, now, result, timeZone = "Asia/Shanghai", opts = {}) {
  const { day } = zonedDayAndTime(now, timeZone);
  const entry = {
    day,
    at: new Date(now).toISOString(),
    outcome: result.outcome,
    reward: Number(result.reward) || 0,
    msg: result.msg || "",
  };
  store.state.checkins[day] = entry;
  store.state.lastCheckin = entry;
  // 只有自动调度触发的尝试才计入 attempts（决定重试退避与每日上限）；手动签到不计
  if (opts.countAttempt) {
    const prev = store.state.attempts?.day === day ? Number(store.state.attempts.count) || 0 : 0;
    store.state.attempts = { day, count: prev + 1, lastAt: now };
  }
  store.save();
  return entry;
}

/**
 * 调度器的一次 tick：到点、今日未成功、未超当日重试上限时执行签到。
 * 返回 { ran: boolean, reason?, result? }。
 *
 * 规则（Asia/Shanghai 自然日）：
 *   - settings.autoCheckin === false → 不自动跑
 *   - 今日 checkins[day] 已有 claimed/already → 不跑
 *   - 当前 HH:MM < settings.checkinTime → 没到点，不跑
 *   - 今日失败次数 ≥ 5（attempts.count >= RETRY_BACKOFF_MS.length）→ 不再自动重试
 *   - 失败后的重试间隔按 RETRY_BACKOFF_MS[attempts.count] 拉长
 */
export async function runScheduledTick(session, now = Date.now(), opts = {}) {
  const store = session.store;
  const settings = store.state.settings;
  const tz = opts.timeZone || "Asia/Shanghai";
  if (!settings.autoCheckin) return { ran: false, reason: "auto-off" };
  if (!store.state.account) return { ran: false, reason: "no-account" };
  const { day, hm } = zonedDayAndTime(now, tz);
  const done = store.state.checkins?.[day];
  if (done && (done.outcome === "claimed" || done.outcome === "already")) return { ran: false, reason: "done-today" };
  const due = normalizeTime(settings.checkinTime);
  if (hmToMinutes(hm) < hmToMinutes(due)) return { ran: false, reason: "not-due" };
  const attempts = store.state.attempts?.day === day ? Number(store.state.attempts.count) || 0 : 0;
  if (attempts >= RETRY_BACKOFF_MS.length) return { ran: false, reason: "gave-up-today" };
  const lastAt = store.state.attempts?.day === day ? Number(store.state.attempts.lastAt) || 0 : 0;
  const gap = RETRY_BACKOFF_MS[attempts];
  if (lastAt && now - lastAt < gap) return { ran: false, reason: "backoff" };
  try {
    const result = await performCheckin(session, now);
    recordCheckin(store, now, result, tz, { countAttempt: true });
    if (result.outcome === "claimed") {
      // 余额变了，顺手刷新资料（失败不影响）
      session.refreshProfile().catch(() => {});
    }
    return { ran: true, result };
  } catch (e) {
    const result = { outcome: "failed", reward: 0, msg: String(e?.message || e) };
    recordCheckin(store, now, result, tz, { countAttempt: true });
    return { ran: true, result, error: result.msg };
  }
}

export { LinkaiError, normalizeSiteUrl };
