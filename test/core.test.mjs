import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LinkaiClient, LinkaiError, tokensFromResponse, buildLoginUrl, isAlreadyCheckedIn, normalizeSiteUrl } from "../lib/linkai.mjs";
import { StateStore, zonedDayAndTime, normalizeTime } from "../lib/store.mjs";
import { AccountSession, runScheduledTick, performCheckin } from "../lib/checkin.mjs";

// ---------- 假 LinkAI 站点（实现 /api/v1 的登录、刷新、me、checkin） ----------
function startFakeSite() {
  const db = {
    user: { id: 7, email: "tester@qq.com", balance: 12.5, frozen_balance: 0, role: "user" },
    access: "at-1",
    refresh: "rt-1",
    checkedToday: false,
    rewardToday: 0,
    checkinCalls: 0,
    loginCalls: 0,
    refreshCalls: 0,
    failRefresh: false,
    lastLoginBody: null,
    lastAuthHeader: null,
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const send = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const p = u.pathname.replace(/^\/api\/v1/, "");
    db.lastAuthHeader = req.headers.authorization || "";
    if (p === "/auth/login" && req.method === "POST") {
      db.loginCalls++;
      db.lastLoginBody = body;
      if (body.email === "tester@qq.com" && body.password === "secret123") {
        return send(200, { code: 0, data: { access_token: db.access, refresh_token: db.refresh, expires_in: 3600, user: db.user } });
      }
      return send(401, { code: 401, message: "invalid email or password", reason: "INVALID_CREDENTIALS" });
    }
    if (p === "/auth/refresh" && req.method === "POST") {
      db.refreshCalls++;
      if (db.failRefresh || body.refresh_token !== db.refresh) {
        return send(401, { code: 401, message: "invalid refresh token", reason: "REFRESH_TOKEN_INVALID" });
      }
      db.access = "at-2";
      db.refresh = "rt-2";
      return send(200, { code: 0, data: { access_token: db.access, refresh_token: db.refresh, expires_in: 3600 } });
    }
    if (p === "/auth/me" && req.method === "GET") {
      if (req.headers.authorization !== `Bearer ${db.access}`) return send(401, { code: "INVALID_TOKEN", message: "Invalid token" });
      return send(200, { code: 0, data: db.user });
    }
    if (p === "/user/checkin" && req.method === "GET") {
      if (req.headers.authorization !== `Bearer ${db.access}`) return send(401, { code: "INVALID_TOKEN", message: "Invalid token" });
      return send(200, {
        code: 0,
        data: { checked_in_today: db.checkedToday, reward_today: db.rewardToday, min_reward: 0.01, max_reward: 10 },
      });
    }
    if (p === "/user/checkin" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${db.access}`) return send(401, { code: "INVALID_TOKEN", message: "Invalid token" });
      db.checkinCalls++;
      if (db.checkedToday) return send(409, { code: "ALREADY_CHECKED_IN", message: "今日已签到" });
      db.checkedToday = true;
      db.rewardToday = 0.5;
      db.user.balance += 0.5;
      return send(200, { code: 0, data: { reward: 0.5 } });
    }
    if (p === "/keys" && req.method === "GET") {
      return send(200, { code: 0, data: { items: [{ id: 1, name: "demo" }], total: 1, pages: 1 } });
    }
    if (p === "/auth/logout") return send(200, { code: 0, data: {} });
    return send(404, { code: 404, message: "not found" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, url: `http://127.0.0.1:${port}`, db });
    });
  });
}

function tmpState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "linkai-daily-test-"));
  return path.join(dir, "state.json");
}

test("normalizeTime / zonedDayAndTime 边界", () => {
  assert.equal(normalizeTime("9:05"), "09:05");
  assert.equal(normalizeTime("9:5", "00:05"), "00:05");
  assert.equal(normalizeTime("24:00", "00:05"), "00:05");
  assert.equal(normalizeTime("abc", "00:05"), "00:05");
  const t = zonedDayAndTime(Date.UTC(2026, 11, 26, 16, 30), "Asia/Shanghai"); // 2026-12-27 00:30 +08
  assert.deepEqual(t, { day: "2026-12-27", hm: "00:30" });
  assert.equal(zonedDayAndTime(Date.UTC(2026, 11, 26, 15, 59), "Asia/Shanghai").day, "2026-12-26");
});

test("normalizeSiteUrl 只接受 http(s) 并去尾斜杠", () => {
  assert.equal(normalizeSiteUrl("https://token.cdn01.us/"), "https://token.cdn01.us");
  assert.equal(normalizeSiteUrl("http://127.0.0.1:1234/sub/"), "http://127.0.0.1:1234/sub");
  assert.throws(() => normalizeSiteUrl("ftp://x"), LinkaiError);
  assert.throws(() => normalizeSiteUrl("not a url"), LinkaiError);
});

