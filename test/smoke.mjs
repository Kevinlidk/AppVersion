/**
 * API 冒烟测试(离线运行,不依赖 wrangler 与网络):
 *   npm test   或   node test/smoke.mjs
 *
 * 通过 mock 全局 fetch(GitHub / Chocolatey / 通知 webhook)与 KV,
 * 对 Worker 的 API 逻辑、鉴权、定时检查与通知推送做验证。
 */
import worker from "../src/worker.js";
import { FileKV, createAssets, buildEnv, startServer } from "../docker/server.mjs";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";

/** 测试专用临时目录(每次进程唯一) */
function tmpDir() {
  const d = path.join(os.tmpdir(), "appversion-smoke-" + process.pid);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/* ── mock 外部 API ── */
let ghMode = "ok"; // ok | notfound | ratelimited
let chocoMode = "ok"; // ok | notfound | blocked | odataonly
let ciscoMode = "ok"; // ok | blocked | garbage
let tenableMode = "ok"; // ok | badjson | norel | empty
let zscalerMode = "ok"; // ok | notfound-all | badjson | noentries
let veeamMode = "ok"; // ok | notab | garbage
let vmwareMode = "ok"; // ok | empty | multiple
let wingetMode = "ok"; // ok | notfound
const hookCalls = [];
let wecomMode = "ok"; // ok | bizerror(HTTP 200 但业务 errcode 非 0)
const wecomCalls = [];

const ghBody = {
  tag_name: "v2.0.0",
  html_url: "https://github.com/foo/bar/releases/tag/v2.0.0",
  published_at: "2026-01-01T00:00:00Z",
  assets: [],
};

/** 构造 GitHub Release 响应,附带指定资产名单(字符串或 {name,digest} 对象) */
function ghReleaseWith(assetNames) {
  return {
    tag_name: "v2.0.0",
    html_url: "https://github.com/foo/bar/releases/tag/v2.0.0",
    published_at: "2026-01-01T00:00:00Z",
    assets: assetNames.map((a) => {
      const n = typeof a === "string" ? a : a.name;
      const asset = {
        name: n,
        browser_download_url: "https://github.com/foo/bar/releases/download/v2.0.0/" + encodeURIComponent(n),
      };
      if (typeof a === "object" && a.digest) asset.digest = a.digest;
      return asset;
    }),
  };
}
let ghAssets = null; // 非 null 时返回带资产的响应
const chocoXml =
  '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">' +
  "<entry><updated>2026-01-01T00:00:00Z</updated>" +
  '<m:properties xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">' +
  '<d:Version xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices">9.9.9</d:Version>' +
  "</m:properties></entry></feed>";
const wingetEntries = [
  { name: "1.0.0", type: "dir" },
  { name: "9.9.9", type: "dir" },
  { name: "9.10.0", type: "dir" },
  { name: "readme.md", type: "file" },
];

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input && input.url;
  const u = url || "";

  if (u.startsWith("https://api.github.com/repos/microsoft/winget-pkgs/contents/")) {
    if (wingetMode === "notfound") {
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    // 嵌套分组目录:包目录里有一级「2020」,真实版本在其下(Adobe.Acrobat.Pro 结构)
    // 子包目录结构:版本目录与 Host/QuickSupport 子包混在同一层(TeamViewer)
    if (u.includes("/TeamViewer/TeamViewer")) {
      if (u.endsWith("/TeamViewer/TeamViewer")) {
        return new Response(JSON.stringify([
          { name: "15.82.6", type: "dir" },
          { name: "15.83.5", type: "dir" },
          { name: "Host", type: "dir" },
          { name: "QuickSupport", type: "dir" },
        ]), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/TeamViewer/TeamViewer/Host")) {
        return new Response(JSON.stringify([{ name: "15.83.5", type: "dir" }]),
          { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/TeamViewer/TeamViewer/QuickSupport")) {
        return new Response(JSON.stringify([{ name: "15.82.6", type: "dir" }]),
          { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.includes("/Adobe/Acrobat/Pro")) {
      if (u.endsWith("/Adobe/Acrobat/Pro")) {
        return new Response(JSON.stringify([
          { name: "2020", type: "dir" },
          { name: "26.002.21901", type: "dir" },
          { name: "26.002.22031", type: "dir" },
        ]), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/Adobe/Acrobat/Pro/2020")) {
        return new Response(JSON.stringify([
          { name: "20.001.30002", type: "dir" },
        ]), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(wingetEntries), { status: 200, headers: { "content-type": "application/json" } });
  }
  // 版本目录最后一次提交时间(用于「按 last commit date 判定最新」)
  if (u.startsWith("https://api.github.com/repos/microsoft/winget-pkgs/commits?path=")) {
    const path = decodeURIComponent((u.match(/path=([^&]+)/) || [])[1] || "");
    // 2020/20.001.30002 是很久以前的提交;26.002.22031 最近提交
    const date = path.includes("2020/") || path.endsWith("/2020")
      ? "2021-03-01T00:00:00Z"
      : path.includes("26.002.22031")
        ? "2026-10-14T16:04:17Z"
        : path.includes("26.002.21901")
          ? "2026-08-01T00:00:00Z"
          : "2026-01-01T00:00:00Z";
    return new Response(JSON.stringify([{ commit: { committer: { date }, message: "New version" } }]),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  // installer.yaml:模拟 winget 清单(含 x64/arm/x86 三种架构与 exe/msi 两种类型)
  if (u.startsWith("https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/")) {
    if (wingetMode === "notfound") return new Response("Not Found", { status: 404 });
    // 子包目录下没有本包的 installer.yaml:Host/15.83.5 里只有 Host 包的清单
    if (u.includes("/TeamViewer/TeamViewer/")) {
      if (u.includes("/Host/") || u.includes("/QuickSupport/")) return new Response("Not Found", { status: 404 });
      const yaml = [
        "PackageIdentifier: TeamViewer.TeamViewer",
        "PackageVersion: 15.83.5",
        "InstallerType: exe",
        "Installers:",
        "  - Architecture: x64",
        "    InstallerUrl: https://dl.example.com/TeamViewer_Setup_x64.exe",
        "    InstallerSha256: " + "c".repeat(64),
        "ManifestType: installer",
      ].join("\n");
      return new Response(yaml, { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (u.includes("/Adobe/Acrobat/Pro/")) {
      const yaml = [
        "PackageIdentifier: Adobe.Acrobat.Pro",
        "PackageVersion: 26.002.22031",
        "InstallerType: exe",
        "Installers:",
        "  - Architecture: x64",
        "    InstallerUrl: https://dl.example.com/Acrobat-x64.exe",
        "    InstallerSha256: " + "a".repeat(64),
        "ManifestType: installer",
      ].join("\n");
      return new Response(yaml, { status: 200, headers: { "content-type": "text/plain" } });
    }
    const yaml = [
      "PackageIdentifier: VideoLAN.VLC",
      "PackageVersion: 9.10.0",
      "InstallerType: nullsoft",
      "Installers:",
      "  - Architecture: x86",
      "    InstallerUrl: https://dl.example.com/vlc-win32.exe",
      "    InstallerSha256: 1111111111111111111111111111111111111111111111111111111111111111",
      "  - Architecture: x64",
      "    InstallerUrl: https://dl.example.com/vlc-win64.exe",
      "    Scope: user",
      "    InstallerSha256: 2222222222222222222222222222222222222222222222222222222222222222",
      "    ProductCode: {A1B2C3D4-E5F6-4A5B-8C9D-0E1F2A3B4C5D}",
      "  - Architecture: arm64",
      "    InstallerUrl: https://dl.example.com/vlc-winarm64.exe",
      "ManifestType: installer",
    ].join("\n");
    return new Response(yaml, { status: 200, headers: { "content-type": "text/plain" } });
  }
  // VMware Tools 官方 x64 安装包目录(nginx autoindex)
  if (u.startsWith("https://packages.vmware.com/tools/releases/latest/windows/x64/")) {
    const row = (name, date, size) =>
      '<tr><td><img src="data:image/gif;base64,R0lGOD" alt="DIR">&nbsp;' +
      '<a href="' + name + '">' + name + '</a></td><td>' + date + '</td><td>' + size + '</td></tr>';
    if (vmwareMode === "empty") {
      return new Response('<html><body><table>' + row("README.txt", "2026-01-01 00:00Z", "1 KB") + '</table></body></html>',
        { status: 200, headers: { "content-type": "text/html" } });
    }
    const rows = vmwareMode === "multiple"
      // 同版本更大 build 应胜出;旧版本不得被选中
      ? row("VMware-tools-13.0.9-25000000-x64.exe", "2026-06-01 00:00Z", "140 MB") +
        row("VMware-tools-13.1.10-25901045-x64.exe", "2026-11-24 09:32Z", "150 MB") +
        row("VMware-tools-13.1.10-25909999-x64.exe", "2026-11-25 10:00Z", "151 MB")
      : row("VMware-tools-13.1.10-25901045-x64.exe", "2026-11-24 09:32Z", "150 MB");
    return new Response('<html><body><table>' +
      '<tr><th>Name</th><th>Last modified</th><th>Size</th></tr>' +
      row("../", "-", "-") + rows + '</table></body></html>',
      { status: 200, headers: { "content-type": "text/html" } });
  }
  // Veeam 最新版本下载页(HTML):Current/Previous 两个 tab 都在同一页
  if (u.startsWith("https://www.veeam.com/products/downloads/latest-version.html")) {
    if (veeamMode === "garbage") return new Response("<html><body>no tables</body></html>", { status: 200 });
    const row = (nameHtml, ver, date) =>
      '<tr name="product-name" class="tit"><td colspan="3"><strong>' + nameHtml + '</strong></td></tr>' +
      '<tr name="product-version"><td><span>Version : ' + ver + '</span></td>' +
      '<td><span>' + date + '</span></td></tr>';
    const current = [
      row("Veeam Software Appliance 13.2", "13.2.0.99", "December 1, 2026"),
      row("Veeam Backup &amp; Replication 13.2", "13.2.0.193", "December 1, 2026"),
      row("Veeam Backup &amp; Replication Console 13.0.3", "13.0.3.1000", "November 1, 2026"),
      row("Veeam ONE 13.2", "13.2.0.55", "December 1, 2026"),
    ].join("");
    // Previous 区放一个更高的假版本,用来断言解析只取 Current 区
    const previous = row("Veeam Backup &amp; Replication 99.0", "99.0.0.1", "January 1, 2020");
    const html = veeamMode === "notab"
      ? "<html><body>" + current + previous + "</body></html>"
      : '<html><body><div id="tab-current-versions" class="aem-tab-content active">' + current + '</div>' +
        '<div id="tab-previous-versions" class="aem-tab-content">' + previous + "</div></body></html>";
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }
  // Zscaler 帮助中心同源 JSON:按 url_alias 年份 + OS/版本线参数返回
  if (u.startsWith("https://help.zscaler.com/zapi/fetch-data?")) {
    const q = new URL(u).searchParams;
    const alias = q.get("url_alias") || "";
    const year = (alias.match(/summary-(\d{4})$/) || [])[1] || "";
    const os = q.get("applicable_category") || "Windows";
    const line = q.get("applicable_parent_version") || "all";
    if (zscalerMode === "badjson") return new Response("<html>oops</html>", { status: 200 });
    // 只有 2026 年有文章(其它年份按官方行为返回 Page Not Found)
    if (zscalerMode === "notfound-all" || year !== "2026") {
      return new Response(JSON.stringify({
        data: { body: { title: "Page Not Found", message: "not found" } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (zscalerMode === "noentries") {
      return new Response(JSON.stringify({ data: { body: { release_notes: { subordinateCategories: {} } } } }),
        { status: 200, headers: { "content-type": "application/json" } });
    }
    const mk = (date, rows) => ({
      title: date,
      rn_version: rows.map((v) => ({ [v]: v, date })),
      release: {
        available: rows.map((v) => ({
          version: v,
          title: `Release Available: Client Connector ${v} for ${os}`,
          entries: [],
        })),
      },
    });
    // 固定样本:同日多版本 + 跨日;Zscaler 只在 Windows 下返回数据,其它 OS 返回同一结构(便于断言 OS 传参生效)
    const entries = {
      "2026-11-30": mk("2026-11-30", ["4.8.0.353", "4.8.0.300"]),
      "2026-11-25": mk("2026-11-25", ["4.8.0.284", "4.9.0.540"]),
      "2026-11-03": mk("2026-11-03", ["4.8.0.267"]),
    };
    const sub = { all: "All", "5.0": "5.0", "4.9": "4.9", "4.8": "4.8", "4.7": "4.7" };
    return new Response(JSON.stringify({
      data: {
        info: { status: 200, url: alias },
        body: {
          title: year ? `Client Connector App Release Summary (${year})` : "Page Not Found",
          release_notes: {
            mainCategories: { 2891: "Windows", 2896: "macOS" },
            subordinateCategories: sub,
            entries,
          },
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  // Tenable 下载页 JSON:分组键名带版本 + 文件项 version 字段 + Plugins Archive 干扰项
  if (u === "https://www.tenable.com/downloads/api/v2/pages/nessus-agents") {
    if (tenableMode === "badjson") return new Response("<html>oops</html>", { status: 200 });
    if (tenableMode === "norel") return new Response(JSON.stringify({ releases: {} }), { status: 200 });
    if (tenableMode === "empty") return new Response(JSON.stringify({ releases: { latest: { "Plugins Archive": [] } } }), { status: 200 });
    return new Response(JSON.stringify({
      signing_keys: [],
      releases: {
        latest: {
          "Plugins Archive": [
            { file: "Agent_plugins_expires_2026-12-04.tgz", version: null, os: null },
          ],
          "Nessus Agents - 11.2.4": [
            { file: "NessusAgent-11.2.4.dmg", version: "11.2.4", os: null },
            { file: "NessusAgent-11.2.4-x64.msi", version: "11.2.4", os: "windows" },
          ],
          "Nessus Agents - 11.3.0": [
            { file: "NessusAgent-11.3.0-x64.msi", version: "11.3.0", os: "windows" },
          ],
          "Nessus Agents - 9.9.9": [
            { file: "NessusAgent-9.9.9-x64.msi", version: "9.9.9", os: "windows" },
          ],
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  // Cisco Release Notes:模拟含多个版本 + 一个模块版本(不应被选中)
  if (u.includes("release-notes-cisco-secure-client-5-1.html")) {
    if (ciscoMode === "blocked") return new Response("Forbidden", { status: 403 });
    if (ciscoMode === "garbage") return new Response("<html><body>no versions here</body></html>", { status: 200 });
    const html = [
      "<html><body>",
      "<h3>Cisco Secure Client 5.1.20.333 New Features</h3>",
      "<h3>Cisco Secure Client 5.1.19.1862 New Features</h3>",
      "<h3>Cisco Secure Client 5.1.18.314 New Features</h3>",
      "<p>Zero Trust Access—5.1.20.7023</p>",
      "<p>Cisco Secure Client 5.1.9.113 New Features</p>",
      "<p>Cisco Secure Client 5.1.20.333</p>",
      "</body></html>",
    ].join("\n");
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  }
  if (u.startsWith("https://community.chocolatey.org/api/v2/package/")) {
    if (chocoMode === "blocked") {
      return new Response("Forbidden", { status: 403 });
    }
    if (chocoMode === "notfound") {
      return new Response("Not Found", { status: 404 });
    }
    // 主路径:302 指向 nupkg,文件名即 包ID.版本.nupkg;odataonly 时不返回 Location
    if (chocoMode !== "odataonly") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://packages.chocolatey.org/vlc.9.9.9.nupkg" },
      });
    }
    return new Response("", { status: 200 });
  }
  if (u.startsWith("https://community.chocolatey.org/api/v2/Packages()") ||
      u.startsWith("https://community.chocolatey.org/api/v2/FindPackagesById()")) {
    if (chocoMode === "blocked") return new Response("Forbidden", { status: 403 });
    if (chocoMode === "notfound") {
      return new Response('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>', { status: 200, headers: { "content-type": "application/atom+xml" } });
    }
    return new Response(chocoXml, { status: 200, headers: { "content-type": "application/atom+xml" } });
  }
  if (u.startsWith("https://api.github.com/")) {
    if (ghMode === "notfound") {
      if (u.includes("/releases?")) {
        return new Response(JSON.stringify([ghBody]), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    if (ghMode === "ratelimited") {
      const reset = Math.floor(Date.now() / 1000) + 600;
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
        },
      });
    }
    return new Response(JSON.stringify(ghAssets ? ghReleaseWith(ghAssets) : ghBody), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (u === "https://notify.example/hook") {
    hookCalls.push({ url: u, body: init && init.body });
    return new Response("{}", { status: 200 });
  }
  // 企业微信群机器人 webhook:记录 payload,可模拟业务错误(HTTP 200 但 errcode 非 0)
  if (u.startsWith("https://qyapi.weixin.qq.com/cgi-bin/webhook/send")) {
    const body = JSON.parse((init && init.body) || "{}");
    wecomCalls.push({ url: u, body });
    if (wecomMode === "bizerror") {
      return new Response(JSON.stringify({ errcode: 93000, errmsg: "invalid webhook key" }),
        { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  // 官方自查渠道的模拟响应
  if (u.startsWith("https://official.example/")) {
    if (u.includes("/notjson")) return new Response("<html>oops</html>", { status: 200 });
    if (u.includes("/missing")) return new Response(JSON.stringify({ releases: [] }), { status: 200, headers: { "content-type": "application/json" } });
    if (u.includes("/chrome")) {
      return new Response(
        JSON.stringify({ releases: [{ version: "156.0.8078.80", fraction: 1 }, { version: "155.0.8059.85" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        "releases-index": [
          { "channel-version": "11.0", "latest-release": "11.0.0-rc.3" },
          { "channel-version": "10.0", "latest-release": "10.0.14" },
          { "channel-version": "9.0", "latest-release": "9.0.22" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  return realFetch(input, init);
};

/* ── KV stub ── */
function makeKV() {
  const store = new Map();
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
  };
}

const ADMIN_PASSWORD = "test-pass-123";
const env = { APP_KV: makeKV(), ADMIN_PASSWORD, CHECK_GAP_MS: "1" };
const ctx = { waitUntil() {}, passThroughOnException() {} };

/* 登录态 Cookie 注入 */
let adminCookie = "";
const call = (path, opts = {}) => {
  const headers = { ...(opts.headers || {}) };
  if (adminCookie) headers.cookie = "av_session=" + adminCookie;
  return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), env, ctx);
};
async function loginAs(envX, password) {
  const res = await worker.fetch(
    new Request("http://localhost/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    }),
    envX,
    ctx
  );
  const setc = res.headers.get("set-cookie") || "";
  return { res, cookie: (setc.match(/av_session=([^;]+)/) || [])[1] || "" };
}
const bodyOf = async (res) => {
  const t = await res.text();
  try { return JSON.parse(t); } catch { return t; }
};
const post = (b) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(b),
});
const put = (b) => ({
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(b),
});

let passed = 0, failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  ✓ " + name);
  } catch (e) {
    failed++;
    console.error("  ✗ " + name + " — " + e.message);
  }
}
function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error((msg || "值不相等") + ": " + a + " ≠ " + b);
}

console.log("API 冒烟测试\n");

/* ── 鉴权 ── */

await test("未配置 ADMIN_PASSWORD 时,编辑接口一律拒绝并提示配置", async () => {
  const envX = { APP_KV: makeKV() };
  const res = await worker.fetch(new Request("http://localhost/api/apps", post({ name: "X" })), envX, ctx);
  assertEq(res.status, 500, "状态码");
  const b = await bodyOf(res);
  if (!/ADMIN_PASSWORD/.test(b.error)) throw new Error("提示缺少 ADMIN_PASSWORD: " + b.error);
});

await test("配置密码但未登录:编辑类接口 401,查看接口公开", async () => {
  assertEq((await call("/api/apps", post({ name: "X" }))).status, 401, "POST");
  assertEq((await call("/api/apps/abc", put({ name: "X" }))).status, 401, "PUT");
  assertEq((await call("/api/apps/abc", { method: "DELETE" })).status, 401, "DELETE");
  assertEq((await call("/api/apps/abc/refresh", { method: "POST" })).status, 401, "refresh");
  assertEq((await call("/api/apps")).status, 200, "GET 列表公开");
});

await test("GET /api/session 返回配置与登录状态", async () => {
  const s = await bodyOf(await call("/api/session"));
  assertEq(s, { admin: false, configured: true }, "会话状态");
});

await test("登录:错误密码 401;正确密码种下会话 Cookie", async () => {
  const bad = await call("/api/login", post({ password: "wrong" }));
  assertEq(bad.status, 401, "错误密码状态码");
  if (!/密码错误/.test((await bodyOf(bad)).error)) throw new Error("提示文案不符");
  const { res, cookie } = await loginAs(env, ADMIN_PASSWORD);
  assertEq(res.status, 200, "登录状态码");
  if (!cookie) throw new Error("未种下会话 Cookie");
  adminCookie = cookie;
  const s = await bodyOf(await call("/api/session"));
  assertEq(s.admin, true, "登录态");
});

await test("登录限流:同一 IP 连续失败 10 次后 429 锁定", async () => {
  const env3 = { APP_KV: makeKV(), ADMIN_PASSWORD: "p" };
  let last;
  for (let i = 0; i < 11; i++) {
    last = await worker.fetch(
      new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "nope" }) }),
      env3, ctx
    );
  }
  assertEq(last.status, 429, "第 11 次应被锁定");
});

await test("退出登录后会话立即失效,需重新登录", async () => {
  const lo = await call("/api/logout", { method: "POST" });
  assertEq(lo.status, 200, "退出状态码");
  const res = await call("/api/apps", post({ name: "X" }));
  assertEq(res.status, 401, "旧会话应失效");
  const { cookie } = await loginAs(env, ADMIN_PASSWORD);
  if (!cookie) throw new Error("重新登录失败");
  adminCookie = cookie;
});

/* ── 应用 CRUD(管理员)── */

await test("首次 GET 自动注入 Google Chrome 示例应用", async () => {
  const list = await bodyOf(await call("/api/apps"));
  const sample = list.find((a) => a.packageId === "googlechrome");
  if (!sample) throw new Error("示例应用缺失");
  assertEq(sample.channel, "chocolatey", "示例渠道");
  assertEq(sample.name, "Google Chrome", "示例名称");
  assertEq(sample.notify, false, "推送通知默认关闭");
});

await test("POST 新增 GitHub 应用成功,字段归一化", async () => {
  const res = await call("/api/apps", post({ name: "Foo Bar", channel: "github", repo: "https://github.com/foo/bar/", version: "v1.0.0", note: "测试" }));
  assertEq(res.status, 201, "状态码");
  const app = await bodyOf(res);
  assertEq(app.repo, "foo/bar", "repo 归一化");
  assertEq(app.notify, false, "notify 默认关闭");
  if (!app.id) throw new Error("缺少 id");
  assertEq((await bodyOf(await call("/api/apps"))).length, 2, "列表长度(示例+新增)");
});

await test("POST 校验:缺名称 / 仓库格式 / winget 缺发布者 / 非法渠道 均返回 400", async () => {
  assertEq((await call("/api/apps", post({ channel: "manual" }))).status, 400, "缺名称");
  assertEq((await call("/api/apps", post({ name: "X", channel: "github", repo: "justname" }))).status, 400, "仓库格式");
  assertEq((await call("/api/apps", post({ name: "X", channel: "winget", packageId: "nodot" }))).status, 400, "winget 缺发布者");
  assertEq((await call("/api/apps", post({ name: "X", channel: "npm" }))).status, 400, "非法渠道");
});

await test("POST 新增 Chocolatey 应用:粘贴包页面链接可归一化", async () => {
  const res = await call("/api/apps", post({ name: "VLC", channel: "chocolatey", packageId: "https://community.chocolatey.org/packages/vlc/" }));
  assertEq(res.status, 201, "状态码");
  assertEq((await bodyOf(res)).packageId, "vlc", "包 ID 归一化");
});

await test("POST refresh:GitHub 查询最新版本并更新记录", async () => {
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "github");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  assertEq(app.latestVersion, "2.0.0", "最新版本(tag v 前缀被剥离)");
  if (!app.lastCheckedAt) throw new Error("缺少 lastCheckedAt");
  if (app.releaseUrl !== ghBody.html_url) throw new Error("缺少 releaseUrl");
  assertEq(app.notifiedVersion, "2.0.0", "手动刷新后记录 notifiedVersion");
});

await test("iconUrl:支持 Iconify 简写 prefix:name,自动转为图标 URL", async () => {
  // 简写应被转换为 api.iconify.design 地址
  const a = await bodyOf(await call("/api/apps", post({
    name: "简写图标", channel: "manual", iconUrl: "thesvg-color:vlc-media-player",
  })));
  assertEq(
    a.iconUrl,
    "https://api.iconify.design/thesvg-color/vlc-media-player.svg",
    "简写转换"
  );

  // 大小写混写也能识别
  const b = await bodyOf(await call("/api/apps", post({
    name: "简写图标2", channel: "manual", iconUrl: "Selfhst:7-Zip",
  })));
  assertEq(b.iconUrl, "https://api.iconify.design/selfhst/7-zip.svg", "大小写归一");

  // 完整 https URL 保持原样
  const c = await bodyOf(await call("/api/apps", post({
    name: "完整图标", channel: "manual", iconUrl: "https://cdn.example.com/i.png",
  })));
  assertEq(c.iconUrl, "https://cdn.example.com/i.png", "完整 URL 不变");

  // 非法输入仍应拒绝
  assertEq(
    (await call("/api/apps", post({ name: "X", channel: "manual", iconUrl: "not a url:with space" }))).status,
    400, "非法格式"
  );

  for (const x of [a, b, c]) await call("/api/apps/" + x.id, { method: "DELETE" });
});

await test("iconUrl:可自定义图标地址,非 https 拒绝,留空则为空串", async () => {
  const ok = await bodyOf(await call("/api/apps", post({
    name: "带图标", channel: "manual", version: "1.0",
    iconUrl: "https://cdn.example.com/icon.png",
  })));
  assertEq(ok.iconUrl, "https://cdn.example.com/icon.png", "自定义图标保留");

  const noIcon = await bodyOf(await call("/api/apps", post({ name: "无图标", channel: "manual", version: "1.0" })));
  assertEq(noIcon.iconUrl, "", "默认空串");

  assertEq((await call("/api/apps", post({ name: "X", channel: "manual", iconUrl: "http://a/b.png" }))).status, 400, "http 拒绝");
  assertEq((await call("/api/apps", post({ name: "X", channel: "manual", iconUrl: "not-a-url" }))).status, 400, "非法 URL");

  const upd = await bodyOf(await call("/api/apps/" + ok.id, put({ iconUrl: "https://cdn.example.com/v2.png" })));
  assertEq(upd.iconUrl, "https://cdn.example.com/v2.png", "更新图标");

  await call("/api/apps/" + ok.id, { method: "DELETE" });
  await call("/api/apps/" + noIcon.id, { method: "DELETE" });
});

await test("POST refresh:GitHub 无 latest Release 时回退到最近一条", async () => {
  ghMode = "notfound";
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "github");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  assertEq((await bodyOf(res)).latestVersion, "2.0.0", "回退版本(tag v 前缀被剥离)");
  ghMode = "ok";
});

await test("POST refresh:GitHub 速率受限时返回 429,含重置时间与 GITHUB_TOKEN 建议", async () => {
  ghMode = "ratelimited";
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "github");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 429, "状态码");
  const err = (await bodyOf(res)).error;
  if (!/速率受限/.test(err)) throw new Error("缺少限流提示: " + err);
  if (!/GITHUB_TOKEN/.test(err)) throw new Error("缺少 GITHUB_TOKEN 建议: " + err);
  if (!/重置/.test(err)) throw new Error("缺少重置时间: " + err);
  ghMode = "ok";
});

await test("POST refresh:Chocolatey 主路径——从 302 Location 解析版本(不下载包)", async () => {
  chocoMode = "ok";
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "chocolatey");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  assertEq(app.latestVersion, "9.9.9", "从 vlc.9.9.9.nupkg 解析版本");
  if (app.releaseUrl !== "https://community.chocolatey.org/packages/vlc") throw new Error("releaseUrl 不符: " + app.releaseUrl);
});

await test("POST refresh:Chocolatey 无 Location 时回退 OData", async () => {
  chocoMode = "odataonly";
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "chocolatey");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  assertEq(app.latestVersion, "9.9.9", "OData 兜底版本");
  assertEq(app.publishedAt, "2026-01-01T00:00:00Z", "发布时间");
  chocoMode = "ok";
});

await test("POST refresh:Chocolatey 403 给出 WAF 拦截提示(非笼统报错)", async () => {
  chocoMode = "blocked";
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "chocolatey");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 403, "状态码");
  const err = (await bodyOf(res)).error;
  if (!/WAF|拦截/.test(err)) throw new Error("未提示 WAF 拦截: " + err);
  if (!/winget/.test(err)) throw new Error("未给出替代渠道建议: " + err);
  chocoMode = "ok";
});

await test("POST refresh:Chocolatey 无此包返回 404", async () => {
  chocoMode = "notfound";
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "chocolatey");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 404, "状态码");
  if (!/未找到/.test((await bodyOf(res)).error)) throw new Error("提示文案不符");
  chocoMode = "ok";
});

await test("POST 新增 winget 应用并查询:多段版本号正确排序取最新", async () => {
  const created = await bodyOf(await call("/api/apps", post({ name: "VLC (winget)", channel: "winget", packageId: "VideoLAN.VLC" })));
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  assertEq(app.latestVersion, "9.10.0", "版本排序(9.10.0 > 9.9.9)");
  // 有了 installer.yaml 后,releaseUrl 会优先指向首选安装包地址
  if (!/vlc-win64\.exe$/.test(app.releaseUrl) && !/winget-pkgs\/tree\/master\/manifests\/v\/VideoLAN\/VLC$/.test(app.releaseUrl)) {
    throw new Error("releaseUrl 不符合预期: " + app.releaseUrl);
  }
});

await test("官方自查内置预设:列表包含 Tenable Nessus Agent 且为专用抓取型", async () => {
  const d = await bodyOf(await call("/api/official-presets"));
  const p = (d.presets || []).find((x) => x.id === "tenable-nessus-agent");
  if (!p) throw new Error("预设列表缺少 tenable-nessus-agent");
  assertEq(p.name, "Tenable Nessus Agent", "名称");
  assertEq(p.mode, "tenable-json", "抓取方式");
  assertEq(p.officialUrl, "", "专用型不暴露 API 地址");
  if (!p.releaseUrl.includes("tenable.com/downloads/nessus-agents")) throw new Error("来源链接不符: " + p.releaseUrl);
});

await test("官方自查:Tenable Nessus Agent 取最高版本,排除插件归档", async () => {
  tenableMode = "ok";
  const created = await bodyOf(await call("/api/apps", post({
    name: "Tenable Nessus Agent", channel: "official", officialPreset: "tenable-nessus-agent",
    version: "11.2.4",
  })));
  assertEq(created.channel, "official", "渠道");
  assertEq(created.officialPreset, "tenable-nessus-agent", "预设 id");
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  assertEq(app.latestVersion, "11.3.0", "取最高版本(11.3.0 > 11.2.4,忽略 9.9.9 与插件归档)");
  if (!app.releaseUrl.includes("/downloads/nessus-agents")) throw new Error("来源应指向官方下载页");
  if (!app.lastCheckedAt) throw new Error("缺少 lastCheckedAt");
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:Tenable 接口异常时给出明确错误", async () => {
  const created = await bodyOf(await call("/api/apps", post({
    name: "Tenable 异常", channel: "official", officialPreset: "tenable-nessus-agent",
  })));
  for (const [mode, expect] of [["badjson", "不是合法 JSON"], ["norel", "缺少 releases.latest"], ["empty", "未能从 Tenable 下载数据中解析出"]]) {
    tenableMode = mode;
    const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
    assertEq(res.status, 502, mode + " 状态码");
    const msg = (await bodyOf(res)).error || "";
    if (!msg.includes(expect)) throw new Error(`${mode} 错误信息不符:${msg}`);
  }
  tenableMode = "ok";
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查内置预设:Zscaler 选项定义与动态候选", async () => {
  const d = await bodyOf(await call("/api/official-presets"));
  const p = (d.presets || []).find((x) => x.id === "zscaler-client-connector");
  if (!p) throw new Error("预设列表缺少 zscaler-client-connector");
  assertEq(p.name, "Zscaler Client Connector", "名称");
  assertEq(p.mode, "zscaler-notes", "抓取方式");
  const os = (p.options || []).find((o) => o.key === "os");
  const line = (p.options || []).find((o) => o.key === "versionLine");
  assertEq(os && os.default, "Windows", "OS 默认 Windows");
  assertEq(os.choices.length, 6, "OS 六项");
  assertEq(line && line.default, "4.8", "版本线默认 4.8");

  // 动态候选接口:返回接口里的版本线
  zscalerMode = "ok";
  const live = await bodyOf(await call("/api/official-presets/zscaler-client-connector/options"));
  const liveLine = (live.options || []).find((o) => o.key === "versionLine");
  // 动态候选的 choices 是字符串数组(前端统一按字符串渲染)
  const vals = (liveLine && liveLine.choices || []).map((c) => (typeof c === "string" ? c : c.value));
  if (!vals.includes("4.8")) throw new Error("动态候选缺少 4.8,实际: " + vals.join(","));
  assertEq((live.options || []).length, 2, "两组选项");
  assertEq(liveLine.default, "4.8", "动态候选默认 4.8");
});

await test("官方自查:Zscaler 取所选版本线的最新版本(含 OS/版本线传参)", async () => {
  zscalerMode = "ok";
  const created = await bodyOf(await call("/api/apps", post({
    name: "Zscaler Client Connector", channel: "official", officialPreset: "zscaler-client-connector",
    version: "4.8.0.284",
    presetOptions: { os: "Windows", versionLine: "4.8" },
  })));
  assertEq(created.presetOptions.os, "Windows", "选项已保存 os");
  assertEq(created.presetOptions.versionLine, "4.8", "选项已保存 versionLine");

  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  // 4.8 线内最高是 4.8.0.353(4.9.0.540 不在该线)
  assertEq(app.latestVersion, "4.8.0.353", "取 4.8 线最新");
  if (!/release-summary-\d{4}$/.test(app.releaseUrl)) throw new Error("来源应指向年度 Release Summary:" + app.releaseUrl);
  if (!app.publishedAt) throw new Error("应带发布日期");
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:Zscaler 选项校验(非法值回默认)与版本线 all", async () => {
  zscalerMode = "ok";
  const created = await bodyOf(await call("/api/apps", post({
    name: "Zscaler all", channel: "official", officialPreset: "zscaler-client-connector",
    version: "0.0.1",
    presetOptions: { os: "NotAnOS", versionLine: "9.9" }, // 都是非法值
  })));
  assertEq(created.presetOptions.os, "Windows", "非法 OS 回退默认");
  assertEq(created.presetOptions.versionLine, "4.8", "非法版本线回退默认");

  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "刷新成功");
  assertEq((await bodyOf(res)).latestVersion, "4.8.0.353", "默认组合的结果");
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:Zscaler 年份文章不存在时回退上一年", async () => {
  // mock 只为 2026 提供数据;把系统时间视角外的年份都被拒 → 验证回退逻辑
  zscalerMode = "ok";
  const created = await bodyOf(await call("/api/apps", post({
    name: "Zscaler fallback", channel: "official", officialPreset: "zscaler-client-connector",
    presetOptions: { os: "Windows", versionLine: "all" },
  })));
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  // 当前年份若为 2026 直接命中;否则回退到 2026(循环最多 3 年)
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  if (!app.latestVersion) throw new Error("应取到版本");
  if (!/release-summary-2026$/.test(app.releaseUrl)) throw new Error("应回退到有数据的年份:" + app.releaseUrl);
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:Zscaler 全部年份缺文/非 JSON 时给出明确错误", async () => {
  const created = await bodyOf(await call("/api/apps", post({
    name: "Zscaler 异常", channel: "official", officialPreset: "zscaler-client-connector",
    presetOptions: { os: "Windows", versionLine: "4.8" },
  })));
  zscalerMode = "notfound-all";
  let res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 502, "缺文状态码");
  let msg = (await bodyOf(res)).error || "";
  if (!msg.includes("年度 Release Summary 文章不存在")) throw new Error("缺文错误不符:" + msg);

  zscalerMode = "badjson";
  res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 502, "非 JSON 状态码");
  msg = (await bodyOf(res)).error || "";
  if (!msg.includes("不是合法 JSON")) throw new Error("非 JSON 错误不符:" + msg);

  zscalerMode = "ok";
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:Veeam 取 Current 区版本并排除 Console 组件", async () => {
  veeamMode = "ok";
  const d = await bodyOf(await call("/api/official-presets"));
  const p = (d.presets || []).find((x) => x.id === "veeam-backup-replication");
  if (!p) throw new Error("预设列表缺少 veeam-backup-replication");
  assertEq(p.name, "Veeam Backup & Replication", "名称");
  assertEq(p.mode, "veeam-html", "抓取方式");
  if (!p.iconUrl.includes("thesvg-color/veeam")) throw new Error("图标不符: " + p.iconUrl);

  const created = await bodyOf(await call("/api/apps", post({
    name: "Veeam Backup & Replication", channel: "official", officialPreset: "veeam-backup-replication",
    version: "13.2.0.112",
  })));
  assertEq(created.channel, "official", "渠道");
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  // Current 区里 Backup & Replication 本体是 13.2.0.193;
  // Console 的 13.0.3 更高但必须排除;Previous 区的 99.0.0.1 更不能取
  assertEq(app.latestVersion, "13.2.0.193", "取 Current 区本体版本");
  if (!app.releaseUrl.includes("latest-version.html")) throw new Error("来源应指向下载页");
  if (!app.publishedAt) throw new Error("应带发布日期");
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:Veeam 页面结构异常时给出明确错误", async () => {
  const created = await bodyOf(await call("/api/apps", post({
    name: "Veeam 异常", channel: "official", officialPreset: "veeam-backup-replication",
  })));
  veeamMode = "notab";
  let res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 502, "缺 current 区块状态码");
  let msg = (await bodyOf(res)).error || "";
  if (!msg.includes("Current versions")) throw new Error("缺区块错误不符:" + msg);

  veeamMode = "garbage";
  res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 502, "无表格状态码");
  msg = (await bodyOf(res)).error || "";
  // 无表格时先命中「定位不到 Current 区块」的检查(两者都是明确的解析失败提示)
  if (!/Current versions|未能从 Veeam 下载页解析出/.test(msg)) throw new Error("无表格错误不符:" + msg);

  veeamMode = "ok";
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:VMware Tools 取最新安装包版本并自动带下载地址", async () => {
  vmwareMode = "ok";
  const d = await bodyOf(await call("/api/official-presets"));
  const p = (d.presets || []).find((x) => x.id === "vmware-tools");
  if (!p) throw new Error("预设列表缺少 vmware-tools");
  assertEq(p.name, "VMware Tools", "名称");
  assertEq(p.mode, "vmware-tools-listing", "抓取方式");
  if (!p.iconUrl.includes("carbon/logo-vmware")) throw new Error("图标不符: " + p.iconUrl);

  // 刷新:版本取三段,下载菜单直接给出该版本安装包
  const created = await bodyOf(await call("/api/apps", post({
    name: "VMware Tools", channel: "official", officialPreset: "vmware-tools", version: "13.1.10",
  })));
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  assertEq(app.latestVersion, "13.1.10", "版本取三段(与官方发布名一致)");
  if (!Array.isArray(app.downloads) || !app.downloads.length) throw new Error("缺少下载候选");
  if (!/VMware-tools-13\.1\.10-25901045-x64\.exe$/.test(app.downloads[0].url)) {
    throw new Error("下载候选不符: " + app.downloads[0].url);
  }
  assertEq(app.downloads[0].arch, "x64", "架构标记");
  assertEq(app.downloadUrl, app.downloads[0].url, "未手动指定时下载地址取首选");
  if (!app.publishedAt) throw new Error("应带发布日期");
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:VMware Tools 同版本取更大 build、旧版本不选中", async () => {
  vmwareMode = "multiple";
  const created = await bodyOf(await call("/api/apps", post({
    name: "VMware 多包", channel: "official", officialPreset: "vmware-tools",
  })));
  const app = await bodyOf(await call("/api/apps/" + created.id + "/refresh", { method: "POST" }));
  assertEq(app.latestVersion, "13.1.10", "版本");
  if (!/25909999/.test(app.downloads[0].url)) throw new Error("应取同版本更大 build: " + app.downloads[0].url);
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("detect-links:预设型官方源带上 officialPreset 时回填下载地址与候选", async () => {
  vmwareMode = "ok";
  const r = await bodyOf(await call("/api/apps/detect-links", post({
    name: "VMware Tools", channel: "official", officialPreset: "vmware-tools",
    officialUrl: "", jsonPath: "",
  })));
  assertEq(r.source, "official-preset", "来源标记");
  assertEq(r.detectedVersion, "13.1.10", "探测到的版本");
  if (!/VMware-tools-13\.1\.10-25901045-x64\.exe$/.test(r.downloadUrl || "")) {
    throw new Error("下载地址未回填: " + r.downloadUrl);
  }
  if (!Array.isArray(r.downloads) || !r.downloads.length) throw new Error("候选列表未回填");
  if (!r.appUrl.includes("packages.vmware.com")) throw new Error("官网未回填: " + r.appUrl);
});

await test("字段独立性:官网与下载地址可不同域名,互不推导", async () => {
  // 保存时不做域名关联校验:官网 A 域、下载 B 域均应接受
  const created = await bodyOf(await call("/api/apps", post({
    name: "跨域应用", channel: "manual", version: "1.0.0",
    appUrl: "https://vendor.example.com/product",
    downloadUrl: "https://cdn.example-cdn.net/files/setup.exe",
  })));
  assertEq(created.appUrl, "https://vendor.example.com/product", "官网保留");
  assertEq(created.downloadUrl, "https://cdn.example-cdn.net/files/setup.exe", "下载地址保留(不同域)");
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("detect-links:预设无安装包时只填官网,下载地址保持为空", async () => {
  // Cisco 预设仅解析 Release Notes,没有安装包 → 下载地址不应被来源页顶替
  const r = await bodyOf(await call("/api/apps/detect-links", post({
    name: "Cisco", channel: "official", officialPreset: "cisco-secure-client",
  })));
  assertEq(r.source, "official-preset", "来源标记");
  if (!String(r.appUrl).includes("cisco.com")) throw new Error("官网未填: " + r.appUrl);
  assertEq(r.downloadUrl, "", "无安装包时下载地址必须为空(不得用来源页填充)");
  assertEq((r.downloads || []).length, 0, "无安装包时候选为空");
});

await test("detect-links:VMware 同时给出官网与安装包下载地址(两个独立字段)", async () => {
  vmwareMode = "ok";
  const r = await bodyOf(await call("/api/apps/detect-links", post({
    name: "VMware Tools", channel: "official", officialPreset: "vmware-tools",
  })));
  assertEq(r.appUrl, "https://packages.vmware.com/tools/releases/latest/windows/x64/", "官网为目录页");
  if (!/\.exe$/.test(r.downloadUrl || "")) throw new Error("下载地址应为安装包: " + r.downloadUrl);
  if (r.appUrl === r.downloadUrl) throw new Error("两个字段不应被强制写成同一个值");
  assertEq((r.downloads || []).length, 1, "候选一条");
});

await test("VMware Tools:自动填的下载地址随新版本同步更新,手填的不覆盖", async () => {
  // 1) 自动检测得到的下载地址(downloadUrl 与 downloads 一致)→ 标记为非手动
  vmwareMode = "ok";
  const created = await bodyOf(await call("/api/apps", post({
    name: "VMware 自动", channel: "official", officialPreset: "vmware-tools", version: "13.1.10",
    downloadUrl: "https://packages.vmware.com/tools/releases/latest/windows/x64/VMware-tools-13.1.10-25901045-x64.exe",
    downloads: [{
      name: "VMware-tools-13.1.10-25901045-x64.exe",
      url: "https://packages.vmware.com/tools/releases/latest/windows/x64/VMware-tools-13.1.10-25901045-x64.exe",
      arch: "x64", kind: "exe", score: 100,
    }],
  })));
  assertEq(created.manualDownloadUrl, false, "自动填入不算手动");

  // 官方发布同版本更大 build → 刷新后下载地址跟着换
  vmwareMode = "multiple";
  const refreshed = await bodyOf(await call("/api/apps/" + created.id + "/refresh", { method: "POST" }));
  if (!/25909999/.test(refreshed.downloadUrl)) throw new Error("下载地址未随版本更新: " + refreshed.downloadUrl);

  // 2) 用户手动改成另一个域名 → 标记为手动,刷新不得覆盖
  const manualUrl = "https://software.cdn-example.net/vmware/setup.exe";
  await call("/api/apps/" + created.id, put({ downloadUrl: manualUrl }));
  vmwareMode = "ok";
  const after = await bodyOf(await call("/api/apps/" + created.id + "/refresh", { method: "POST" }));
  assertEq(after.downloadUrl, manualUrl, "手填地址不被自动覆盖");
  assertEq(after.latestVersion, "13.1.10", "版本仍正常刷新");
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:VMware Tools 目录无匹配安装包时给出明确错误", async () => {
  vmwareMode = "empty";
  const created = await bodyOf(await call("/api/apps", post({
    name: "VMware 异常", channel: "official", officialPreset: "vmware-tools",
  })));
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 502, "状态码");
  const msg = (await bodyOf(res)).error || "";
  if (!msg.includes("未能从 VMware Tools 目录中解析出")) throw new Error("错误信息不符:" + msg);
  vmwareMode = "ok";
  await call("/api/apps/" + created.id, { method: "DELETE" });
});

await test("官方自查:Chrome 风格响应按 releases.0.version 取值", async () => {
  const created = await bodyOf(await call("/api/apps", post({
    name: "Google Chrome", channel: "official",
    officialUrl: "https://official.example/chrome?pageSize=1", jsonPath: "releases.0.version",
  })));
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  assertEq((await bodyOf(res)).latestVersion, "156.0.8078.80", "版本号");
});

await test("官方自查:.NET 风格响应按 [channel-version=10.0] 过滤取值", async () => {
  const created = await bodyOf(await call("/api/apps", post({
    name: ".NET 10", channel: "official",
    officialUrl: "https://official.example/dotnet/releases-index.json",
    jsonPath: "releases-index[channel-version=10.0].latest-release",
  })));
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  assertEq((await bodyOf(res)).latestVersion, "10.0.14", "过滤后版本");
});

await test("官方自查:非法 URL / 内网地址 / 缺字段路径 均返回 400", async () => {
  assertEq((await call("/api/apps", post({ name: "X", channel: "official", officialUrl: "ftp://a/b", jsonPath: "a" }))).status, 400, "非 https");
  assertEq((await call("/api/apps", post({ name: "X", channel: "official", officialUrl: "http://official.example/a", jsonPath: "a" }))).status, 400, "http");
  const lan = await call("/api/apps", post({ name: "X", channel: "official", officialUrl: "https://127.0.0.1/a.json", jsonPath: "a" }));
  assertEq(lan.status, 400, "内网地址");
  if (!/内网|本机/.test((await bodyOf(lan)).error)) throw new Error("缺少内网提示");
  assertEq((await call("/api/apps", post({ name: "X", channel: "official", officialUrl: "https://official.example/a", jsonPath: "" }))).status, 400, "缺路径");
});

await test("官方自查:非 JSON / 路径取不到值 返回明确错误", async () => {
  const notJson = await bodyOf(await call("/api/apps", post({
    name: "非JSON", channel: "official", officialUrl: "https://official.example/notjson", jsonPath: "a",
  })));
  const r1 = await call("/api/apps/" + notJson.id + "/refresh", { method: "POST" });
  assertEq(r1.status, 502, "非 JSON 状态码");
  if (!/不是 JSON/.test((await bodyOf(r1)).error)) throw new Error("缺少 JSON 提示");

  const missing = await bodyOf(await call("/api/apps", post({
    name: "取值失败", channel: "official", officialUrl: "https://official.example/missing", jsonPath: "releases.0.version",
  })));
  const r2 = await call("/api/apps/" + missing.id + "/refresh", { method: "POST" });
  assertEq(r2.status, 404, "取不到值状态码");
  if (!/未找到版本字段/.test((await bodyOf(r2)).error)) throw new Error("缺少路径提示");

  // 清理这两个测试应用
  await call("/api/apps/" + notJson.id, { method: "DELETE" });
  await call("/api/apps/" + missing.id, { method: "DELETE" });
});

await test("官方自查:修改 API 地址或字段路径会清空旧查询结果", async () => {
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "official" && a.jsonPath === "releases.0.version");
  const res = await call("/api/apps/" + target.id, put({ jsonPath: "releases.1.version" }));
  const updated = await bodyOf(res);
  if (updated.latestVersion !== undefined) throw new Error("latestVersion 未清空");
  if (updated.lastCheckedAt !== undefined) throw new Error("lastCheckedAt 未清空");
  assertEq(updated.jsonPath, "releases.1.version", "路径已更新");
});

await test("POST refresh:winget 源无此包返回 404", async () => {
  wingetMode = "notfound";
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "winget");
  const res = await call("/api/apps/" + target.id + "/refresh", { method: "POST" });
  assertEq(res.status, 404, "状态码");
  if (!/未找到/.test((await bodyOf(res)).error)) throw new Error("提示文案不符");
  wingetMode = "ok";
});

await test("manual 渠道 refresh 返回 400 提示手动维护", async () => {
  const created = await bodyOf(await call("/api/apps", post({ name: "手动应用", channel: "manual", version: "3.1.4" })));
  const res = await call("/api/apps/" + created.id + "/refresh", { method: "POST" });
  assertEq(res.status, 400, "状态码");
  const b = await bodyOf(res);
  if (!/手动/.test(b.error)) throw new Error("提示文案不符: " + b.error);
});

await test("PUT 更新名称与版本号生效,notify 开关可关闭", async () => {
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "github");
  const res = await call("/api/apps/" + target.id, put({ name: "Foo Bar 改", version: "v2.0.0", notify: false }));
  assertEq(res.status, 200, "状态码");
  const updated = await bodyOf(res);
  assertEq(updated.name, "Foo Bar 改", "名称");
  assertEq(updated.version, "v2.0.0", "版本");
  assertEq(updated.notify, false, "notify 开关");
  assertEq(updated.repo, "foo/bar", "repo 保留");
  await call("/api/apps/" + target.id, put({ notify: true }));
});

await test("PUT 切换为 manual 渠道后清空查询缓存字段", async () => {
  const list = await bodyOf(await call("/api/apps"));
  const target = list.find((a) => a.channel === "chocolatey");
  const res = await call("/api/apps/" + target.id, put({ channel: "manual" }));
  const updated = await bodyOf(res);
  assertEq(updated.channel, "manual", "渠道");
  assertEq(updated.packageId, "", "包 ID 清空");
  if (updated.latestVersion !== undefined) throw new Error("latestVersion 未清空");
  if (updated.notifiedVersion !== undefined) throw new Error("notifiedVersion 未清空");
  await call("/api/apps/" + target.id, put({ channel: "chocolatey", packageId: "vlc" }));
});

await test("PUT 不存在的 id 返回 404", async () => {
  const res = await call("/api/apps/00000000-0000-0000-0000-000000000000", put({ name: "X" }));
  assertEq(res.status, 404, "状态码");
});

await test("appUrl/downloadUrl/linkName:可保存、校验 https、默认值正确", async () => {
  const ok = await bodyOf(await call("/api/apps", post({
    name: "带链接", channel: "manual", version: "1.0",
    appUrl: "https://example.com/app",
    downloadUrl: "https://example.com/app/setup.exe",
    linkName: true,
  })));
  assertEq(ok.appUrl, "https://example.com/app", "官网地址");
  assertEq(ok.downloadUrl, "https://example.com/app/setup.exe", "下载地址");
  assertEq(ok.linkName, true, "显示为链接");

  const plain = await bodyOf(await call("/api/apps", post({ name: "无链接", channel: "manual" })));
  assertEq(plain.appUrl, "", "默认空官网");
  assertEq(plain.downloadUrl, "", "默认空下载");
  assertEq(plain.linkName, false, "默认不启用链接");

  assertEq((await call("/api/apps", post({ name: "X", channel: "manual", appUrl: "http://a.com" }))).status, 400, "http 官网拒绝");
  assertEq((await call("/api/apps", post({ name: "X", channel: "manual", downloadUrl: "http://a.com/x.exe" }))).status, 400, "http 下载拒绝");

  await call("/api/apps/" + ok.id, { method: "DELETE" });
  await call("/api/apps/" + plain.id, { method: "DELETE" });
});

await test("detect-links:下载资产优先级 x64.exe > x64.msi > 其他", async () => {
  const detect = async (names) => {
    ghAssets = names;
    const d = await bodyOf(await call("/api/apps/detect-links", post({ name: "T", channel: "github", repo: "foo/bar" })));
    return decodeURIComponent((d.downloadUrl || "").split("/").pop());
  };

  // x64.exe 优先于 x64.msi
  assertEq(await detect(["app-x64.msi", "app-x64.exe"]), "app-x64.exe", "x64.exe 优先");
  // 只有 msi 时选 x64.msi,而不是 arm64.exe
  assertEq(await detect(["app-arm64.exe", "app-x64.msi"]), "app-x64.msi", "x64.msi 优于 arm exe");
  // 跳过校验/签名等非安装文件
  assertEq(await detect(["app-x64.exe.sha256", "checksums.txt", "app-x64.exe"]), "app-x64.exe", "跳过校验文件");
  // 其它平台安装包可作兜底
  assertEq(await detect(["app-arm64.dmg", "app-x64.deb"]), "app-x64.deb", "非 Windows 时按平台打分");
  // 没有任何资产时回退到 Release 页面
  ghAssets = [];
  const none = await bodyOf(await call("/api/apps/detect-links", post({ name: "T", channel: "github", repo: "foo/bar" })));
  if (!/\/releases\/tag\//.test(none.downloadUrl)) throw new Error("应回退到 Release 页面: " + none.downloadUrl);
  ghAssets = null;
});

await test("detect-links:返回按分数排序的候选下载列表", async () => {
  ghAssets = ["app-x64.msi", "app-x64.exe", "app-arm64.exe", "checksums.txt"];
  const d = await bodyOf(await call("/api/apps/detect-links", post({ name: "T", channel: "github", repo: "foo/bar" })));
  assertEq(d.downloads.length, 3, "候选数(跳过 checksums)");
  assertEq(d.downloads.map((x) => x.name), ["app-x64.exe", "app-x64.msi", "app-arm64.exe"], "按分数降序");
  assertEq(d.downloads[0].kind, "exe", "类型");
  assertEq(d.downloads[0].arch, "x64", "架构");
  assertEq(d.downloads[2].arch, "arm", "arm 架构");
  assertEq(d.downloadUrl, d.downloads[0].url, "首选应为列表第一个");
  ghAssets = null;
});

await test("downloads 字段:保存候选列表、校验 https、排序与去重", async () => {
  const app = await bodyOf(await call("/api/apps", post({
    name: "多候选", channel: "manual", version: "1.0",
    downloadUrl: "https://e.com/b.msi",
    downloads: [
      { name: "b.msi", url: "https://e.com/b.msi", score: 95, kind: "msi", arch: "x64" },
      { name: "a.exe", url: "https://e.com/a.exe", score: 100, kind: "exe", arch: "x64" },
      { name: "bad", url: "http://e.com/c.exe", score: 90 },        // 非 https 应丢弃
      { name: "dup", url: "https://e.com/a.exe", score: 50 },        // 重复应去重
    ],
  })));
  assertEq(app.downloads.length, 2, "只剩 2 个有效且去重后的候选");
  assertEq(app.downloads.map((x) => x.name), ["a.exe", "b.msi"], "按分数降序");
  assertEq(app.downloads[0].url, "https://e.com/a.exe", "地址");
  await call("/api/apps/" + app.id, { method: "DELETE" });
});

await test("detect-links:GitHub 渠道返回仓库主页与 Release 下载页", async () => {
  const res = await call("/api/apps/detect-links", post({ name: "Foo Bar", channel: "github", repo: "foo/bar" }));
  assertEq(res.status, 200, "状态码");
  const d = await bodyOf(res);
  assertEq(d.appUrl, "https://github.com/foo/bar", "仓库主页");
  if (!d.downloadUrl) throw new Error("缺少下载地址");
  assertEq(d.source, "github-release", "来源");
});

await test("detect-links:Chocolatey/winget 渠道可推导页面地址;未登录 401", async () => {
  const anon = await worker.fetch(new Request("http://localhost/api/apps/detect-links", post({ channel: "github", repo: "a/b" })), env, ctx);
  assertEq(anon.status, 401, "未登录");

  const c = await bodyOf(await call("/api/apps/detect-links", post({ channel: "chocolatey", packageId: "vlc" })));
  assertEq(c.appUrl, "https://community.chocolatey.org/packages/vlc", "choco 页面");

  const w = await bodyOf(await call("/api/apps/detect-links", post({ channel: "winget", packageId: "VideoLAN.VLC" })));
  // 能解析到 installer.yaml 时 source 为 winget-installer(带真实下载地址),
  // 解析不到时退回 winget(仅包页面)
  if (!["winget", "winget-installer"].includes(w.source)) {
    throw new Error("winget 来源异常: " + w.source);
  }
});

/* ── A1/A3/A4 修复与 A2 同步验证 ── */

await test("A1: 导入 v1 旧备份(无 groups 字段)不再清空现有分组", async () => {
  // 建一个分组 + 一个归组应用
  const g = await bodyOf(await call("/api/groups", post({ name: "保留组" })));
  const a = await bodyOf(await call("/api/apps", post({ name: "归组应用", channel: "manual", groupId: g.id })));

  // 模拟 v1 备份:只有 apps,没有 groups 字段
  const v1 = { format: "app-version-backup", version: 1, apps: [{ name: "旧备份应用", channel: "manual", version: "1.0" }] };
  const imp = await bodyOf(await call("/api/apps/import", post(v1)));
  assertEq(imp.groups, 0, "未导入分组");
  assertEq(imp.imported, 1, "导入应用数");

  // 关键断言:现有分组仍然存在
  const groups = await bodyOf(await call("/api/groups"));
  assertEq(groups.some((x) => x.id === g.id), true, "分组未被清空");
  // 归组应用的分组关联也被保留(应用列表整体被覆盖,但该应用重新导入后归组关系在 v1 里本就没有)
  assertEq(groups.length, 1, "分组数量不变");

  await call("/api/apps/" + a.id, { method: "DELETE" });
  await call("/api/groups/" + g.id, { method: "DELETE" });
});

await test("A3: POST /api/apps 服务端自动分配 order(追加到末尾)", async () => {
  const a1 = await bodyOf(await call("/api/apps", post({ name: "顺序1", channel: "manual" })));
  const a2 = await bodyOf(await call("/api/apps", post({ name: "顺序2", channel: "manual" })));
  if (!(a2.order > a1.order)) throw new Error(`order 未递增: ${a1.order} → ${a2.order}`);
  await call("/api/apps/" + a1.id, { method: "DELETE" });
  await call("/api/apps/" + a2.id, { method: "DELETE" });
});

await test("A4: 应用名称超过 100 字符时服务端拒绝", async () => {
  const res = await call("/api/apps", post({ name: "A".repeat(101), channel: "manual" }));
  assertEq(res.status, 400, "状态码");
  if (!/100/.test((await bodyOf(res)).error)) throw new Error("提示未包含上限");
  const ok = await call("/api/apps", post({ name: "A".repeat(100), channel: "manual" }));
  assertEq(ok.status, 201, "100 字恰好可通过");
  const list = await bodyOf(await call("/api/apps"));
  await call("/api/apps/" + list[0].id, { method: "DELETE" });
});

await test("A2: refresh 同步更新 downloads 候选列表", async () => {
  // 构造一个带资产的 Release,刷新后 downloads 应该被写入;GitHub digest → sha256
  ghAssets = [
    { name: "app-x64.exe", digest: "sha256:ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789" },
    { name: "app-x64.msi", digest: "sha256:not-valid-hash" },
    "app-x86.exe",
    "checksums.txt",
  ];
  const a = await bodyOf(await call("/api/apps", post({ name: "同步候选", channel: "github", repo: "foo/bar" })));
  const r = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(r.status, 200, "刷新状态码");
  const app = await bodyOf(r);
  assertEq(Array.isArray(app.downloads), true, "downloads 已写入");
  assertEq(app.downloads.length, 3, "候选数量(跳过校验文件)");
  assertEq(app.downloads[0].name, "app-x64.exe", "首选资产");
  assertEq(app.downloads[0].sha256, "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789", "GitHub digest 解析为 sha256(大写)");
  if (app.downloads[1].sha256) throw new Error("非法 digest 未被剔除");
  if (app.downloads[2].sha256) throw new Error("无 digest 的资产不应有 sha256");
  ghAssets = null;
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("diagnostics:仅管理员可访问,返回配置状态与 GitHub 额度", async () => {
  // 未登录 401
  const anon = await worker.fetch(new Request("http://localhost/api/diagnostics"), env, ctx);
  assertEq(anon.status, 401, "未登录状态码");

  // 用一个带 GITHUB_TOKEN 的环境,验证能识别出"已配置"
  const envD = {
    APP_KV: makeKV(), ADMIN_PASSWORD: "pd", CRON_SECRET: "cd",
    GITHUB_TOKEN: "ghp_faketoken123",
    FEISHU_WEBHOOK_URL: "https://x/hook",
  };
  const { cookie } = await loginAs(envD, "pd");
  const res = await worker.fetch(
    new Request("http://localhost/api/diagnostics", { headers: { cookie: "av_session=" + cookie } }),
    envD, ctx
  );
  assertEq(res.status, 200, "状态码");
  const d = await bodyOf(res);

  assertEq(d.config.kv, true, "KV");
  assertEq(d.config.githubToken, true, "token 已配置");
  if (!/长度 \d+/.test(d.config.githubTokenHint)) throw new Error("token 提示应含长度但不泄露内容");
  if (d.config.githubTokenHint.includes("ghp_faketoken123")) throw new Error("不应泄露 token 明文");
  assertEq(d.config.cronSecret, true, "cron secret");
  assertEq(d.config.notify.feishu, true, "飞书渠道");
  assertEq(d.config.notify.telegram, false, "telegram 未配置");
  if (!Array.isArray(d.hints)) throw new Error("缺少 hints");
});

await test("settings:访客可读,仅管理员可改 hitokoto 开关", async () => {
  const envS = { APP_KV: makeKV(), ADMIN_PASSWORD: "ps" };
  // 访客 GET:默认全开
  const anon = await worker.fetch(new Request("http://localhost/api/settings"), envS, ctx);
  assertEq(anon.status, 200, "访客 GET 状态码");
  assertEq((await bodyOf(anon)).hitokoto, true, "默认开启");

  // 访客 PUT:401
  const anonPut = await worker.fetch(
    new Request("http://localhost/api/settings", { method: "PUT", body: JSON.stringify({ hitokoto: false }) }),
    envS, ctx
  );
  assertEq(anonPut.status, 401, "未登录 PUT 应 401");

  // 管理员 PUT 关闭 → GET 反映;再开启恢复
  const { cookie } = await loginAs(envS, "ps");
  const put = async (payload) => worker.fetch(new Request("http://localhost/api/settings", {
    method: "PUT", headers: { "content-type": "application/json", cookie: "av_session=" + cookie },
    body: JSON.stringify(payload),
  }), envS, ctx);
  const off = await bodyOf(await put({ hitokoto: false }));
  assertEq(off.hitokoto, false, "关闭生效");
  assertEq((await bodyOf(await worker.fetch(new Request("http://localhost/api/settings"), envS, ctx))).hitokoto,
    false, "GET 反映关闭状态");

  // 非布尔值 → 400
  const bad = await put({ hitokoto: "yes" });
  assertEq(bad.status, 400, "非法值应 400");

  const on = await bodyOf(await put({ hitokoto: true }));
  assertEq(on.hitokoto, true, "重新开启");
});

await test("diagnostics:未配置 GITHUB_TOKEN 时给出告警", async () => {
  const envE = { APP_KV: makeKV(), ADMIN_PASSWORD: "pe" };
  const { cookie } = await loginAs(envE, "pe");
  const res = await worker.fetch(
    new Request("http://localhost/api/diagnostics", { headers: { cookie: "av_session=" + cookie } }),
    envE, ctx
  );
  const d = await bodyOf(res);
  assertEq(d.config.githubToken, false, "token 未配置");
  if (!d.hints.some((h) => h.level === "warn" && /GITHUB_TOKEN/.test(h.text))) {
    throw new Error("缺少 GITHUB_TOKEN 告警");
  }
});

/* ── Cisco Secure Client 专属渠道 ── */

await test("cisco 遗留渠道:自动迁移为 official+预设,并能从 Release Notes 取最高版本", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "Cisco Secure Client", channel: "cisco",
  })));
  // 新建时即收敛到新形态,前端不再有 cisco 渠道
  assertEq(a.channel, "official", "自动迁移为 official");
  assertEq(a.officialPreset, "cisco-secure-client", "自动补上预设");
  assertEq(a.repo, "", "无需 repo");
  assertEq(a.packageId, "", "无需 packageId");
  assertEq(a.officialUrl, "", "无需 officialUrl");

  const res = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "刷新状态码");
  const app = await bodyOf(res);
  // 5.1.20.333 是最高;5.1.20.7023 属于模块版本,不应被选中
  assertEq(app.latestVersion, "5.1.20.333", "取最高客户端版本");
  if (!app.releaseUrl.includes("release-notes-cisco-secure-client")) throw new Error("来源应指向 Release Notes");
  if (!app.lastCheckedAt) throw new Error("缺少 lastCheckedAt");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("cisco 渠道:页面结构异常时给出明确错误", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "Cisco 异常", channel: "cisco",
  })));
  ciscoMode = "garbage";
  const bad = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(bad.status, 502, "解析失败状态码");
  const msg = (await bodyOf(bad)).error || "";
  if (!msg.includes("未能从 Cisco Release Notes 中解析出版本号")) throw new Error("错误信息不明确:" + msg);

  ciscoMode = "blocked";
  const blocked = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(blocked.status, 403, "403 透传");
  ciscoMode = "ok";
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

/* ── 检查分批:应用多于批大小时,分多次调用并聚合通知 ── */

await test("check 分批:通知在最后一批聚合发送,进度走 KV", async () => {
  const envB = { APP_KV: makeKV(), CHECK_GAP_MS: "1", CHECK_BATCH_SIZE: "2",
                 NOTIFY_WEBHOOK_URL: "https://notify.example/hook", ADMIN_PASSWORD: "pb" };
  hookCalls.length = 0;
  const { cookie: ckb } = await loginAs(envB, "pb");
  const callB = (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    headers.cookie = "av_session=" + ckb;
    return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), envB, ctx);
  };
  // 3 个应用,批大小 2 → 两批;A/C 有更新且开启通知,B 无更新
  await callB("/api/apps", post({ name: "分批A", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true }));
  await callB("/api/apps", post({ name: "分批B", channel: "github", repo: "foo/bar", version: "v2.0.0", notify: true }));
  await callB("/api/apps", post({ name: "分批C", channel: "github", repo: "foo/bar", version: "1.0.0", notify: true }));

  // 第一批:done=false,携带 runId 与 nextBatch
  const first = await bodyOf(await callB("/api/check", { method: "POST" }));
  assertEq(first.done, false, "第一批未结束");
  assertEq(first.batches, 2, "共两批");
  assertEq(first.batch, 0, "批次序号");
  assertEq(first.checked, 2, "第一批检查数");
  if (!first.runId) throw new Error("缺少 runId");
  // 关键回归点:非最后一批也必须把应用状态写回 KV
  // (否则下一批的旧数据会覆盖本批结果,检查时间/版本全部丢失)
  const midList = (await (await callB("/api/apps")).json())
    .filter((x) => x.name.startsWith("分批"));
  // 列表按创建倒序([C,B,A]),批 0 只处理前 batchSize 个:必须已落盘
  const batch0Names = midList.slice(0, 2).map((x) => x.name);
  for (const x of midList) {
    if (batch0Names.includes(x.name) && !x.lastCheckedAt) {
      throw new Error(x.name + " 的检查结果在批次间丢失");
    }
  }

  // 第二批(最后):done=true,聚合并推送两条更新
  const second = await bodyOf(await callB("/api/check?run=" + first.runId + "&batch=" + first.nextBatch, { method: "POST" }));
  assertEq(second.done, true, "最后一批结束");
  assertEq(second.checked, 3, "累计检查数");
  assertEq(second.notified, true, "聚合推送");
  assertEq(second.updates.length, 2, "两条更新聚合为一条消息");
  assertEq(second.errors.length, 0, "无错误");

  assertEq(hookCalls.length, 1, "推送次数");
  const payload = JSON.parse(hookCalls[0].body);
  assertEq(payload.apps.length, 2, "推送应用数");
  const names = payload.apps.map((x) => x.name).sort().join(",");
  assertEq(names, "分批A,分批C", "推送对象(A 与 C)");

  // 通知标记已落库:再查一遍不应重复推送
  const again = await bodyOf(await callB("/api/check", { method: "POST" }));
  assertEq(again.updated, 0, "无重复推送");

  // 错误的续跑参数 → 409/410
  const bad = await callB("/api/check?run=nonexistent&batch=1", { method: "POST" });
  assertEq(bad.status, 410, "不存在的运行返回 410");
});

/* ── 静默安装参数(silentInstall) ── */

await test("silentInstall:访客只读(401)、管理员保存、归一化剔除控制字符", async () => {
  // 管理员创建应用并保存静默参数
  const a = await bodyOf(await call("/api/apps", post({ name: "静默应用", channel: "winget", packageId: "VideoLAN.VLC" })));
  const savedPut = await call("/api/apps/" + a.id, put({
    silentInstall: {
      install: { cmd: "winget install --id VideoLAN.VLC --silent", powershell: 'winget install --id "VideoLAN.VLC" --silent' },
      update: { cmd: "winget upgrade --id VideoLAN.VLC --silent" },
      uninstall: { cmd: "winget uninstall --id VideoLAN.VLC 静默", powershell: "" },
    },
  }));
  assertEq(savedPut.status, 200, "管理员保存");
  const saved = await bodyOf(savedPut);
  // 控制字符被剔除,长度截断不影响正常文本
  assertEq(saved.silentInstall.install.cmd, "winget install --id VideoLAN.VLC --silent", "cmd 保留");
  assertEq(saved.silentInstall.uninstall.cmd.includes(" "), false, "控制字符被剔除");
  assertEq(saved.silentInstall.uninstall.cmd.includes("静默"), true, "正文保留");
  if (saved.silentInstall.update.powershell === undefined) throw new Error("空 powershell 应保留为空串字段");

  // 访客 GET 可见(公开只读,走列表接口);访客 PUT → 401
  const anonList = await bodyOf(await worker.fetch(new Request("http://localhost/api/apps"), env, ctx));
  const anonApp = anonList.find((x) => x.id === a.id);
  assertEq(anonApp.silentInstall.install.cmd, "winget install --id VideoLAN.VLC --silent", "访客可见");
  const anonPut = await worker.fetch(new Request("http://localhost/api/apps/" + a.id, {
    method: "PUT", body: JSON.stringify({ silentInstall: { install: { cmd: "evil" } } }),
  }), env, ctx);
  assertEq(anonPut.status, 401, "访客写应 401");

  // 非字符串字段归一化为空串
  const bad = await call("/api/apps/" + a.id, put({
    silentInstall: { install: { cmd: 12345 } },
  }));
  assertEq((await bodyOf(bad)).silentInstall.install.cmd, "", "非字符串归一化为空串");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("silentInstall:配置导出包含该字段且导入还原", async () => {
  const { cookie } = await loginAs(env, ADMIN_PASSWORD);
  const callA = (path, opts = {}) => worker.fetch(new Request("http://localhost" + path, {
    ...opts, headers: { ...(opts.headers || {}), cookie: "av_session=" + cookie },
  }), env, ctx);
  const a = await bodyOf(await callA("/api/apps", post({
    name: "导出静默", channel: "winget", packageId: "VideoLAN.VLC",
    silentInstall: { install: { cmd: "winget install --id VideoLAN.VLC --silent" } },
  })));
  const exported = await bodyOf(await callA("/api/apps/export"));
  const rec = exported.apps.find((x) => x.id === a.id);
  assertEq(rec.silentInstall.install.cmd, "winget install --id VideoLAN.VLC --silent", "导出包含 silentInstall");

  // 删除后导入还原
  await callA("/api/apps/" + a.id, { method: "DELETE" });
  const imp = await callA("/api/apps/import", { method: "POST", body: JSON.stringify(exported) });
  assertEq(imp.status, 200, "导入状态码");
  const restored = (await bodyOf(await callA("/api/apps"))).find((x) => x.name === "导出静默");
  if (!restored) throw new Error("导入后应用丢失");
  assertEq(restored.silentInstall.install.cmd, "winget install --id VideoLAN.VLC --silent", "导入还原 silentInstall");
  // 清理导入的记录
  await callA("/api/apps/" + restored.id, { method: "DELETE" });
});

await test("appUrl/officialUrl:根路径末尾斜杠自动去除", async () => {
  // 用户输入裸域名,URL API 会补上末尾斜杠 —— 存储与展示应保持无斜杠
  const a = await bodyOf(await call("/api/apps", post({
    name: "根路径斜杠", channel: "manual", version: "1.0.0",
    appUrl: "https://im.qq.com/",
  })));
  assertEq(a.appUrl, "https://im.qq.com", "appUrl 根路径斜杠去除");
  // 带查询参数的根路径:斜杠同样去除,参数保留
  const b = await bodyOf(await call("/api/apps", post({
    name: "根路径带参数", channel: "manual", version: "1.0.0",
    appUrl: "https://im.qq.com/?tab=1",
  })));
  assertEq(b.appUrl, "https://im.qq.com?tab=1", "查询参数保留");
  // 带真实路径的 URL 不受影响
  const c = await bodyOf(await call("/api/apps", post({
    name: "带路径", channel: "manual", version: "1.0.0",
    appUrl: "https://www.teamviewer.com/cn/",
  })));
  assertEq(c.appUrl, "https://www.teamviewer.com/cn/", "真实路径的尾斜杠保留");

  // officialUrl 同样去除
  const d = await bodyOf(await call("/api/apps", post({
    name: "官方根路径", channel: "official", officialUrl: "https://e.com/",
    jsonPath: "releases.0.version",
  })));
  assertEq(d.officialUrl, "https://e.com", "officialUrl 根路径斜杠去除");

  // 历史数据收敛:读取时去除已存斜杠
  const envR = { APP_KV: makeKV(), ADMIN_PASSWORD: "pr" };
  await envR.APP_KV.put("apps:v1", JSON.stringify([{
    id: "legacy-slash-1", name: "历史斜杠", channel: "manual",
    appUrl: "https://im.qq.com/", createdAt: new Date().toISOString(),
  }]));
  const legacy = (await bodyOf(await worker.fetch(new Request("http://localhost/api/apps"), envR, ctx)))
    .find((x) => x.id === "legacy-slash-1");
  assertEq(legacy.appUrl, "https://im.qq.com", "历史数据读取时去除斜杠");
  await call("/api/apps/" + a.id, { method: "DELETE" });
  await call("/api/apps/" + b.id, { method: "DELETE" });
  await call("/api/apps/" + c.id, { method: "DELETE" });
  await call("/api/apps/" + d.id, { method: "DELETE" });
});

/* ── winget：嵌套分组目录 + last commit date ── */

await test("winget:分组目录(2020/)下的真实版本被正确展开", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "Adobe Acrobat Pro", channel: "winget", packageId: "Adobe.Acrobat.Pro",
  })));
  const res = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "刷新成功");
  const app = await bodyOf(res);
  // 旧实现会把一级目录「2020」当版本号(2020 > 26),必须避免
  assertEq(app.latestVersion, "26.002.22031", "不应把年份目录当成版本");
  assertEq(app.publishedAt, "2026-10-14T16:04:17Z", "带上该版本的提交时间");
  if (!app.downloads.length) throw new Error("嵌套版本的 installer.yaml 未解析出下载地址");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("winget:子包目录(Host/QuickSupport)不会被当成版本候选", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "TeamViewer full client", channel: "winget", packageId: "TeamViewer.TeamViewer",
  })));
  const res = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "刷新成功");
  const app = await bodyOf(res);
  assertEq(app.latestVersion, "15.83.5", "取真实版本目录,而非 Host 子包");
  // 关键回归点:子包目录被排除后,下载候选必须还在
  if (!app.downloads || !app.downloads.length) {
    throw new Error("下载候选为空(子包目录被误选为版本)");
  }
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

/* ── 官方自查:内置预设 ── */

await test("official-presets:公开列出内置应用(Chrome / .NET / Cisco)", async () => {
  const res = await worker.fetch(new Request("http://localhost/api/official-presets"), env, ctx);
  assertEq(res.status, 200, "状态码");
  const { presets } = await bodyOf(res);
  if (!Array.isArray(presets) || presets.length < 3) throw new Error("内置预设数量不足");
  const ids = presets.map((p) => p.id);
  for (const id of ["chrome-win64-stable", "dotnet-10", "cisco-secure-client"]) {
    if (!ids.includes(id)) throw new Error("缺少预设:" + id);
  }
  const chrome = presets.find((p) => p.id === "chrome-win64-stable");
  assertEq(chrome.mode, "json", "Chrome 走 JSON 模式");
  if (!chrome.officialUrl.startsWith("https://")) throw new Error("Chrome 地址应为 https");
  assertEq(chrome.jsonPath, "releases.0.version", "Chrome 字段路径");
  const dotnet = presets.find((p) => p.id === "dotnet-10");
  assertEq(dotnet.jsonPath, "releases-index[channel-version=10.0].latest-release", ".NET 字段路径");
  const cisco = presets.find((p) => p.id === "cisco-secure-client");
  assertEq(cisco.mode, "cisco-notes", "Cisco 走专用解析");
});

await test("official 预设:只给 officialPreset 也能创建并查询(Cisco)", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "Cisco Secure Client", channel: "official", officialPreset: "cisco-secure-client",
  })));
  assertEq(a.channel, "official", "仍是 official 渠道");
  assertEq(a.officialPreset, "cisco-secure-client", "预设已记录");
  const res = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "刷新成功");
  assertEq((await bodyOf(res)).latestVersion, "5.1.20.333", "走 Cisco 专用解析");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("official 预设:JSON 型预设自动补齐地址与字段路径(Chrome)", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "Google Chrome", channel: "official", officialPreset: "chrome-win64-stable",
  })));
  if (!a.officialUrl.startsWith("https://")) throw new Error("未补齐 officialUrl");
  assertEq(a.jsonPath, "releases.0.version", "未补齐 jsonPath");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("official 预设:未知预设返回 400;非 official 渠道会清空预设", async () => {
  const bad = await call("/api/apps", post({
    name: "X", channel: "official", officialPreset: "no-such-preset",
  }));
  assertEq(bad.status, 400, "未知预设状态码");

  // 从 official 切到 github 时,预设应被清空(不残留)
  const a = await bodyOf(await call("/api/apps", post({
    name: "切换测试", channel: "official", officialPreset: "cisco-secure-client",
  })));
  const moved = await bodyOf(await call("/api/apps/" + a.id, put({
    channel: "github", repo: "foo/bar",
  })));
  assertEq(moved.channel, "github", "渠道已切换");
  assertEq(moved.officialPreset, "", "预设已清空");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("遗留 cisco 渠道:已存入 KV 的历史数据读取时自动迁移", async () => {
  const envL = { APP_KV: makeKV(), ADMIN_PASSWORD: "pl" };
  // 用旧格式直接写入 KV,模拟上线前的历史记录
  await envL.APP_KV.put("apps:v1", JSON.stringify([{
    id: "legacy-cisco-1", name: "旧 Cisco 应用", channel: "cisco",
    createdAt: new Date().toISOString(),
  }]));
  const res = await worker.fetch(new Request("http://localhost/api/apps"), envL, ctx);
  const apps = await bodyOf(res);
  const legacy = apps.find((x) => x.id === "legacy-cisco-1");
  if (!legacy) throw new Error("遗留应用未返回");
  assertEq(legacy.channel, "official", "已迁移为 official");
  assertEq(legacy.officialPreset, "cisco-secure-client", "已补上预设");
});

/* ── winget installer.yaml → 下载候选 ── */

await test("winget 刷新:从 installer.yaml 解析各架构下载地址", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "VLC", channel: "winget", packageId: "VideoLAN.VLC",
  })));
  const res = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);

  if (!Array.isArray(app.downloads)) throw new Error("downloads 不是数组");
  assertEq(app.downloads.length >= 3, true, "至少 3 个候选");
  // x64 应排在最前(排序:x64 > arm > x86,EXE > MSI)
  assertEq(app.downloads[0].arch, "x64", "首选 x64");
  assertEq(app.downloads[0].kind, "EXE", "首选 EXE");
  if (!app.downloads.every((d) => d.url && d.name)) throw new Error("候选缺少 url/name");
  // 校验值:x64 项同时带 InstallerSha256 + ProductCode(均解析);x86 项只有 Sha256;arm64 项两者皆无
  assertEq(app.downloads[0].arch, "x64", "首选仍是 x64");
  assertEq(app.downloads[0].sha256, "2222222222222222222222222222222222222222222222222222222222222222", "x64 SHA-256");
  assertEq(app.downloads[0].productCode, "{A1B2C3D4-E5F6-4A5B-8C9D-0E1F2A3B4C5D}", "x64 ProductCode");
  const x86 = app.downloads.find((d) => d.arch === "x86");
  assertEq(x86.sha256, "1111111111111111111111111111111111111111111111111111111111111111", "x86 SHA-256");
  if (x86.productCode) throw new Error("x86 不应有 ProductCode");
  const arm = app.downloads.find((d) => d.arch === "arm");
  if (arm.sha256 || arm.productCode) throw new Error("arm64 不应有校验值");
  // 安装范围(user/machine)应从 installer.yaml 透传到下载候选
  assertEq(app.downloads[0].scope, "user", "x64 的 Scope 透传");
  // downloadUrl 应被自动写为候选首选
  assertEq(app.downloadUrl, app.downloads[0].url, "downloadUrl 同步为首选");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("downloads 校验值:仅保留合法的 sha256(64位hex统一大写)与 GUID 形态 ProductCode", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "校验值应用", channel: "manual",
    downloadUrl: "https://e.com/a.exe",
    downloads: [
      {
        name: "a.exe", url: "https://e.com/a.exe", score: 10,
        sha256: "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789",
        productCode: "{A1B2C3D4-E5F6-4A5B-8C9D-0E1F2A3B4C5D}",
      },
      {
        name: "b.msi", url: "https://e.com/b.msi", score: 9,
        sha256: "not-a-hash", productCode: "非法值 带空格",
      },
      {
        // Tencent 系清单:ProductCode 是卸载注册表键名而非 GUID,
        // 应剔除 ProductCode、保留 sha256(前端才会显示哈希)
        name: "c.exe", url: "https://e.com/c.exe", score: 8,
        sha256: "FCE15D1659D2FF4E1FBC3ABE8704160D3E9376B88EF2E832961F8274BEC4406C",
        productCode: "WeChat",
      },
    ],
  })));
  assertEq(a.downloads.length, 3, "三个候选");
  assertEq(a.downloads[0].sha256, "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789", "小写 hex 转大写保留");
  assertEq(a.downloads[0].productCode, "{A1B2C3D4-E5F6-4A5B-8C9D-0E1F2A3B4C5D}", "GUID 形态 ProductCode 保留");
  if (a.downloads[1].sha256) throw new Error("非法 sha256 未被剔除");
  if (a.downloads[1].productCode) throw new Error("非法 ProductCode 未被剔除");
  assertEq(a.downloads[2].productCode, undefined, "非 GUID ProductCode(WeChat)被剔除");
  assertEq(a.downloads[2].sha256, "FCE15D1659D2FF4E1FBC3ABE8704160D3E9376B88EF2E832961F8274BEC4406C", "WeChat 场景回退保留 sha256");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("winget 刷新:顶层 InstallerType 作为子项默认值被继承", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "Edge", channel: "winget", packageId: "Microsoft.Edge",
  })));
  const res = await call("/api/apps/" + a.id + "/refresh", { method: "POST" });
  assertEq(res.status, 200, "状态码");
  const app = await bodyOf(res);
  // 子项未写 InstallerType,应继承顶层的 nullsoft → 识别为 EXE
  if (app.downloads.length) {
    assertEq(app.downloads.every((d) => d.kind === "EXE"), true, "继承顶层类型");
    assertEq(app.downloads[0].arch, "x64", "首选 x64");
  }
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

