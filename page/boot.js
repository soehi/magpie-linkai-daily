// 把 magpie 的框架导航到本插件的本机服务（127.0.0.1:3499）。
// 优先 window.magpie.service（magpie web 在自己域名下转发的路径）；
// 桌面窗口没有 service，回退 http://127.0.0.1:<port>/，port 取自 manifest options（与 sup 服务端同源）。
// 不探测服务：本页 CSP 是 connect-src 'none'，fetch/XHR 必被拒。meta refresh（8 秒）是最后兜底。
(async () => {
  const DEFAULT_PORT = 3499;
  const words = {
    en: {
      title: "LinkAI Daily",
      bridging: "Connecting to the host bridge…",
      slow: "Bridge is slow — opening the local service…",
      err: (m) => `Bridge did not respond: ${m} — opening the local service…`,
      nobridge: "No host bridge detected — opening the local service…",
      ready: "Service located, navigating…",
      readyLocal: "Ready — opening the local service…",
    },
    zh: {
      title: "LinkAI 每日签到",
      bridging: "正在连接宿主桥接…",
      slow: "桥接响应慢，即将直接打开本机服务…",
      err: (m) => `桥接未响应：${m} —— 将直接打开本机服务…`,
      nobridge: "未检测到宿主桥接，直接打开本机服务…",
      ready: "已定位本机服务，正在跳转…",
      readyLocal: "已就绪，正在打开本机服务…",
    },
  };
  let lang = String(navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
  let port = DEFAULT_PORT;
  let theme = "";
  const bar = document.getElementById("bar");
  const msg = document.getElementById("msg");
  const say = (t, bad) => {
    if (!msg) return;
    msg.textContent = t;
    msg.classList.toggle("bad", !!bad);
  };
  const setBar = (pct, bad) => {
    if (!bar) return;
    bar.style.width = pct + "%";
    if (bar.parentElement) bar.parentElement.classList.toggle("bad", !!bad);
  };
  setBar(18);
  const creep = setInterval(() => setBar(Math.min(38, (parseFloat(bar?.style.width) || 18) + 2.5)), 350);
  let service = "";
  let bridgeErr = "";
  const hasBridge = !!window.magpie;
  try {
    const current = await window.magpie?.ready;
    if (current) {
      if (typeof current.lang === "string" && current.lang) {
        lang = current.lang.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
      if (typeof current.dark === "boolean") theme = current.dark ? "dark" : "light";
    }
  } catch (e) {
    bridgeErr = (e && e.message) || "bridge handshake failed";
  }
  try {
    const options = await window.magpie?.options?.get?.();
    const n = Number(options?.port);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
  } catch {
    // 用声明的默认端口
  }
  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch {
    // 桌面窗口直接走回环
  }
  clearInterval(creep);
  const w = words[lang];
  document.title = w.title;
  const head = document.querySelector(".box b");
  if (head) head.textContent = w.title;
  if (bridgeErr) {
    setBar(30, true);
    say(w.err(bridgeErr), true);
  } else if (!hasBridge) {
    setBar(72);
    say(w.nobridge);
  } else {
    setBar(72);
    say(service ? w.ready : w.readyLocal);
  }
  let target = service || `http://127.0.0.1:${port}/`;
  try {
    const u = new URL(target, location.href);
    u.searchParams.set("lang", lang);
    if (theme) u.searchParams.set("theme", theme);
    target = u.href;
  } catch {
    target += (target.includes("?") ? "&" : "?") + "lang=" + lang + (theme ? "&theme=" + theme : "");
  }
  const go = document.getElementById("go");
  if (go) go.setAttribute("content", "0;url=" + target);
  setTimeout(() => {
    try {
      location.replace(target);
    } catch {
      // meta refresh 仍会跳转
    }
  }, 350);
})();