test("tokensFromResponse 提取令牌并拒绝 2FA", () => {
  const t = tokensFromResponse({ access_token: "a", refresh_token: "r", expires_in: 60 }, { now: 1000 });
  assert.equal(t.accessToken, "a");
  assert.equal(t.refreshToken, "r");
  assert.equal(t.expiresAt, 61000);
  assert.throws(() => tokensFromResponse({ requires_2fa: true }), /2FA/);
});

test("buildLoginUrl 走 /auth/callback# 且重定向固定为站内 /keys", () => {
  const u = buildLoginUrl("https://token.cdn01.us", { accessToken: "a b", refreshToken: "r", expiresAt: 61000 }, "/keys", 1000);
  assert.ok(u.startsWith("https://token.cdn01.us/auth/callback#"), u);
  const h = new URLSearchParams(u.split("#")[1]);
  assert.equal(h.get("access_token"), "a b");
  assert.equal(h.get("refresh_token"), "r");
  assert.equal(h.get("expires_in"), "60");
  assert.equal(h.get("redirect"), "/keys");
  const evil = buildLoginUrl("https://token.cdn01.us", { accessToken: "x" }, "//evil.com", 1000);
  assert.equal(new URLSearchParams(evil.split("#")[1]).get("redirect"), "/keys");
});

test("isAlreadyCheckedIn 规则与站点前端一致", () => {
  assert.equal(isAlreadyCheckedIn({ status: 409 }), true);
  assert.equal(isAlreadyCheckedIn({ code: "ALREADY_CHECKED_IN" }), true);
  assert.equal(isAlreadyCheckedIn({ message: "今日已签到，获得 ¥0.50" }), true);
  assert.equal(isAlreadyCheckedIn({ status: 500, message: "boom" }), false);
});

test("客户端：401 错误信封解包为 LinkaiError(status, code, reason)", async () => {
  const site = await startFakeSite();
  try {
    const client = new LinkaiClient({ siteUrl: site.url });
    await assert.rejects(
      () => client.login("tester@qq.com", "wrong"),
      (e) => e instanceof LinkaiError && e.status === 401 && e.reason === "INVALID_CREDENTIALS",
    );
    // GET 自动带 timezone 且用户侧路径带 X-User-UI-Request（由假站忽略，但请求必须成功）
    const me = await client.me("at-1");
    assert.equal(me.email, "tester@qq.com");
    await assert.rejects(() => client.me("bad"), (e) => e.status === 401 || e.code === "INVALID_TOKEN");
  } finally {
    site.server.close();
  }
});

test("会话：密码登录保存令牌 + 过期自动 refresh + refresh 失败回退密码重登", async () => {
  const site = await startFakeSite();
  const clock = { t: 1_000_000 };
  const store = new StateStore(tmpState(), { now: () => clock.t });
  const session = new AccountSession({
    store,
    now: () => clock.t,
    clientFactory: (siteUrl) => new LinkaiClient({ siteUrl }),
  });
  try {
    store.updateSettings({ siteUrl: site.url });
    const acc = await session.adoptLogin("tester@qq.com", "secret123", true);
    assert.equal(acc.accessToken, "at-1");
    assert.equal(acc.password, "secret123");
    assert.equal(acc.user.balance, 12.5);
    assert.deepEqual(site.db.lastLoginBody, { email: "tester@qq.com", password: "secret123" });

    // 未过期：不刷新
    assert.equal(await session.ensureToken(), "at-1");
    assert.equal(site.db.refreshCalls, 0);

    // 推进到过期前 30 秒：走 refresh_token
    clock.t += 3600 * 1000 - 30_000;
    assert.equal(await session.ensureToken(), "at-2");
    assert.equal(site.db.refreshCalls, 1);
    assert.equal(store.state.account.refreshToken, "rt-2");

    // 再过期且 refresh 失败：用保存的密码重登拿新令牌
    site.db.failRefresh = true;
    clock.t += 3600 * 1000;
    const before = site.db.loginCalls;
    const tok = await session.ensureToken();
    assert.equal(tok, "at-2"); // 假站登录返回的 access 还是 at-2
    assert.equal(site.db.loginCalls, before + 1);
  } finally {
    site.server.close();
  }
});

