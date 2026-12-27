// 管理页逻辑：所有数据都走同源 /api/*，请求头带 x-linkai-key = window.__KEY__（服务端注入的本次启动口令）。
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = window.__KEY__ || "";
  const state = { status: null, busy: false };

  async function api(path, opts = {}) {
    const headers = { "x-linkai-key": KEY };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    let res;
    try {
      res = await fetch(path, {
        method: opts.method || "GET",
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    } catch (e) {
      throw new Error(`本机服务不可用：${e?.message || e}`);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text || `HTTP ${res.status}` };
    }
    if (!res.ok || data.error) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }

  let toastTimer = null;
  function toast(text, bad = false) {
    const el = $("toast");
    if (!text) {
      el.hidden = true;
      return;
    }
    el.textContent = text;
    el.classList.toggle("bad", bad);
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 6000);
  }

  function msg(id, text, kind = "") {
    const el = $(id);
    if (!el) return;
    el.textContent = text || "";
    el.classList.remove("ok", "bad");
    if (kind) el.classList.add(kind);
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(d);
    } catch {
      return d.toLocaleString();
    }
  }

  function toMin(hm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || ""));
    return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
  }

  function outcomeLabel(o) {
    if (o === "claimed") return "签到成功";
    if (o === "already") return "今日已签到";
    if (o === "failed") return "失败";
    return o || "—";
  }

  function render() {
    const s = state.status;
    if (!s) return;
    const acc = s.account;
    $("ver").textContent = `v${s.version || ""}`;

    // 顶栏
    const accPill = $("acc-pill");
    if (acc) {
      accPill.textContent = acc.email || (acc.user && acc.user.email) || "已保存账号";
      accPill.className = "pill ok";
      if (acc.email) $("email").value = acc.email;
      $("remember").checked = acc.hasPassword;
    } else {
      accPill.textContent = "未登录";
      accPill.className = "pill muted";
    }
    const balancePill = $("balance-pill");
    if (acc && acc.user && Number.isFinite(Number(acc.user.balance))) {
      balancePill.hidden = false;
      balancePill.textContent = `可用余额 ¥${Number(acc.user.balance).toFixed(2)}`;
      balancePill.className = "pill ok";
      $("balance-val").textContent = `¥${Number(acc.user.balance).toFixed(2)}`;
    } else {
      balancePill.hidden = true;
      $("balance-val").textContent = "—";
    }
    const todayPill = $("today-pill");
    const today = s.today || {};
    if (today.checkin) {
      todayPill.hidden = false;
      todayPill.textContent = `${today.day} ${outcomeLabel(today.checkin.outcome)}`;
      todayPill.className = "pill " + (today.checkin.outcome === "claimed" || today.checkin.outcome === "already" ? "ok" : "bad");
    } else {
      todayPill.hidden = true;
    }

    // 签到区
    $("today-state").textContent = today.checkin ? outcomeLabel(today.checkin.outcome) : "今日未签到";
    $("today-reward").textContent = today.checkin && Number(today.checkin.reward) ? `¥${Number(today.checkin.reward).toFixed(2)}` : "—";
    $("last-checkin").textContent = s.lastCheckin ? `${fmtTime(s.lastCheckin.at)} ${outcomeLabel(s.lastCheckin.outcome)}` : "—";
    const sched = $("sched-state");
    if (!s.settings.autoCheckin) sched.textContent = "自动签到已关闭";
    else if (!acc) sched.textContent = "每天 " + s.settings.checkinTime + " 自动签到";
    else if (today.checkin && (today.checkin.outcome === "claimed" || today.checkin.outcome === "already")) sched.textContent = "今日已完成";
    else if (toMin(today.hm) >= toMin(s.settings.checkinTime)) sched.textContent = "今日待签 / 重试中";
    else sched.textContent = "今日 " + s.settings.checkinTime + " 触发";

    // 表单
    $("auto").checked = !!s.settings.autoCheckin;
    $("time").value = s.settings.checkinTime || "00:05";
    $("site").value = s.siteUrl || "https://token.cdn01.us";
    $("site-link").href = `${(s.siteUrl || "https://token.cdn01.us").replace(/\/+$/, "")}/keys`;

    // 按钮可用性
    const hasAcc = !!acc;
    const busy = state.busy;
    $("btn-open").disabled = !hasAcc || busy;
    $("btn-checkin").disabled = !hasAcc || busy;
    $("btn-refresh").disabled = !hasAcc || busy;
    $("btn-copy").disabled = !hasAcc || busy;
    $("btn-logout").disabled = !hasAcc || busy;
    $("btn-login").disabled = busy;

    // 历史
    const tbody = $("history-body");
    const rows = Array.isArray(s.history) ? s.history : [];
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted">暂无记录</td></tr>';
    } else {
      tbody.textContent = "";
      for (const r of rows) {
        const tr = document.createElement("tr");
        const cells = [
          r.day || "—",
          fmtTime(r.at),
          outcomeLabel(r.outcome),
          Number(r.reward) ? `¥${Number(r.reward).toFixed(2)}` : "—",
          r.msg || "",
        ];
        cells.forEach((text, i) => {
          const td = document.createElement("td");
          td.textContent = text;
          if (i === 2) td.className = `out-${r.outcome || "failed"}`;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
    }
  }

  async function reload() {
    try {
      state.status = await api("/api/status");
      render();
    } catch (e) {
      toast(`读取状态失败：${e.message}`, true);
    }
  }

  async function withBusy(btn, fn) {
    if (state.busy) return;
    state.busy = true;
    render();
    try {
      await fn();
    } finally {
      state.busy = false;
      render();
    }
  }

  // 登录
  $("form-login").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const email = $("email").value.trim();
    const password = $("password").value;
    const remember = $("remember").checked;
    msg("login-msg", "正在登录…");
    withBusy("btn-login", async () => {
      try {
        const r = await api("/api/login", { method: "POST", body: { email, password, remember } });
        state.status = r.status;
        $("password").value = "";
        msg("login-msg", `登录成功${r.account?.user?.email ? "：" + r.account.user.email : ""}`, "ok");
        toast("已保存账号与令牌");
      } catch (e) {
        msg("login-msg", `登录失败：${e.message}`, "bad");
      }
    });
  });

  // 粘贴令牌
  $("form-token").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const accessToken = $("token-access").value.trim();
    const refreshToken = $("token-refresh").value.trim();
    msg("token-msg", "正在校验令牌…");
    withBusy("btn-token", async () => {
      try {
        const r = await api("/api/token", { method: "POST", body: { accessToken, refreshToken } });
        state.status = r.status;
        $("token-access").value = "";
        $("token-refresh").value = "";
        msg("token-msg", "令牌有效，已保存", "ok");
      } catch (e) {
        msg("token-msg", `令牌无效：${e.message}`, "bad");
      }
    });
  });

  // 打开已登录的 /keys（系统默认浏览器）
  $("btn-open").addEventListener("click", () =>
    withBusy("btn-open", async () => {
      try {
        const r = await api("/api/open", { method: "POST", body: { redirect: "/keys" } });
        toast(r.opened ? "已在默认浏览器打开已登录的 /keys" : "浏览器未能打开，可用「复制登录链接」手动粘贴", !r.opened);
      } catch (e) {
        toast(`打开失败：${e.message}`, true);
      }
    }),
  );

  // 立即签到
  $("btn-checkin").addEventListener("click", () =>
    withBusy("btn-checkin", async () => {
      msg("checkin-msg", "正在签到…");
      try {
        const r = await api("/api/checkin", { method: "POST", body: {} });
        state.status = r.status;
        const ok = r.result && (r.result.outcome === "claimed" || r.result.outcome === "already");
        msg("checkin-msg", r.result?.msg || (ok ? "已完成" : "签到失败"), ok ? "ok" : "bad");
        toast(r.result?.msg || "签到完成", !ok);
      } catch (e) {
        msg("checkin-msg", `签到失败：${e.message}`, "bad");
      }
    }),
  );

  // 刷新余额
  $("btn-refresh").addEventListener("click", () =>
    withBusy("btn-refresh", async () => {
      try {
        const r = await api("/api/refresh", { method: "POST", body: {} });
        state.status = r.status;
        toast("已刷新余额 / 资料");
      } catch (e) {
        toast(`刷新失败：${e.message}`, true);
      }
    }),
  );

  // 复制登录链接
  $("btn-copy").addEventListener("click", () =>
    withBusy("btn-copy", async () => {
      try {
        const r = await api("/api/login-url", { method: "POST", body: {} });
        try {
          await navigator.clipboard.writeText(r.url);
          toast("登录链接已复制（含令牌，别发给别人）");
        } catch {
          prompt("复制下面的登录链接（含令牌，别发给别人）：", r.url);
        }
      } catch (e) {
        toast(`生成失败：${e.message}`, true);
      }
    }),
  );

  // 退出
  $("btn-logout").addEventListener("click", () =>
    withBusy("btn-logout", async () => {
      try {
        const r = await api("/api/logout", { method: "POST", body: {} });
        state.status = r.status;
        toast("已清除本机保存的账号与令牌");
      } catch (e) {
        toast(`退出失败：${e.message}`, true);
      }
    }),
  );

  // 保存设置
  $("btn-save").addEventListener("click", () =>
    withBusy("btn-save", async () => {
      try {
        const body = {
          autoCheckin: $("auto").checked,
          checkinTime: $("time").value || "00:05",
          siteUrl: $("site").value.trim() || "https://token.cdn01.us",
        };
        const r = await api("/api/settings", { method: "POST", body });
        state.status = r.status;
        msg("settings-msg", "设置已保存", "ok");
        toast("设置已保存");
      } catch (e) {
        msg("settings-msg", `保存失败：${e.message}`, "bad");
      }
    }),
  );

  // 站点链接：在沙盒 frame 里 target=_blank 可能被拦，改走 /api/open 用系统浏览器打开
  $("site-link").addEventListener("click", (ev) => {
    ev.preventDefault();
    api("/api/open", { method: "POST", body: { plain: true } })
      .then((r) => {
        if (!r.opened) {
          const url = $("site-link").href;
          try {
            navigator.clipboard.writeText(url);
            toast("已复制站点地址到剪贴板");
          } catch {}
        }
      })
      .catch((e) => toast(`打开失败：${e.message}`, true));
  });

  reload();
  setInterval(reload, 30_000);
})();