await test("手动填写的下载地址不会被自动查询覆盖", async () => {
  const a = await bodyOf(await call("/api/apps", post({
    name: "VLC", channel: "winget", packageId: "VideoLAN.VLC",
    downloadUrl: "https://my.example.com/custom.exe",
  })));
  assertEq(a.manualDownloadUrl, true, "标记为手动");
  const r = await bodyOf(await call("/api/apps/" + a.id + "/refresh", { method: "POST" }));
  assertEq(r.downloadUrl, "https://my.example.com/custom.exe", "手动地址保持不变");
  await call("/api/apps/" + a.id, { method: "DELETE" });
});

/* ── Chocolatey → winget 转换 ── */

await test("convert-to-winget:非 chocolatey 应用返回 400,未登录 401", async () => {
  const manual = await bodyOf(await call("/api/apps", post({ name: "手动应用", channel: "manual" })));
  const res = await call(`/api/apps/${manual.id}/convert-to-winget`, post({}));
  assertEq(res.status, 400, "非 choco 应用");
  if (!/Chocolatey/.test((await bodyOf(res)).error)) throw new Error("提示文案不符");

  const anon = await worker.fetch(
    new Request("http://localhost/api/apps/x/convert-to-winget", post({})), env, ctx
  );
  assertEq(anon.status, 401, "未登录");
  await call("/api/apps/" + manual.id, { method: "DELETE" });
});

