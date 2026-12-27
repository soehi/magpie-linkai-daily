// LinkAI 每日签到（magpie-linkai-daily）—— Magpie 页面插件入口。
//
// 结构（同官方 @magpie-community/page-usage-board 的两层做法）：
//   1. 本文件作为 OpenCode v1 插件被 magpie 的 Bun 宿主加载。模块导入零副作用；
//      只有 magpie 调用 plugin.server(input, options) 时才启动本机服务，并 await 到真正监听。
//   2. page/index.html + page/boot.js 是 magpie 托管的「带路页」：优先跳 window.magpie.service
//      （magpie web 在自己域名下的转发路径），桌面回退 http://127.0.0.1:3499/。
//      本机服务（lib/server.mjs）监听 127.0.0.1，提供管理页 + /api/* + 每日签到调度器。
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
let starting = null;
let current = null;

function cleanPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

const plugin = {
  id: "magpie-linkai-daily",
  server: async (_input, options) => {
    if (!starting) {
      const port = cleanPort(options?.port);
      starting = import(pathToFileURL(path.join(here, "lib", "server.mjs")).href)
        .then((m) =>
          m.startServer({
            port: port ?? cleanPort(process.env.PORT),
            options: {
              autoCheckin: options?.autoCheckin,
              checkinTime: options?.checkinTime,
              siteUrl: options?.siteUrl,
            },
          }),
        )
        .then((info) => {
          current = info;
          return { ok: true, port: info.port, reused: info.reused };
        })
        .catch((err) => {
          starting = null; // 允许 magpie 下次调用重试
          console.error("[magpie-linkai-daily] server not started:", err?.message || err);
          throw err;
        });
    }
    return await starting;
  },
};

export default plugin;

/** 停止本模块启动的服务（关闭监听与定时器；测试/热重载用）。 */
export function stopServer() {
  try {
    current?.close?.();
  } catch {}
  current = null;
  starting = null;
}

// 手动启动入口：node index.mjs（与 lib/server.mjs 直跑等价）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  plugin.server().catch((e) => {
    console.error(`[magpie-linkai-daily] not started: ${e?.message || e}`);
    process.exit(1);
  });
}
