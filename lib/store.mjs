// 插件状态存储：~/.config/magpie/linkai-daily.json（与 magpie 其他插件状态同目录）。
//
// 结构（全部字段都可缺省）：
// {
//   "version": 1,
//   "account": {
//     "email": "...", "password": "..."（可选，仅在勾选记住密码时保存）,
//     "accessToken": "...", "refreshToken": "...", "expiresAt": 0,
//     "user": { "id", "email", "balance", "frozen_balance" },
//     "savedAt": "ISO"
//   },
//   "settings": { "autoCheckin": true, "checkinTime": "00:05", "siteUrl": "https://token.cdn01.us" },
//   "checkins": { "2026-12-27": { "day", "at", "outcome", "reward", "msg" } },
//   "lastCheckin": { ...同 checkins 的一项 },
//   "attempts": { "day": "2026-12-27", "count": 1, "lastAt": 0 }
// }
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// 与 page-usage-board 一致：便携安装时插件宿主 cwd 是 magpie 配置目录（含 plugins.json / providers.json）；
// 否则回退 XDG / ~/.config/magpie；MAGPIE_CONFIG_DIR 可显式覆盖。
export function magpieConfigDir(env = process.env) {
  if (env.MAGPIE_CONFIG_DIR) return env.MAGPIE_CONFIG_DIR;
  try {
    const cwd = process.cwd();
    if (
      fs.existsSync(path.join(cwd, "usage.jsonl")) ||
      fs.existsSync(path.join(cwd, "plugins.json")) ||
      fs.existsSync(path.join(cwd, "providers.json"))
    ) {
      return cwd;
    }
  } catch {
    // 继续回退
  }
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, "magpie");
  return path.join(os.homedir(), ".config", "magpie");
}

export const DEFAULT_SETTINGS = {
  autoCheckin: true,
  checkinTime: "00:05",
  siteUrl: "https://token.cdn01.us",
};

const HISTORY_KEEP_DAYS = 60;

function emptyState() {
  return {
    version: 1,
    account: null,
    settings: { ...DEFAULT_SETTINGS },
    checkins: {},
    lastCheckin: null,
    attempts: { day: "", count: 0, lastAt: 0 },
    updatedAt: "",
  };
}

export function statePath(env = process.env) {
  if (env.LINKAI_DAILY_STATE) return env.LINKAI_DAILY_STATE;
  return path.join(magpieConfigDir(env), "linkai-daily.json");
}

/** 校验 "HH:MM"（00:00–23:59）；非法返回 fallback。 */
export function normalizeTime(value, fallback = DEFAULT_SETTINGS.checkinTime) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!(h >= 0 && h <= 23 && min >= 0 && min <= 59)) return fallback;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/** "HH:MM" → 当天分钟数（0–1439）；非法返回 -1。 */
export function hmToMinutes(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || "").trim());
  if (!m) return -1;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!(h >= 0 && h <= 23 && min >= 0 && min <= 59)) return -1;
  return h * 60 + min;
}

export class StateStore {
  constructor(filePath = statePath(), opts = {}) {
    this.file = filePath;
    this.now = opts.now || (() => Date.now());
    this.state = emptyState();
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
        if (raw && typeof raw === "object") {
          const s = emptyState();
          if (raw.account && typeof raw.account === "object") s.account = raw.account;
          if (raw.settings && typeof raw.settings === "object") {
            s.settings = {
              autoCheckin: raw.settings.autoCheckin !== false,
              checkinTime: normalizeTime(raw.settings.checkinTime),
              siteUrl: typeof raw.settings.siteUrl === "string" && raw.settings.siteUrl ? raw.settings.siteUrl : DEFAULT_SETTINGS.siteUrl,
            };
          }
          if (raw.checkins && typeof raw.checkins === "object") s.checkins = raw.checkins;
          if (raw.lastCheckin && typeof raw.lastCheckin === "object") s.lastCheckin = raw.lastCheckin;
          if (raw.attempts && typeof raw.attempts === "object") {
            s.attempts = { day: String(raw.attempts.day || ""), count: Number(raw.attempts.count) || 0, lastAt: Number(raw.attempts.lastAt) || 0 };
          }
          s.updatedAt = raw.updatedAt || "";
          this.state = s;
        }
      }
    } catch (e) {
      console.error(`[magpie-linkai-daily] state file unreadable (${this.file}): ${e?.message || e}`);
      // 损坏的旧文件先备份再继续，避免下一次 save 覆盖掉现场
      try {
        if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + ".corrupt.bak");
      } catch {}
      this.state = emptyState();
    }
    return this.state;
  }

  save() {
    this.state.updatedAt = new Date(this.now()).toISOString();
    pruneHistory(this.state, this.now());
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try {
        fs.chmodSync(this.file, 0o600);
      } catch {
        // Windows 上 chmod 基本无效，忽略
      }
    } catch (e) {
      console.error(`[magpie-linkai-daily] state save failed (${this.file}): ${e?.message || e}`);
    }
  }

  updateSettings(patch = {}) {
    const s = this.state.settings;
    if (typeof patch.autoCheckin === "boolean") s.autoCheckin = patch.autoCheckin;
    if (patch.checkinTime !== undefined) s.checkinTime = normalizeTime(patch.checkinTime);
    if (typeof patch.siteUrl === "string" && patch.siteUrl.trim()) s.siteUrl = patch.siteUrl.trim().replace(/\/+$/, "");
    this.save();
    return { ...s };
  }
}

function pruneHistory(state, now) {
  const keys = Object.keys(state.checkins || {});
  if (keys.length <= HISTORY_KEEP_DAYS) return;
  keys.sort();
  for (const k of keys.slice(0, keys.length - HISTORY_KEEP_DAYS)) delete state.checkins[k];
}

/** 某个时刻在指定 IANA 时区的日期字符串 YYYY-MM-DD，与 HH:MM。 */
export function zonedDayAndTime(instant = Date.now(), timeZone = "Asia/Shanghai") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    hm: `${get("hour")}:${get("minute")}`,
  };
}