await test("convert-to-winget:指定合法 ID 后切换渠道并清空旧查询缓存", async () => {
  const choco = await bodyOf(await call("/api/apps", post({
    name: "VLC", channel: "chocolatey", packageId: "vlc", version: "3.0.20",
  })));
  // 先刷新一次,产生 latestVersion / notifiedVersion
  await call(`/api/apps/${choco.id}/refresh`, { method: "POST" });
  const before = (await bodyOf(await call("/api/apps"))).find((a) => a.id === choco.id);
  assertEq(before.latestVersion, "9.9.9", "刷新后有版本");

  const res = await call(`/api/apps/${choco.id}/convert-to-winget`, post({ packageId: "VideoLAN.VLC" }));
  assertEq(res.status, 200, "状态码");
  const r = await bodyOf(res);
  assertEq(r.ok, true, "ok");
  assertEq(r.app.channel, "winget", "渠道已切换");
  assertEq(r.app.packageId, "VideoLAN.VLC", "包 ID");
  assertEq(r.app.repo, undefined, "repo 已移除");
  // 转换后会立即用新渠道查询(dev mock 的 winget 返回 9.10.0)
  assertEq(r.app.latestVersion, "9.10.0", "新渠道版本");
  await call("/api/apps/" + choco.id, { method: "DELETE" });
});

