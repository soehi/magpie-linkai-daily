// 本机服务：只监听 127.0.0.1，同时承担
//   1) 给 magpie 窗口/浏览器提供管理页面（HTML 内联 window.__KEY__，只对回环 Host 开放）
//   2) /api/* ：由页面 JS 调用（x-linkai-key 头 = 每次启动随机口令）
//   3) 每日自动签到调度器（Asia/Shanghai 时区自然日，到点后重试上限见 lib/checkin.mjs）
//
// 环境变量：HOST（默认 127.0.0.1）、PORT（默认 3499；0=系统挑）、LINKAI_DAILY_KEY（固定口令，脚本用）、
//           LINKAI_DAILY_STATE（状态文件覆盖，测试用）、LINKAI_DAILY_NO_SCHEDULE=1（不启动定时器）。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { StateStore, statePath, normalizeTime, DEFAULT_SETTINGS, zonedDayAndTime } from "./store.mjs";
import { AccountSession, performCheckin, runScheduledTick, recordCheckin } from "./checkin.mjs";
import { normalizeSiteUrl, LinkaiError, DEFAULT_SITE_URL } from "./linkai.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, "..", "web");
const VERSION = "0.1.0";
const SCHEDULER_INTERVAL_MS = 30_000;

// 安全头。csp 只在返回 HTML 时带上：需要把本进程实际监听口的回环地址显式列出，
// 因为沙盒 frame（opaque origin）里 WebKit/Chromium 会把 'self' 解析成 opaque，
// 只写 'self' 会拦掉 /app.js 与同源 fetch（官方 page-usage-board 的实测结论）。
function secHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Linkai-Daily", VERSION);
  res.setHeader("Cache-Control", "no-store");
}

function htmlCsp(boundPort) {
  const loop = `http://127.0.0.1:${boundPort} http://localhost:${boundPort}`;
  return (
    "default-src 'self' data:; " +
    `script-src 'self' 'unsafe-inline' ${loop}; ` +
    `style-src 'self' 'unsafe-inline' ${loop}; ` +
    `img-src 'self' data: ${loop}; ` +
    `font-src 'self' data: ${loop}; ` +
    `connect-src 'self' ${loop}; ` +
    "object-src 'none'; base-uri 'none'; frame-ancestors * wails:"
  );
}

// 沙盒 frame 跨源 fetch：允许 Origin: null（opaque origin，无 cookie），口令走 x-linkai-key 头；
// 也允许本进程监听口自己的回环 origin。其它网站的 origin 不给 ACAO（handler 里直接 403）。
function applyCors(req, res, boundPort) {
  const o = req.headers.origin;
  if (o === undefined) return false;
  let allow = false;
  if (o === "null") allow = "null";
  else if (loopbackOrigin(o, boundPort)) allow = o;
  if (!allow) return false;
  res.setHeader("Access-Control-Allow-Origin", allow);
  res.setHeader("Vary", "Origin");
  return true;
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new LinkaiError("请求体过大", { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : {};
  } catch {
    throw new LinkaiError("请求体不是合法 JSON", { status: 400 });
  }
}

/** 打开系统默认浏览器。 */
export function openExternal(url, platform = process.platform) {
  let cmd;
  let args;
  if (platform === "win32") {
    cmd = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", url];
  } else if (platform === "darwin") {
    cmd = "open";
    args = [url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
      child.once("error", (e) => {
        console.error(`[magpie-linkai-daily] open failed: ${e?.message || e}`);
        resolve(false);
      });
      child.once("spawn", () => resolve(true));
    } catch (e) {
      console.error(`[magpie-linkai-daily] open failed: ${e?.message || e}`);
      resolve(false);
    }
  });
}

function isLoopbackName(hostHeader) {
  const raw = String(hostHeader || "").toLowerCase();
  const m = raw.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!m) return false;
  return m[1] === "127.0.0.1" || m[1] === "localhost" || m[1] === "[::1]";
}

function loopbackOrigin(origin, port) {
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}` || origin === `http://[::1]:${port}`;
}

