import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLinkaiServer } from "../lib/server.mjs";
import { LinkaiClient } from "../lib/linkai.mjs";
import plugin, { stopServer } from "../index.mjs";

function tmpState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "linkai-daily-http-"));
  return path.join(dir, "state.json");
}

function startFakeSite() {
  const db = { access: "at-1", refresh: "rt-1", checked: false, login: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const send = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const p = new URL(req.url, "http://127.0.0.1").pathname.replace(/^\/api\/v1/, "");
    if (p === "/auth/login") {
      db.login++;
      return send(200, { code: 0, data: { access_token: db.access, refresh_token: db.refresh, expires_in: 3600, user: { id: 1, email: body.email, balance: 3 } } });
    }
    if (p === "/auth/me") {
      if (req.headers.authorization !== `Bearer ${db.access}`) return send(401, { code: "INVALID_TOKEN", message: "Invalid token" });
      return send(200, { code: 0, data: { id: 1, email: "tester@qq.com", balance: db.checked ? 3.2 : 3, frozen_balance: 0 } });
    }
    if (p === "/user/checkin" && req.method === "GET") {
      return send(200, { code: 0, data: { checked_in_today: db.checked, reward_today: db.checked ? 0.2 : 0 } });
    }
    if (p === "/user/checkin" && req.method === "POST") {
      if (db.checked) return send(409, { code: "ALREADY_CHECKED_IN", message: "今日已签到" });
      db.checked = true;
      return send(200, { code: 0, data: { reward: 0.2 } });
    }
    return send(404, { code: 404, message: "not found" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function listen(inst) {
  return new Promise((resolve) => inst.server.listen(0, "127.0.0.1", () => resolve(inst.server.address().port)));
}

test("本机服务：口令鉴权、登录导入、手动签到、打开链接、页面注入 __KEY__", async () => {
  const site = await startFakeSite();
  const stateFile = tmpState();
  const opened = [];
  const inst = createLinkaiServer({
    stateFile,
    host: "127.0.0.1",
    now: () => Date.now(),
    opener: async (url) => {
      opened.push(url);
      return true;
    },
    clientFactory: (siteUrl) => new LinkaiClient({ siteUrl }),
    scheduler: false,
  });
  const port = await listen(inst);
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1) 无口令 401
    let r = await fetch(`${base}/api/status`);
    assert.equal(r.status, 401);

    const api = (p, body) =>
      fetch(base + p, {
        method: body === undefined ? "GET" : "POST",
        headers: { "x-linkai-key": inst.KEY, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    // 2) 带口令拿状态：未登录
    r = await api("/api/status");
    assert.equal(r.status, 200);
    let st = await r.json();
    assert.equal(st.account, null);
    assert.equal(st.settings.checkinTime, "00:05");

    // 设置站点地址
    r = await api("/api/settings", { siteUrl: site.url, autoCheckin: false });
    assert.equal(r.status, 200);

    // 3) 登录
    r = await api("/api/login", { email: "tester@qq.com", password: "secret123", remember: false });
    assert.equal(r.status, 200);
    const loginRes = await r.json();
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.account.email, "tester@qq.com");
    assert.equal(loginRes.account.user.balance, 3);
    assert.equal(loginRes.status.account.hasPassword, false); // 未勾选记住：不保存密码
    assert.equal(loginRes.status.account.hasRefreshToken, true);
    assert.ok(!JSON.stringify(loginRes).includes("secret123")); // 响应里不出现密码

    // 4) 打开已登录链接：/auth/callback#access_token=at-1...redirect=/keys
    r = await api("/api/open", {});
    assert.equal(r.status, 200);
    const openRes = await r.json();
    assert.equal(openRes.opened, true);
    assert.equal(opened.length, 1);
    assert.ok(opened[0].startsWith(`${site.url}/auth/callback#`), opened[0]);
    const h = new URLSearchParams(opened[0].split("#")[1]);
    assert.equal(h.get("access_token"), "at-1");
    assert.equal(h.get("redirect"), "/keys");

    // 5) 手动签到 → claimed
    r = await api("/api/checkin", {});
    assert.equal(r.status, 200);
    let c = await r.json();
    assert.equal(c.result.outcome, "claimed");
    assert.equal(c.result.reward, 0.2);
    // 再签 → already
    r = await api("/api/checkin", {});
    c = await r.json();
    assert.equal(c.result.outcome, "already");
    // 历史里有今天的记录，且手动签到不占自动重试次数
    st = c.status;
    assert.equal(st.history.length >= 1, true);
    assert.equal(inst.store.state.attempts.count, 0);

    // 6) 页面：注入 __KEY__，仅回环 Host
    r = await fetch(`${base}/`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(html.includes(`window.__KEY__ = "${inst.KEY}"`));
    assert.ok(!html.includes("__LINKAI_KEY__"));
    // 非法 Host → 403
    const raw = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/", headers: { Host: "evil.example" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(raw, 403);
    // 跨源请求（Origin 非本机）被拒
    r = await fetch(`${base}/api/status`, { headers: { "x-linkai-key": inst.KEY, Origin: "https://evil.example" } });
    assert.equal(r.status, 403);
    // 路径穿越
    r = await fetch(`${base}/..%2f..%2flib%2fserver.mjs`);
    assert.notEqual(r.status, 200);

    // 7) 退出清除账号
    r = await api("/api/logout", {});
    const out = await r.json();
    assert.equal(out.ok, true);
    assert.equal(out.status.account, null);
  } finally {
    inst.server.close();
    site.server.close();
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
  }
});

test("端口被同构建实例占用时 startServer 复用而不是崩溃", async () => {
  // 用一个已知会被占用的端口：先起第一个实例
  const stateFile = tmpState();
  const cfg = { stateFile, scheduler: false, opener: async () => true };
  const first = createLinkaiServer(cfg);
  const port = await listen(first);
  try {
    const { startServer } = await import("../lib/server.mjs");
    // 第二个实例用同一端口：先确认占用的是同构建（X-Linkai-Daily 头）→ reused
    const info = await startServer({ ...cfg, port });
    assert.equal(info.port, port);
    assert.equal(info.reused, true);
  } finally {
    first.server.close();
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
  }
});

test("index.mjs 默认导出 { id, server }；startServer 启动监听并返回 close 句柄", async () => {
  assert.equal(plugin.id, "magpie-linkai-daily");
  assert.equal(typeof plugin.server, "function");
  // 用随机空闲端口验证同一生命周期（避免与本机 magpie 的 3499 冲突）
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const stateFile = tmpState();
  const { startServer } = await import("../lib/server.mjs");
  const info = await startServer({ port: freePort, stateFile, scheduler: false });
  try {
    assert.equal(info.port, freePort);
    assert.equal(info.reused, false);
    const r = await fetch(`http://127.0.0.1:${freePort}/api/status`);
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("x-linkai-daily") !== null, true);
  } finally {
    info.close();
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
  }
});

test("plugin.server() 用随机端口启动并返回 { ok, port, reused }", async () => {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const stateFile = tmpState();
  const prev = process.env.LINKAI_DAILY_STATE;
  process.env.LINKAI_DAILY_STATE = stateFile;
  process.env.LINKAI_DAILY_NO_SCHEDULE = "1";
  try {
    const r = await plugin.server({}, { port: freePort, autoCheckin: false, checkinTime: "00:05", siteUrl: "https://token.cdn01.us" });
    assert.equal(r.ok, true);
    assert.equal(r.port, freePort);
    assert.equal(r.reused, false);
    const st = await fetch(`http://127.0.0.1:${freePort}/api/status`);
    assert.equal(st.status, 401);
    // 第二次调用返回同一个启动结果（单例）
    const again = await plugin.server({}, { port: freePort });
    assert.equal(again.ok, true);
    assert.equal(again.port, freePort);
  } finally {
    stopServer();
    if (prev === undefined) delete process.env.LINKAI_DAILY_STATE;
    else process.env.LINKAI_DAILY_STATE = prev;
    delete process.env.LINKAI_DAILY_NO_SCHEDULE;
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
  }
});

test("页面 CSP 显式列回环地址；沙盒 frame（Origin: null）可读 API 且有 OPTIONS 预检", async () => {
  const stateFile = tmpState();
  const inst = createLinkaiServer({ stateFile, scheduler: false, opener: async () => true });
  const port = await listen(inst);
  const base = `http://127.0.0.1:${port}`;
  try {
    const r = await fetch(`${base}/?lang=zh&theme=dark`);
    assert.equal(r.status, 200);
    const csp = r.headers.get("content-security-policy") || "";
    assert.match(csp, new RegExp(`connect-src 'self' http://127\.0\.0\.1:${port}`));
    assert.match(csp, new RegExp(`script-src 'self' 'unsafe-inline' http://127\.0\.0\.1:${port}`));
    assert.ok(!csp.includes("undefined"));
    assert.match(csp, /frame-ancestors \* wails:/);

    // 预检（opaque origin）
    const pre = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/api/status", method: "OPTIONS", headers: { Origin: "null", "Access-Control-Request-Headers": "x-linkai-key, content-type" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(pre.statusCode, 204);
    assert.equal(pre.headers["access-control-allow-origin"], "null");
    assert.match(String(pre.headers["access-control-allow-headers"]), /x-linkai-key/);

    // opaque origin + 正确口令 → 200，且 ACAO: null
    const ok = await fetch(`${base}/api/status`, { headers: { "x-linkai-key": inst.KEY, Origin: "null" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), "null");
  } finally {
    inst.server.close();
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
  }
});