await test("convert-to-winget:非法格式 400,不存在的包 404", async () => {
  const choco = await bodyOf(await call("/api/apps", post({
    name: "X", channel: "chocolatey", packageId: "x",
  })));
  assertEq(
    (await call(`/api/apps/${choco.id}/convert-to-winget`, post({ packageId: "nodot" }))).status,
    400, "无发布者前缀"
  );
  wingetMode = "notfound";
  assertEq(
    (await call(`/api/apps/${choco.id}/convert-to-winget`, post({ packageId: "No.Such" }))).status,
    404, "包不存在"
  );
  wingetMode = "ok";
  await call("/api/apps/" + choco.id, { method: "DELETE" });
});

await test("convert-to-winget:不传 packageId 时返回候选列表", async () => {
  const choco = await bodyOf(await call("/api/apps", post({
    name: "VLC", channel: "chocolatey", packageId: "vlc",
    appUrl: "https://www.videolan.org/vlc/",
  })));
  const res = await call(`/api/apps/${choco.id}/convert-to-winget`, post({}));
  assertEq(res.status, 200, "状态码");
  const d = await bodyOf(res);
  if (!Array.isArray(d.candidates)) throw new Error("缺少 candidates 数组");
  assertEq(d.app.name, "VLC", "返回应用信息");
  // 启发式会尝试 videolan.VLC 之类;dev mock 让所有 winget ID 都存在,故应至少有一个候选
  if (d.candidates.length === 0 && (d.errors || []).length === 0) {
    throw new Error("既无候选也无错误信息");
  }
  await call("/api/apps/" + choco.id, { method: "DELETE" });
});