test("签到：过了设定时间即补签今日；次日 00:05 再签；已签到返回 already", async () => {
  const site = await startFakeSite();
  let now = Date.UTC(2026, 11, 26, 15, 0); // 2026-12-26 23:00 +08
  const store = new StateStore(tmpState(), { now: () => now });
  const session = new AccountSession({ store, now: () => now, clientFactory: (u) => new LinkaiClient({ siteUrl: u }) });
  try {
    // checkinTime = 23:30：23:00 尚未到点
    store.updateSettings({ siteUrl: site.url, checkinTime: "23:30", autoCheckin: true });
    await session.adoptLogin("tester@qq.com", "secret123", false);
    let r = await runScheduledTick(session, now);
    assert.deepEqual(r, { ran: false, reason: "not-due" });

    // 改成 00:05：今天的 00:05 早已过去且今日未签 → 立即补签今日（2026-12-26）
    store.updateSettings({ checkinTime: "00:05" });
    r = await runScheduledTick(session, now);
    assert.equal(r.ran, true);
    assert.equal(r.result.outcome, "claimed");
    assert.equal(r.result.reward, 0.5);
    assert.equal(store.state.checkins["2026-12-26"].outcome, "claimed");
    assert.equal(store.state.attempts.count, 1);

    // 同一分钟再次 tick：done-today
    r = await runScheduledTick(session, now + 30_000);
    assert.deepEqual(r, { ran: false, reason: "done-today" });

    // 次日 00:10（2026-12-27）：站点已签 → performCheckin 返回 already；调度器记为 done
    now = Date.UTC(2026, 11, 26, 16, 10); // 2026-12-27 00:10 +08
    r = await runScheduledTick(session, now);
    assert.equal(r.ran, true);
    assert.equal(r.result.outcome, "already");
    assert.equal(store.state.checkins["2026-12-27"].outcome, "already");
    assert.equal(site.db.checkinCalls, 1); // 只在第一天 POST 过一次
  } finally {
    site.server.close();
  }
});

test("调度器：失败按 30 分钟退避，达到上限后当天不再重试", async () => {
  const site = await startFakeSite();
  // 站点不可达（端口关掉）
  await new Promise((r) => site.server.close(r));
  let now = Date.UTC(2026, 11, 26, 16, 5); // 00:05 +08
  const store = new StateStore(tmpState(), { now: () => now });
  const session = new AccountSession({ store, now: () => now, clientFactory: (u) => new LinkaiClient({ siteUrl: u, timeoutMs: 500 }) });
  store.updateSettings({ siteUrl: site.url, checkinTime: "00:05", autoCheckin: true });
  store.state.account = { email: "x@qq.com", password: "", accessToken: "at-1", refreshToken: "", expiresAt: now + 3600_000 };
  store.save();

  let r = await runScheduledTick(session, now);
  assert.equal(r.ran, true);
  assert.equal(r.result.outcome, "failed");
  assert.equal(store.state.attempts.count, 1);

  // 5 分钟后：退避中
  now += 5 * 60_000;
  r = await runScheduledTick(session, now);
  assert.deepEqual(r, { ran: false, reason: "backoff" });

  // 30 分钟后：重试
  now += 26 * 60_000;
  r = await runScheduledTick(session, now);
  assert.equal(r.ran, true);
  assert.equal(store.state.attempts.count, 2);

  // 继续推到 5 次上限
  for (const gapMin of [120, 360, 720]) {
    now += gapMin * 60_000;
    r = await runScheduledTick(session, now);
    assert.equal(r.ran, true, `应重试（gap=${gapMin}）`);
  }
  assert.equal(store.state.attempts.count, 5);
  now += 60 * 60_000;
  r = await runScheduledTick(session, now);
  assert.deepEqual(r, { ran: false, reason: "gave-up-today" });
});

test("autoCheckin=false 或未保存账号时不自动签到", async () => {
  const store = new StateStore(tmpState());
  const session = new AccountSession({ store, clientFactory: (u) => new LinkaiClient({ siteUrl: u }) });
  const now = Date.UTC(2026, 11, 26, 16, 30);
  store.updateSettings({ autoCheckin: false });
  assert.deepEqual(await runScheduledTick(session, now), { ran: false, reason: "auto-off" });
  store.updateSettings({ autoCheckin: true });
  assert.deepEqual(await runScheduledTick(session, now), { ran: false, reason: "no-account" });
});

test("状态文件损坏：备份 .corrupt.bak 并以空状态继续", () => {
  const file = tmpState();
  fs.writeFileSync(file, "{not json", "utf8");
  const store = new StateStore(file);
  assert.equal(store.state.account, null);
  assert.equal(store.state.settings.autoCheckin, true);
  assert.ok(fs.existsSync(file + ".corrupt.bak"));
  store.updateSettings({ checkinTime: "7:30" });
  const again = new StateStore(file);
  assert.equal(again.state.settings.checkinTime, "07:30");
});