/**
 * 创建服务（不发 listen）。返回 { server, store, session, runTick, close }。
 * @param {{ port?: number, host?: string, stateFile?: string, options?: { autoCheckin?: boolean, checkinTime?: string, siteUrl?: string }, now?: ()=>number, opener?: (url:string)=>Promise<boolean>, clientFactory?: Function, scheduler?: boolean }} cfg
 */
export function createLinkaiServer(cfg = {}) {
  const host = cfg.host || process.env.HOST || "127.0.0.1";
  const loopbackBind = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const now = cfg.now || (() => Date.now());
  const opener = cfg.opener || ((url) => openExternal(url));
  const stateFile = cfg.stateFile || statePath();
  const firstRun = !fs.existsSync(stateFile);
  const store = new StateStore(stateFile, { now });
  // 首次运行：用 magpie 清单里的 options 作为初始设置（之后页面/状态文件里的修改优先）
  if (firstRun && cfg.options) {
    const o = cfg.options;
    store.state.settings = {
      autoCheckin: o.autoCheckin !== false,
      checkinTime: normalizeTime(o.checkinTime, DEFAULT_SETTINGS.checkinTime),
      siteUrl: typeof o.siteUrl === "string" && o.siteUrl.trim() ? o.siteUrl.trim().replace(/\/+$/, "") : DEFAULT_SETTINGS.siteUrl,
    };
    store.save();
  }
  const session = new AccountSession({ store, now, clientFactory: cfg.clientFactory });
  const KEY = process.env.LINKAI_DAILY_KEY !== undefined ? process.env.LINKAI_DAILY_KEY : randomBytes(24).toString("base64url");
  let lastTick = { at: 0, result: null };
  let timer = null;

  const runTick = async () => {
    const r = await runScheduledTick(session, now());
    lastTick = { at: now(), result: r };
    return r;
  };

  function statusPayload() {
    const s = store.state;
    const { day, hm } = zonedDayAndTime(now(), "Asia/Shanghai");
    const acc = s.account;
    return {
      version: VERSION,
      siteUrl: s.settings.siteUrl || DEFAULT_SITE_URL,
      settings: { ...s.settings },
      account: acc
        ? {
            email: acc.email || "",
            hasPassword: !!acc.password,
            hasRefreshToken: !!acc.refreshToken,
            expiresAt: acc.expiresAt || 0,
            tokenExpiring: session.tokenExpiring(acc),
            user: acc.user || null,
            savedAt: acc.savedAt || "",
          }
        : null,
      today: { day, hm, checkin: s.checkins?.[day] || null },
      lastCheckin: s.lastCheckin || null,
      history: Object.values(s.checkins || {})
        .sort((a, b) => String(b.day).localeCompare(String(a.day)))
        .slice(0, 14),
      scheduler: { intervalMs: SCHEDULER_INTERVAL_MS, lastTickAt: lastTick.at, lastTick: lastTick.result },
    };
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    const key = req.headers["x-linkai-key"];
    if (!KEY || key !== KEY) return json(res, 401, { error: "unauthorized" });
    const method = req.method || "GET";

    if (p === "/api/status" && method === "GET") return json(res, 200, statusPayload());

    if (p === "/api/settings" && method === "POST") {
      const body = await readBody(req);
      if (body.siteUrl !== undefined) normalizeSiteUrl(body.siteUrl); // 非法直接抛
      const settings = store.updateSettings(body);
      return json(res, 200, { ok: true, settings, status: statusPayload() });
    }

    if (p === "/api/login" && method === "POST") {
      const body = await readBody(req);
      const email = String(body.email || "").trim();
      const password = String(body.password || "");
      if (!email || !password) return json(res, 400, { error: "请输入邮箱和密码" });
      if (password.length < 6) return json(res, 400, { error: "密码至少 6 位（站点规则）" });
      try {
        const account = await session.adoptLogin(email, password, body.remember === true);
        return json(res, 200, { ok: true, status: statusPayload(), account: { email: account.email, user: account.user || null } });
      } catch (e) {
        return json(res, e?.status >= 400 && e?.status < 500 ? e.status : 502, {
          error: e?.message || "登录失败",
          code: e?.code,
          reason: e?.reason,
        });
      }
    }

    if (p === "/api/token" && method === "POST") {
      const body = await readBody(req);
      try {
        const account = await session.adoptToken(body.accessToken, body.refreshToken || "", body.email || "");
        return json(res, 200, { ok: true, status: statusPayload(), account: { email: account.email, user: account.user || null } });
      } catch (e) {
        return json(res, e?.status === 401 ? 401 : 400, { error: e?.message || "令牌无效", code: e?.code, reason: e?.reason });
      }
    }

    if (p === "/api/logout" && method === "POST") {
      session.clearAccount();
      return json(res, 200, { ok: true, status: statusPayload() });
    }

    if (p === "/api/refresh" && method === "POST") {
      try {
        const user = await session.refreshProfile();
        return json(res, 200, { ok: true, user, status: statusPayload() });
      } catch (e) {
        return json(res, 502, { error: e?.message || "刷新失败", code: e?.code });
      }
    }

    if (p === "/api/checkin" && method === "POST") {
      try {
        const result = await performCheckin(session, now());
        // 手动签到：记入今日历史（outcome 为 claimed/already/failed；不占用自动重试次数）
        recordCheckin(store, now(), { outcome: result.outcome, reward: result.reward, msg: result.msg });
        if (result.outcome === "claimed") session.refreshProfile().catch(() => {});
        return json(res, 200, { ok: result.outcome !== "failed", result, status: statusPayload() });
      } catch (e) {
        return json(res, e?.status && e.status < 500 ? e.status : 502, { error: e?.message || "签到失败", code: e?.code });
      }
    }

    // 生成「已登录」链接（不打开），给页面展示/复制
    if (p === "/api/login-url" && method === "POST") {
      try {
        const urlStr = await session.loginUrl("/keys");
        return json(res, 200, { ok: true, url: urlStr });
      } catch (e) {
        return json(res, 400, { error: e?.message || "无法生成登录链接", code: e?.code });
      }
    }

    // 用系统默认浏览器打开已登录的 /keys
    if (p === "/api/open" && method === "POST") {
      const body = await readBody(req);
      try {
        let target;
        if (body.plain === true) {
          target = `${normalizeSiteUrl(store.state.settings.siteUrl)}/keys`;
        } else {
          target = await session.loginUrl("/keys");
        }
        const opened = await opener(target);
        return json(res, 200, { ok: true, opened, url: target });
      } catch (e) {
        return json(res, 400, { error: e?.message || "无法打开", code: e?.code });
      }
    }

    return json(res, 404, { error: "not found" });
  }

  function serveStatic(req, res, url) {
    let file = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const full = path.resolve(WEB_DIR, "." + file);
    const rel = path.relative(WEB_DIR, full);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("forbidden");
    }
    let data;
    try {
      data = fs.readFileSync(full);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("not found");
    }
    const ext = path.extname(full).toLowerCase();
    const type =
      ext === ".html" ? "text/html; charset=utf-8" :
      ext === ".js" || ext === ".mjs" ? "text/javascript; charset=utf-8" :
      ext === ".css" ? "text/css; charset=utf-8" :
      ext === ".svg" ? "image/svg+xml" :
      ext === ".png" ? "image/png" :
      ext === ".json" ? "application/json; charset=utf-8" :
      "application/octet-stream";
    let body = data;
    if (file === "/index.html") {
      // 只对回环 Host 开放页面；把口令注入 window.__KEY__（不落 URL/日志/磁盘）
      if (!isLoopbackName(req.headers.host)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("page is loopback-only");
      }
      body = Buffer.from(data.toString("utf8").replace("__LINKAI_KEY__", KEY.replace(/[<>&"']/g, "")));
      res.setHeader("Content-Security-Policy", htmlCsp(server.address()?.port || 0));
    }
    res.writeHead(200, { "Content-Type": type, "Content-Length": body.length });
    res.end(body);
  }

  async function handler(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    secHeaders(res);
    // 防 DNS rebinding：只接受回环 Host
    if (!isLoopbackName(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("invalid host");
    }
    const boundPort = server.address()?.port || 0;
    const origin = req.headers.origin;
    if (origin && origin !== "null" && !loopbackOrigin(origin, boundPort)) {
      // 其它网站发来的跨源请求一律拒绝（防 CSRF/偷读页面）
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("cross-origin request refused");
    }
    try {
      if (url.pathname.startsWith("/api/")) {
        // 本机 origin 与沙盒 frame（Origin: null）给 ACAO；口令走自定义头，不依赖 cookie
        applyCors(req, res, boundPort);
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "x-linkai-key, content-type",
            "Access-Control-Max-Age": "600",
          });
          return res.end();
        }
        return await handleApi(req, res, url);
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("method not allowed");
      }
      return serveStatic(req, res, url);
    } catch (e) {
      if (e instanceof LinkaiError) return json(res, e.status >= 400 && e.status < 500 ? e.status : 400, { error: e.message, code: e.code });
      console.error(`[magpie-linkai-daily] handler error: ${e?.stack || e}`);
      if (!res.headersSent) return json(res, 500, { error: "internal error" });
    }
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch((e) => {
      console.error(`[magpie-linkai-daily] unhandled: ${e?.stack || e}`);
      try {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("internal error");
      } catch {}
    });
  });

  function startScheduler() {
    if (cfg.scheduler === false || process.env.LINKAI_DAILY_NO_SCHEDULE === "1") return;
    if (timer) return;
    timer = setInterval(() => {
      runTick().catch((e) => console.error(`[magpie-linkai-daily] scheduler tick error: ${e?.message || e}`));
    }, SCHEDULER_INTERVAL_MS);
    timer.unref?.();
    // 启动后 3 秒先跑一次（补签错过的今天），之后交给 interval
    const first = setTimeout(() => {
      runTick().catch((e) => console.error(`[magpie-linkai-daily] first tick error: ${e?.message || e}`));
    }, 3_000);
    first.unref?.();
  }

  return {
    server,
    store,
    session,
    KEY,
    loopbackBind,
    runTick,
    startScheduler,
    close() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/**
 * 启动服务并 await 到真正监听。返回端口号（或 { port, reused }）。
 * @param {{ port?: number, host?: string, stateFile?: string, options?: object, now?: Function, opener?: Function, clientFactory?: Function, scheduler?: boolean }} cfg
 */
export function startServer(cfg = {}) {
  const port = Number.isInteger(Number(cfg.port)) && Number(cfg.port) > 0 && Number(cfg.port) < 65536 ? Number(cfg.port) : 3499;
  const host = cfg.host || process.env.HOST || "127.0.0.1";
  return new Promise((resolve, reject) => {
    const inst = createLinkaiServer({ ...cfg, port, host });
    const { server } = inst;
    const onErr = (err) => {
      server.off("listening", onListen);
      if (err && err.code === "EADDRINUSE") {
        // 端口已被占用：如果占着的就是我们自己的服务（同构建），静默复用；否则报错
        fetch(`http://127.0.0.1:${port}/api/status`)
          .then((r) => (r.status === 401 || r.ok ? r.headers.get("x-linkai-daily") : null))
          .then((v) => {
            if (v === VERSION) resolve({ port, reused: true, close: () => {} });
            else reject(new Error(`端口 ${port} 已被其它程序占用`));
          })
          .catch(() => reject(new Error(`端口 ${port} 已被其它程序占用`)));
        return;
      }
      reject(err);
    };
    const onListen = () => {
      server.off("error", onErr);
      inst.startScheduler();
      console.log(`[magpie-linkai-daily] listening on http://${host}:${server.address().port}/`);
      const close = () => {
        inst.close();
        try {
          server.close();
        } catch {}
      };
      resolve({ port: server.address().port, reused: false, close });
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(port, host);
  });
}