/* ── 分组与布局 ── */

await test("分组:创建/重命名/删除,删除后组内应用回到未分组", async () => {
  const g1 = await bodyOf(await call("/api/groups", post({ name: "  浏览器  " })));
  assertEq(g1.name, "浏览器", "名称去空白");
  assertEq(g1.order, 0, "首个分组 order");
  assertEq(g1.collapsed, false, "默认展开");

  const g2 = await bodyOf(await call("/api/groups", post({ name: "开发工具" })));
  assertEq(g2.order, 1, "order 递增");

  assertEq(await bodyOf(await call("/api/groups")), [g1, g2].map(x => ({ ...x, order: x.order })), "列表");
  assertEq((await call("/api/groups", post({ name: "   " }))).status, 400, "空名称拒绝");
  assertEq((await call("/api/groups", post({ name: "x".repeat(41) }))).status, 400, "超长拒绝");

  const renamed = await bodyOf(await call("/api/groups/" + g1.id, put({ name: "网页浏览器" })));
  assertEq(renamed.name, "网页浏览器", "重命名");

  // 把应用放进 g2 后删除 g2
  const app = await bodyOf(await call("/api/apps", post({ name: "组内应用", channel: "manual", groupId: g2.id })));
  const del = await bodyOf(await call("/api/groups/" + g2.id, { method: "DELETE" }));
  assertEq(del.movedApps, 1, "移出应用数");
  const after = (await bodyOf(await call("/api/apps"))).find((a) => a.id === app.id);
  assertEq(after.groupId, null, "应用回到未分组");
  await call("/api/apps/" + app.id, { method: "DELETE" });
  await call("/api/groups/" + g1.id, { method: "DELETE" });
});

await test("布局:一次性保存分组顺序与卡片归属/顺序,非法分组引用被清洗", async () => {
  const ga = await bodyOf(await call("/api/groups", post({ name: "A 组" })));
  const gb = await bodyOf(await call("/api/groups", post({ name: "B 组" })));
  const a1 = await bodyOf(await call("/api/apps", post({ name: "卡片1", channel: "manual" })));
  const a2 = await bodyOf(await call("/api/apps", post({ name: "卡片2", channel: "manual" })));

  const res = await call("/api/layout", put({
    groups: [{ id: gb.id }, { id: ga.id }],            // 反转分组顺序
    apps: [
      { id: a1.id, groupId: ga.id, order: 0 },
      { id: a2.id, groupId: "not-exist-id", order: 5 }, // 非法分组应被清洗为 null
    ],
  }));
  assertEq(res.status, 200, "状态码");

  const groups = await bodyOf(await call("/api/groups"));
  // 接口按存储顺序返回,排序由前端按 order 处理;这里校验 order 值
  const gbNow = groups.find((x) => x.id === gb.id);
  const gaNow = groups.find((x) => x.id === ga.id);
  assertEq(gbNow.order, 0, "gb 排到第一");
  assertEq(gaNow.order, 1, "ga 排到第二");

  const apps = await bodyOf(await call("/api/apps"));
  const got1 = apps.find((x) => x.id === a1.id);
  const got2 = apps.find((x) => x.id === a2.id);
  assertEq(got1.groupId, ga.id, "a1 归组");
  assertEq(got1.order, 0, "a1 顺序");
  assertEq(got2.groupId, null, "非法分组被清洗");
  await call("/api/apps/" + a1.id, { method: "DELETE" });
  await call("/api/apps/" + a2.id, { method: "DELETE" });
  await call("/api/groups/" + ga.id, { method: "DELETE" });
  await call("/api/groups/" + gb.id, { method: "DELETE" });
});

await test("分组与布局接口未登录一律 401", async () => {
  const anon = (p, o) => worker.fetch(new Request("http://localhost" + p, o), env, ctx);
  assertEq((await anon("/api/groups", post({ name: "x" }))).status, 401, "创建组");
  assertEq((await anon("/api/groups/abc", put({ name: "x" }))).status, 401, "改组");
  assertEq((await anon("/api/groups/abc", { method: "DELETE" })).status, 401, "删组");
  assertEq((await anon("/api/layout", put({ groups: [], apps: [] }))).status, 401, "布局");
  assertEq((await anon("/api/groups")).status, 200, "查看组公开");
});

await test("导出/导入包含分组:备份可完整还原", async () => {
  // 清空既有分组,保证断言基数确定
  for (const x of await bodyOf(await call("/api/groups"))) {
    await call("/api/groups/" + x.id, { method: "DELETE" });
  }
  const g = await bodyOf(await call("/api/groups", post({ name: "备份组" })));
  const a = await bodyOf(await call("/api/apps", post({ name: "备份卡片", channel: "manual", groupId: g.id })));

  const backup = await bodyOf(await call("/api/apps/export"));
  assertEq(backup.version, 2, "备份版本");
  assertEq(backup.groupCount, 1, "分组数");
  assertEq(backup.groups[0].name, "备份组", "分组名");

  const imp = await bodyOf(await call("/api/apps/import", post(backup)));
  assertEq(imp.groups, 1, "导入分组数");
  assertEq(imp.imported, backup.count, "导入应用数应与备份一致");

  const apps = await bodyOf(await call("/api/apps"));
  const restored = apps.find((x) => x.id === a.id);
  assertEq(restored.groupId, g.id, "分组关联保留");
  assertEq(apps.length, backup.count, "导入后应用总数");
  await call("/api/apps/" + a.id, { method: "DELETE" });
  await call("/api/groups/" + g.id, { method: "DELETE" });
});

await test("DELETE 删除应用成功", async () => {
  // A1 的导入测试会整体覆盖列表,这里自建应用保证确定性
  const target = await bodyOf(await call("/api/apps", post({ name: "待删除", channel: "manual", version: "1.0" })));
  const res = await call("/api/apps/" + target.id, { method: "DELETE" });
  assertEq(res.status, 200, "状态码");
  const rest = await bodyOf(await call("/api/apps"));
  if (rest.some((a) => a.id === target.id)) throw new Error("未删除");
});

await test("清空全部应用后,示例不会重新注入(仅首次运行)", async () => {
  const list = await bodyOf(await call("/api/apps"));
  for (const a of list) {
    const res = await call("/api/apps/" + a.id, { method: "DELETE" });
    assertEq(res.status, 200, "删除 " + a.name);
  }
  assertEq(await bodyOf(await call("/api/apps")), [], "清空后保持为空");
});

/* ── 配置导出 / 导入 ── */

await test("GET /api/apps/export:未登录 401,管理员导出为附件 JSON", async () => {
  const anon = await worker.fetch(new Request("http://localhost/api/apps/export"), env, ctx);
  assertEq(anon.status, 401, "未登录状态码");
  const res = await call("/api/apps/export");
  assertEq(res.status, 200, "状态码");
  if (!/attachment/.test(res.headers.get("content-disposition") || "")) throw new Error("应为附件下载");
  const data = await bodyOf(res);
  assertEq(data.format, "app-version-backup", "格式标识");
  if (!Array.isArray(data.apps)) throw new Error("缺少 apps 数组");
  assertEq(data.apps.length, 0, "当前为空列表");
});

await test("POST /api/apps/import:未登录 401;格式错误与坏记录返回 400 并带序号", async () => {
  const anon = await worker.fetch(new Request("http://localhost/api/apps/import", post({ apps: [] })), env, ctx);
  assertEq(anon.status, 401, "未登录状态码");
  assertEq((await call("/api/apps/import", post({ foo: 1 }))).status, 400, "缺 apps 数组");
  const bad = await call("/api/apps/import", post({ apps: [{ channel: "manual" }] }));
  assertEq(bad.status, 400, "缺名称记录");
  if (!/第 1 条/.test((await bodyOf(bad)).error)) throw new Error("缺少序号提示");
});

await test("POST /api/apps/import:导入覆盖列表,保留合法 id 并归一化", async () => {
  const rec = { id: "custom-id-123", name: "导入应用", channel: "github", repo: "https://github.com/foo/bar/", version: "v1.0.0" };
  const res = await call("/api/apps/import", post({ apps: [rec] }));
  assertEq(res.status, 200, "状态码");
  assertEq((await bodyOf(res)).imported, 1, "导入数量");
  const list = await bodyOf(await call("/api/apps"));
  assertEq(list.length, 1, "覆盖后长度");
  assertEq(list[0].id, "custom-id-123", "id 保留");
  assertEq(list[0].repo, "foo/bar", "repo 归一化");
});

await test("POST /api/apps/import:也接受裸数组", async () => {
  const res = await call("/api/apps/import", post([{ name: "裸数组应用", channel: "manual", version: "1.0" }]));
  assertEq(res.status, 200, "状态码");
  assertEq((await bodyOf(await call("/api/apps"))).length, 1, "覆盖后长度");
});

await test("未知接口返回 404,响应为 JSON", async () => {
  const res = await call("/api/unknown");
  assertEq(res.status, 404, "状态码");
  assertEq(res.headers.get("content-type"), "application/json; charset=utf-8", "Content-Type");
  const b = await bodyOf(res);
  if (!b.error) throw new Error("缺少 error 字段");
});

await test("未绑定 KV 时返回 500 并提示 APP_KV", async () => {
  const res = await worker.fetch(new Request("http://localhost/api/apps"), {}, ctx);
  assertEq(res.status, 500, "状态码");
  const b = await bodyOf(res);
  if (!/APP_KV/.test(b.error)) throw new Error("提示缺少 APP_KV: " + b.error);
});

await test("非 /api 路径回退到 ASSETS 绑定", async () => {
  const env2 = { APP_KV: makeKV(), ADMIN_PASSWORD, ASSETS: { fetch: async () => new Response("STATIC_OK") } };
  const res = await worker.fetch(new Request("http://localhost/"), env2, ctx);
  assertEq(await bodyOf(res), "STATIC_OK", "静态回退");
});

await test("POST /api/check:无令牌且未登录 401;错误令牌 401", async () => {
  const anon = await worker.fetch(new Request("http://localhost/api/check", { method: "POST" }), env, ctx);
  assertEq(anon.status, 401, "无令牌状态码");
  const wrong = await worker.fetch(
    new Request("http://localhost/api/check", { method: "POST", headers: { authorization: "Bearer wrong-secret" } }),
    env, ctx
  );
  assertEq(wrong.status, 401, "错误令牌状态码");
});

await test("POST /api/check:CRON_SECRET 触发检查并返回摘要", async () => {
  const env5 = { APP_KV: makeKV(), ADMIN_PASSWORD: "p5", CRON_SECRET: "cron-abc", CHECK_GAP_MS: "1", NOTIFY_WEBHOOK_URL: "https://notify.example/hook" };
  hookCalls.length = 0;
  const { cookie } = await loginAs(env5, "p5");
  const auth = { cookie: "av_session=" + cookie };
  const jsonPost = (b, extra = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...extra },
    body: JSON.stringify(b),
  });
  await worker.fetch(new Request("http://localhost/api/apps", jsonPost({ name: "检查应用", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true }, auth)), env5, ctx);

  const res = await worker.fetch(
    new Request("http://localhost/api/check", { method: "POST", headers: { authorization: "Bearer cron-abc" } }),
    env5, ctx
  );
  assertEq(res.status, 200, "状态码");
  const s = await bodyOf(res);
  assertEq(s.ok, true, "ok 标记");
  assertEq(s.checked, 1, "检查数量");
  assertEq(s.updated, 1, "更新数量");
  assertEq(s.updates[0].name, "检查应用", "更新条目");
  assertEq(s.notified, true, "已推送");
  assertEq(hookCalls.length, 1, "推送次数");

  // 再次触发:已推送过,不应重复推送,但仍返回摘要
  const again = await bodyOf(await worker.fetch(
    new Request("http://localhost/api/check", { method: "POST", headers: { authorization: "Bearer cron-abc" } }),
    env5, ctx
  ));
  assertEq(again.updated, 0, "二次检查无新更新");
  assertEq(hookCalls.length, 1, "无重复推送");
});

await test("POST /api/check:已有任务执行中返回 409 并发锁", async () => {
  const kv5 = makeKV();
  const env6 = { APP_KV: kv5, ADMIN_PASSWORD: "p6", CRON_SECRET: "cron-abc", CHECK_GAP_MS: "0" };
  await kv5.put("check:lock", "busy", { expirationTtl: 300 });
  const res = await worker.fetch(
    new Request("http://localhost/api/check", { method: "POST", headers: { authorization: "Bearer cron-abc" } }),
    env6, ctx
  );
  assertEq(res.status, 409, "状态码");
  if (!/执行中/.test((await bodyOf(res)).error)) throw new Error("提示文案不符");
});

await test("POST /api/check:管理员会话也可触发(备用通道)", async () => {
  const env7 = { APP_KV: makeKV(), ADMIN_PASSWORD: "p7", CHECK_GAP_MS: "0" };
  const { cookie } = await loginAs(env7, "p7");
  const res = await worker.fetch(
    new Request("http://localhost/api/check", { method: "POST", headers: { cookie: "av_session=" + cookie } }),
    env7, ctx
  );
  assertEq(res.status, 200, "状态码");
});

/* ── 定时检查 + 通知推送(服务端内部,不受登录态限制)── */

await test("scheduled:发现新版本聚合推送,notifiedVersion 防重复,notify:false 跳过", async () => {
  const env2 = { APP_KV: makeKV(), CHECK_GAP_MS: "1", NOTIFY_WEBHOOK_URL: "https://notify.example/hook", ADMIN_PASSWORD: "p2" };
  hookCalls.length = 0;
  const { cookie: ck2 } = await loginAs(env2, "p2");
  const call2 = (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    headers.cookie = "av_session=" + ck2;
    return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), env2, ctx);
  };
  // A:GitHub 渠道,当前 v1.0.0 → 应推送
  const a = await bodyOf(await call2("/api/apps", post({ name: "应用A", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true })));
  // B:GitHub 渠道,关闭通知 → 不应推送
  await call2("/api/apps", post({ name: "应用B", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: false }));
  // C:GitHub 渠道,当前版本已是最新 → 不推送但更新检查时间
  await call2("/api/apps", post({ name: "应用C", channel: "github", repo: "foo/bar", version: "v2.0.0", notify: true }));
  // D:手动渠道 → 完全跳过
  await call2("/api/apps", post({ name: "应用D", channel: "manual", version: "1.0.0", notify: true }));

  await runScheduled(env2);
  assertEq(hookCalls.length, 1, "推送次数");
  const payload = JSON.parse(hookCalls[0].body);
  assertEq(payload.apps.length, 1, "推送应用数");
  assertEq(payload.apps[0].name, "应用A", "推送对象");
  assertEq(payload.apps[0].latestVersion, "2.0.0", "推送版本(tag v 前缀被剥离)");

  const list = await bodyOf(await call2("/api/apps"));
  const a2 = list.find((x) => x.id === a.id);
  assertEq(a2.notifiedVersion, "2.0.0", "A 记录 notifiedVersion");
  const c2 = list.find((x) => x.name === "应用C");
  if (!c2.lastCheckedAt) throw new Error("C 未更新检查时间");
  // notify:false 仍会被定时检查(保持版本/检查时间新鲜),只是不推送
  const b2 = list.find((x) => x.name === "应用B");
  if (!b2.lastCheckedAt) throw new Error("B 应被检查但不推送(notify:false)");
  assertEq(b2.latestVersion, "2.0.0", "B 的版本已刷新");
  if (b2.notifiedVersion) throw new Error("B 不应记录 notifiedVersion(未推送)");
  const d2 = list.find((x) => x.name === "应用D");
  if (d2.latestVersion !== undefined) throw new Error("D 不应被查询(manual 渠道)");

  // 第二次定时检查:无新版本,不重复推送
  await runScheduled(env2);
  assertEq(hookCalls.length, 1, "去重后推送次数");
});

await test("scheduled:当前版本高于最新版本时不推送(视为已是最新)", async () => {
  const env4 = { APP_KV: makeKV(), CHECK_GAP_MS: "1", NOTIFY_WEBHOOK_URL: "https://notify.example/hook", ADMIN_PASSWORD: "p4" };
  hookCalls.length = 0;
  const { cookie: ck4 } = await loginAs(env4, "p4");
  const call4 = (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    headers.cookie = "av_session=" + ck4;
    return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), env4, ctx);
  };
  // 上游 release 是 v2.0.0,但本地记录的当前版本更新(3.0.0)→ 不应推送
  const a = await bodyOf(await call4("/api/apps", post({ name: "超前应用", channel: "github", repo: "foo/bar", version: "3.0.0", notify: true })));
  await runScheduled(env4);
  assertEq(hookCalls.length, 0, "当前版本更高时不推送");
  const saved = (await bodyOf(await call4("/api/apps"))).find((x) => x.id === a.id);
  assertEq(saved.latestVersion, "2.0.0", "latestVersion 仍按上游更新");
  if (saved.notifiedVersion) throw new Error("未推送不应记录 notifiedVersion");

  // 反向确认:当前版本更低时仍会推送
  await call4("/api/apps/" + a.id, put({ version: "1.0.0" }));
  await runScheduled(env4);
  assertEq(hookCalls.length, 1, "当前版本更低时正常推送");
});

await test("scheduled:全部渠道发送失败时回滚标记,下次重试", async () => {
  const env3 = { APP_KV: makeKV(), CHECK_GAP_MS: "1", NOTIFY_WEBHOOK_URL: "https://notify.example/hook", ADMIN_PASSWORD: "p3" };
  hookCalls.length = 0;
  // 临时让 webhook 返回 500
  const realMock = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = typeof input === "string" ? input : input && input.url;
    if (u === "https://notify.example/hook") return new Response("err", { status: 500 });
    return realMock(input, init);
  };
  try {
    const { cookie: ck3 } = await loginAs(env3, "p3");
    const call3 = (path, opts = {}) => {
      const headers = { ...(opts.headers || {}) };
      headers.cookie = "av_session=" + ck3;
      return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), env3, ctx);
    };
    await call3("/api/apps", post({ name: "应用E", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true }));
    await runScheduled(env3);
    assertEq(hookCalls.length, 0, "发送失败不应记录调用");
    const list = await bodyOf(await call3("/api/apps"));
    if (list[0].notifiedVersion !== undefined) throw new Error("发送失败不应记录 notifiedVersion");
    // 恢复后重试成功
    globalThis.fetch = realMock;
    await runScheduled(env3);
    assertEq(hookCalls.length, 1, "重试后推送");
    const list2 = await bodyOf(await call3("/api/apps"));
    assertEq(list2[0].notifiedVersion, "2.0.0", "重试成功记录 notifiedVersion");
  } finally {
    globalThis.fetch = realMock;
  }
});

await test("scheduled:企业微信群机器人 text 推送,支持完整 webhook 地址自动提取 Key", async () => {
  const envW = { APP_KV: makeKV(), CHECK_GAP_MS: "1",
                 WECOM_WEBHOOK_KEY: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=5dcf1d05-0488-4086-9e1f-e0777b10e0fd",
                 ADMIN_PASSWORD: "pw" };
  wecomCalls.length = 0;
  wecomMode = "ok";
  const { cookie: ckw } = await loginAs(envW, "pw");
  const callW = (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    headers.cookie = "av_session=" + ckw;
    return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), envW, ctx);
  };
  await callW("/api/apps", post({ name: "企业微信应用", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true }));
  await runScheduled(envW);
  assertEq(wecomCalls.length, 1, "企业微信推送次数");
  const sent = wecomCalls[0];
  assertEq(sent.body.msgtype, "text", "必须为 text 纯文本类型(企业微信与微信端均显示)");
  assertEq(sent.body.text && sent.body.text.content.includes("企业微信应用"), true, "content 含应用名");
  assertEq(sent.body.text && sent.body.text.content.includes("1.0.0 → 2.0.0"), true, "content 含版本变化");
  assertEq(new URL(sent.url).searchParams.get("key"), "5dcf1d05-0488-4086-9e1f-e0777b10e0fd", "完整 webhook 地址中的 key 已提取");
  const list = await bodyOf(await callW("/api/apps"));
  assertEq(list[0].notifiedVersion, "2.0.0", "成功后记录 notifiedVersion");
});

await test("scheduled:企业微信 errcode 非 0 视为发送失败,不记录 notifiedVersion", async () => {
  const envBad = { APP_KV: makeKV(), CHECK_GAP_MS: "1", WECOM_WEBHOOK_KEY: "11111111-2222-3333-4444-555555555555", ADMIN_PASSWORD: "pw2" };
  wecomCalls.length = 0;
  wecomMode = "bizerror";
  try {
    const { cookie: ckb } = await loginAs(envBad, "pw2");
    const callB = (path, opts = {}) => {
      const headers = { ...(opts.headers || {}) };
      headers.cookie = "av_session=" + ckb;
      return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), envBad, ctx);
    };
    await callB("/api/apps", post({ name: "失败应用", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true }));
    await runScheduled(envBad);
    assertEq(wecomCalls.length, 1, "已尝试推送");
    const list = await bodyOf(await callB("/api/apps"));
    if (list[0].notifiedVersion !== undefined) throw new Error("errcode 非 0 不应记录 notifiedVersion");
  } finally {
    wecomMode = "ok";
  }
});

await test("scheduled:企业微信 content 超长时自动分段发送且不超 2048 字节", async () => {
  const envL = { APP_KV: makeKV(), CHECK_GAP_MS: "1", WECOM_WEBHOOK_KEY: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", ADMIN_PASSWORD: "pw3" };
  wecomCalls.length = 0;
  wecomMode = "ok";
  const { cookie: ckl } = await loginAs(envL, "pw3");
  const callL = (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    headers.cookie = "av_session=" + ckl;
    return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), envL, ctx);
  };
  // 名称上限 100 字符:用长中文名放大每行体积,8 个应用总内容超过单条 2048 字节上限
  const names = [];
  for (let i = 0; i < 8; i++) {
    const n = "分段超长应用" + i + "字".repeat(88);
    names.push(n);
    await callL("/api/apps", post({ name: n, channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true }));
  }
  await runScheduled(envL);
  const enc = new TextEncoder();
  assertEq(wecomCalls.length, 2, "超长内容拆为两条消息");
  const joined = wecomCalls.map((c) => c.body.text.content).join("\n---\n");
  for (const n of names) {
    assertEq(joined.includes(n), true, "分段后仍包含应用名 " + n.slice(0, 8));
  }
  for (const [i, c] of wecomCalls.entries()) {
    assertEq(c.body.msgtype, "text", "每条均为 text 类型");
    assertEq(enc.encode(c.body.text.content).length <= 2048, true, "第 " + (i + 1) + " 条不超 2048 字节");
  }
  const list = await bodyOf(await callL("/api/apps"));
  assertEq(list.every((x) => x.notifiedVersion === "2.0.0"), true, "分段全部成功后记录 notifiedVersion");
});

await test("diagnostics:WECOM_WEBHOOK_KEY 格式非法时给出告警", async () => {
  const envK = { APP_KV: makeKV(), ADMIN_PASSWORD: "pk", WECOM_WEBHOOK_KEY: "not-a-valid-key" };
  const { cookie } = await loginAs(envK, "pk");
  const res = await worker.fetch(
    new Request("http://localhost/api/diagnostics", { headers: { cookie: "av_session=" + cookie } }),
    envK, ctx
  );
  const d = await bodyOf(res);
  assertEq(d.config.notify.wecom, true, "notify.wecom 已标记");
  if (!d.hints.some((h) => h.level === "warn" && /WECOM_WEBHOOK_KEY/.test(h.text))) {
    throw new Error("缺少 WECOM_WEBHOOK_KEY 格式告警");
  }
});

await test("notify-all:未登录返回 401", async () => {
  const res = await worker.fetch(new Request("http://localhost/api/apps/notify-all", post({ enabled: true })), env, ctx);
  assertEq(res.status, 401, "状态码");
});

await test("notify-all:一键全开/全关,仅统计差异,其他字段保留", async () => {
  const envN = { APP_KV: makeKV(), ADMIN_PASSWORD: "pn" };
  const { cookie: ckn } = await loginAs(envN, "pn");
  const callN = (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    headers.cookie = "av_session=" + ckn;
    return worker.fetch(new Request("http://localhost" + path, { ...opts, headers }), envN, ctx);
  };
  const a = await bodyOf(await callN("/api/apps", post({ name: "推送甲", channel: "github", repo: "foo/bar", version: "v1.0.0", notify: true })));
  const b = await bodyOf(await callN("/api/apps", post({ name: "推送乙", channel: "winget", packageId: "Foo.Bar", version: "1.0.0", notify: false })));

  // 缺 enabled 布尔参数 → 400
  const bad = await callN("/api/apps/notify-all", post({}));
  assertEq(bad.status, 400, "非法参数状态码");

  // 一键全关:甲原本就是开,只有乙发生变化 → changed=1
  const off = await bodyOf(await callN("/api/apps/notify-all", post({ enabled: false })));
  assertEq(off.ok, true, "全关 ok");
  assertEq(off.total, 2, "全关 total");
  assertEq(off.changed, 1, "全关仅统计差异");
  let list = await bodyOf(await callN("/api/apps"));
  assertEq(list.every((x) => x.notify === false), true, "全部已关");
  const aOff = list.find((x) => x.id === a.id);
  assertEq(aOff.name, "推送甲", "名称保留");
  assertEq(aOff.repo, "foo/bar", "repo 保留");
  assertEq(aOff.version, "v1.0.0", "版本保留");

  // 一键全开:两个都发生变化 → changed=2
  const on = await bodyOf(await callN("/api/apps/notify-all", post({ enabled: true })));
  assertEq(on.changed, 2, "全开统计");
  list = await bodyOf(await callN("/api/apps"));
  assertEq(list.every((x) => x.notify === true), true, "全部已开");

  // 清空后空列表也安全
  await callN("/api/apps/" + a.id, { method: "DELETE" });
  await callN("/api/apps/" + b.id, { method: "DELETE" });
  const empty = await bodyOf(await callN("/api/apps/notify-all", post({ enabled: true })));
  assertEq(empty.total, 0, "空列表 total=0");
});

await test("notify/test:未登录 401,未配置渠道 400", async () => {
  const anon = await worker.fetch(new Request("http://localhost/api/notify/test", { method: "POST" }), env, ctx);
  assertEq(anon.status, 401, "匿名状态码");

  const envNo = { APP_KV: makeKV(), ADMIN_PASSWORD: "pt" };
  const { cookie } = await loginAs(envNo, "pt");
  const res = await worker.fetch(
    new Request("http://localhost/api/notify/test", { method: "POST", headers: { cookie: "av_session=" + cookie } }),
    envNo, ctx
  );
  assertEq(res.status, 400, "无渠道状态码");
  if (!/未配置任何通知渠道/.test((await bodyOf(res)).error)) throw new Error("提示文案不符");
});

await test("notify/test:企业微信 text 测试消息,逐渠道回显成功", async () => {
  const envT = { APP_KV: makeKV(), ADMIN_PASSWORD: "pt2", WECOM_WEBHOOK_KEY: "12345678-1234-1234-1234-1234567890ab" };
  wecomCalls.length = 0;
  wecomMode = "ok";
  const { cookie } = await loginAs(envT, "pt2");
  const res = await worker.fetch(
    new Request("http://localhost/api/notify/test", { method: "POST", headers: { cookie: "av_session=" + cookie } }),
    envT, ctx
  );
  assertEq(res.status, 200, "状态码");
  const r = await bodyOf(res);
  assertEq(r.ok, true, "ok 标记");
  assertEq(r.sent, 1, "成功渠道数");
  assertEq(r.total, 1, "渠道总数");
  assertEq(r.results[0].channel, "wecom", "渠道名");
  assertEq(r.results[0].ok, true, "该渠道成功");
  assertEq(r.results[0].error, null, "无错误");
  assertEq(wecomCalls.length, 1, "实际调用一次");
  assertEq(wecomCalls[0].body.msgtype, "text", "测试消息同样是 text 类型");
  const content = wecomCalls[0].body.text.content;
  if (!content.includes("测试通知")) throw new Error("测试消息应带测试标题:" + content);
  if (!content.includes("1.0.0 → 1.0.1")) throw new Error("测试消息应包含示例版本变化:" + content);
});

await test("notify/test:企业微信 errcode 非 0 时逐渠道回显错误原因", async () => {
  const envF = { APP_KV: makeKV(), ADMIN_PASSWORD: "pt3", WECOM_WEBHOOK_KEY: "abcdefab-1234-5678-9abc-defabcdefabc" };
  wecomCalls.length = 0;
  wecomMode = "bizerror";
  try {
    const { cookie } = await loginAs(envF, "pt3");
    const res = await worker.fetch(
      new Request("http://localhost/api/notify/test", { method: "POST", headers: { cookie: "av_session=" + cookie } }),
      envF, ctx
    );
    assertEq(res.status, 200, "状态码");
    const r = await bodyOf(res);
    assertEq(r.ok, false, "全部失败时 ok=false");
    assertEq(r.sent, 0, "成功数 0");
    assertEq(r.results[0].ok, false, "该渠道失败");
    if (!/errcode=93000/.test(r.results[0].error || "")) throw new Error("错误应含 errcode:" + r.results[0].error);
  } finally {
    wecomMode = "ok";
  }
});

/* ── Docker 自托管适配层(FileKV / 静态资源 / HTTP 桥)── */

await test("docker FileKV:get/put/delete 与 expirationTtl 过期", async () => {
  const file = path.join(tmpDir(), "kv-test-" + Date.now() + ".json");
  const kvA = new FileKV(file);
  await kvA.put("plain", "hello");
  assertEq(await kvA.get("plain"), "hello", "普通读写");
  await kvA.put("temp", "gone-soon", { expirationTtl: 1 }); // 1 秒
  assertEq(await kvA.get("temp"), "gone-soon", "TTL 内可读");
  await new Promise((r) => setTimeout(r, 1100));
  assertEq(await kvA.get("temp"), null, "TTL 过后为 null");
  await kvA.put("tmp2", "x");
  await kvA.delete("tmp2");
  assertEq(await kvA.get("tmp2"), null, "删除生效");
  await kvA.close();
  // 持久化:新实例从同一文件读回
  const kvB = new FileKV(file);
  assertEq(await kvB.get("plain"), "hello", "重启(新实例)后数据仍在");
  await kvB.close();
});

await test("docker createAssets:静态页 200/防目录穿越/SPA 兜底", async () => {
  const assets = createAssets(path.resolve(ROOT, "public"));
  const ok = await assets.fetch(new Request("http://localhost/"));
  assertEq(ok.status, 200, "首页状态码");
  if (!(await ok.text()).includes("AppVersion")) throw new Error("首页内容不符");
  const css = await assets.fetch(new Request("http://localhost/background/engine.css"));
  assertEq(css.status, 200, "子路径资源");
  if (!String(css.headers.get("content-type")).includes("text/css")) throw new Error("CSS MIME 不符");
  // %2f 不会被 URL 规范化,解码后的点段由 normalize+startsWith 拦截
  const escape = await assets.fetch(new Request("http://localhost/..%2f..%2fpackage.json"));
  assertEq(escape.status, 404, "目录穿越被拒");
  const spa = await assets.fetch(new Request("http://localhost/not-exist-path"));
  assertEq(spa.status, 200, "SPA 兜底回 index.html");
});

await test("docker HTTP 桥:server 起服务,登录→加应用→列表→会话,CRON_SECRET 可触发检查", async () => {
  const kvFile = path.join(tmpDir(), "kv-http-" + Date.now() + ".json");
  process.env.ADMIN_PASSWORD = "docker-pass";
  process.env.CRON_SECRET = "docker-cron";
  const started = await startServer({ port: 0, kvFile }); // 随机端口;env 从 process.env 构造
  const base = "http://127.0.0.1:" + started.server.address().port;
  const html = await (await fetch(base + "/")).text();
  if (!html.includes("AppVersion")) throw new Error("静态首页未由 server 返回");
  const session = await (await fetch(base + "/api/session")).json();
  assertEq(session.configured, true, "ADMIN_PASSWORD 已识别");
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "docker-pass" }) });
  assertEq(login.status, 200, "登录状态码");
  const cookie = (login.headers.get("set-cookie") || "").match(/av_session=([^;]+)/)[1];
  const created = await (await fetch(base + "/api/apps", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "av_session=" + cookie },
    body: JSON.stringify({ name: "docker 应用", channel: "github", repo: "foo/bar", version: "v1.0.0" }),
  })).json();
  if (!created.id) throw new Error("添加应用失败:" + JSON.stringify(created));
  const list = await (await fetch(base + "/api/apps")).json();
  if (!list.some((a) => a.id === created.id)) throw new Error("列表缺少新应用");
  const checkRes = await fetch(base + "/api/check", { method: "POST", headers: { authorization: "Bearer docker-cron" } });
  assertEq(checkRes.status, 200, "CRON_SECRET 触发检查");
  const summary = await checkRes.json();
  // 首次列表会注入 Google Chrome 示例(非 manual),与新应用一起被检查
  assertEq(summary.checked >= 1, true, "自托管单批全量检查");
  await started.stop();
  // KV 落盘验证
  const persisted = JSON.parse(await fs.promises.readFile(kvFile, "utf8"));
  if (!JSON.stringify(persisted).includes("docker 应用")) throw new Error("应用数据未持久化到磁盘");
});

await test("docker:SUBREQUEST_LIMIT 放开子请求预算", async () => {
  const kvFile = path.join(tmpDir(), "kv-limit-" + Date.now() + ".json");
  const kv = new FileKV(kvFile);
  const envL = buildEnv(kv, createAssets(path.resolve(ROOT, "public")));
  envL.SUBREQUEST_LIMIT = "100000";
  envL.ADMIN_PASSWORD = "pl";
  envL.CHECK_BATCH_SIZE = "500"; // 自托管一批跑完全部应用,不触发多批协议
  const { cookie } = await loginAs(envL, "pl");
  const callL = (p, o = {}) => {
    const h = { ...(o.headers || {}) };
    h.cookie = "av_session=" + cookie;
    return worker.fetch(new Request("http://localhost" + p, { ...o, headers: h }), envL, ctx);
  };
  // 12 个 GitHub 应用 > 默认批大小 10:SUBREQUEST_LIMIT 放开后 KV 预算不再是约束,
  // 一批即可跑完全部应用(GitHub 渠道走 mock,不触网)
  for (let i = 0; i < 12; i++) {
    await callL("/api/apps", post({ name: "批量" + i, channel: "github", repo: "foo/bar", version: "v1.0.0", notify: false }));
  }
  const res = await callL("/api/check", { method: "POST" }); // 管理员会话触发
  assertEq(res.status, 200, "管理员触发检查");
  const summary = await bodyOf(res);
  assertEq(summary.checked, 12, "SUBREQUEST_LIMIT+大批大小:单批全量检查");
  await kv.close();
});

async function runScheduled(envX) {
  const waiters = [];
  const schedCtx = { waitUntil: (f) => waiters.push(f), passThroughOnException() {} };
  await worker.scheduled({}, envX, schedCtx);
  await Promise.all(waiters);
}

console.log("\n结果:" + passed + " 通过," + failed + " 失败");
process.exit(failed ? 1 : 0);
