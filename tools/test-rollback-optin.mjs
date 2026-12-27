/**
 * Git 回退默认关闭(opt-in)回归:
 *  1) 设置关闭时安装器/卸载器只在隔离的 DSH_HOME 内操作:默认不安装;开启才安装;
 *     关闭时移除带版本标记的托管副本、装载块、file: 依赖;用户自装版本保持不动;
 *  2) webview 在 rollbackEnabled=false 时不显示回合分隔线、分支菜单回退项与 /rollback 提示,
 *     开启后显示,设置切换后界面即时同步。
 *
 * 运行:node tools/test-rollback-optin.mjs
 */
import { build } from "esbuild";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// ── 1. 安装器/卸载器(隔离 HOME 与 DSH_HOME,绝不触碰真实 ~/.dsh) ──────────────
const root = mkdtempSync(join(tmpdir(), "dsh-rollback-optin-"));
const home = join(root, "home");
const dshHome = join(root, "dsh-home");
mkdirSync(home, { recursive: true });
process.env.DSH_HOME = dshHome;
process.env.USERPROFILE = home;
process.env.HOME = home;

mkdirSync("tmp", { recursive: true });
await build({
  entryPoints: ["src/dsh/rollbackInstall.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: "tmp/rollback-install-test.cjs",
  logLevel: "warning",
});
const require = createRequire(import.meta.url);
const { ensureRollbackPluginInstalled, removeRollbackPluginInstalled, dshHome: resolveDshHome } = require("../tmp/rollback-install-test.cjs");
// 删除测试数据前再次确认 HOME/DSH_HOME 确实指向本轮 mkdtemp 隔离目录,避免任何误删真实用户目录的可能。
if (resolve(resolveDshHome()) !== resolve(dshHome) || resolve(homedir()) !== resolve(home) || !resolve(root).startsWith(resolve(tmpdir()) + "\\")) {
  throw new Error(`隔离目录校验失败: root=${root} home=${homedir()} dshHome=${resolveDshHome()}`);
}

const profile = join(dshHome, "profiles", "web");
mkdirSync(profile, { recursive: true });
// 模拟扩展部署的服务器解析面 + 用户根级 node_modules
mkdirSync(join(home, ".dsh-vscode", "server", "node_modules"), { recursive: true });
mkdirSync(join(home, "node_modules"), { recursive: true });

const bundledDir = join(root, "bundled", "dsh-git-rollback");
mkdirSync(join(bundledDir, "lib"), { recursive: true });
mkdirSync(join(bundledDir, "locale"), { recursive: true });
writeFileSync(join(bundledDir, "package.json"), JSON.stringify({ name: "dsh-git-rollback", version: "9.9.9" }));
writeFileSync(join(bundledDir, "lib", "index.js"), "module.exports = {};\n");
writeFileSync(join(bundledDir, "icon.svg"), "<svg/>");
writeFileSync(join(bundledDir, "locale", "en.json"), "{}");

const marker = ".dsh-version";
const installedCopies = [
  join(profile, "node_modules", "dsh-git-rollback"),
  join(home, ".dsh-vscode", "server", "node_modules", "dsh-git-rollback"),
  join(home, "node_modules", "dsh-git-rollback"),
];

// A. 默认(未安装)卸载:不碰任何东西
{
  writeFileSync(join(profile, "cordis.patch.yml"), "# header comment\n[]\n");
  writeFileSync(join(profile, "package.json"), JSON.stringify({ name: "dsh-profile-web", private: true, dependencies: {} }, null, 2) + "\n");
  const r = await removeRollbackPluginInstalled(bundledDir);
  check("未安装时卸载为空操作", r.removed === false && r.changed === false, JSON.stringify(r));
}

// B. 开启设置 → 安装
{
  const r = await ensureRollbackPluginInstalled(bundledDir);
  check("开启后安装成功且发生写入", r.installed === true && r.changed === true, JSON.stringify(r));
  check(
    "三处解析面都带版本标记",
    installedCopies.every((d) => existsSync(join(d, marker)) && existsSync(join(d, "lib", "index.js")) && existsSync(join(d, "icon.svg")) && existsSync(join(d, "locale", "en.json"))),
  );
  const patch = readFileSync(join(profile, "cordis.patch.yml"), "utf8");
  check("patch 写入装载块且移除空数组", patch.includes("name: dsh-git-rollback") && patch.includes("id: git-rollback") && !patch.includes("[]"), patch);
  const manifest = JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
  check("profile package.json 写入 file: 依赖", String(manifest.dependencies?.["dsh-git-rollback"] ?? "").startsWith("file:"), manifest.dependencies?.["dsh-git-rollback"]);
  const again = await ensureRollbackPluginInstalled(bundledDir);
  check("重复开启幂等不重写", again.installed === true && again.changed === false, JSON.stringify(again));
}

// C. 用户手动改过插件配置、外加其它 patch 条目 → 关闭仍能正确卸载
{
  const patchFile = join(profile, "cordis.patch.yml");
  const custom = `- insert:\n    - id: git-rollback\n      name: dsh-git-rollback\n      config:\n        enabled: true\n        gitBin: git-custom\n        commitPrefix: "dsh-checkpoint"\n        refPrefix: "refs/dsh"\n\n- id: other-plugin\n  name: "@deepseek-ai/other"\n  config:\n    keep: true\n`;
  writeFileSync(patchFile, custom);
  const r = await removeRollbackPluginInstalled(bundledDir);
  check("关闭后移除托管安装", r.removed === true && r.changed === true, JSON.stringify(r));
  check("托管副本全部删除", installedCopies.every((d) => !existsSync(d)));
  const patch = readFileSync(patchFile, "utf8");
  check("改过配置的装载块也被移除", !patch.includes("git-rollback"));
  check("用户其它 patch 条目保留", patch.includes("@deepseek-ai/other") && patch.includes("keep: true"), patch);
  const manifest = JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
  check("file: 依赖被移除", manifest.dependencies?.["dsh-git-rollback"] === undefined, JSON.stringify(manifest.dependencies));
  const again = await removeRollbackPluginInstalled(bundledDir);
  check("重复关闭为空操作", again.removed === false && again.changed === false, JSON.stringify(again));
  check("移除后其它条目下不会追加空数组", !/^\[\]$/m.test(patch));
}

// D. 纯空 profile 形态:安装后关闭回到 []
{
  const patchFile = join(profile, "cordis.patch.yml");
  rmSync(patchFile, { force: true });
  writeFileSync(patchFile, "[]\n");
  await ensureRollbackPluginInstalled(bundledDir);
  await removeRollbackPluginInstalled(bundledDir);
  check("空 profile 关闭后还原 []", readFileSync(patchFile, "utf8").trim() === "[]", JSON.stringify(readFileSync(patchFile, "utf8")));
}

// E. 用户自行安装(无版本标记、非 file: 依赖)→ 关闭设置不误删
{
  const userDir = join(profile, "node_modules", "dsh-git-rollback");
  mkdirSync(join(userDir, "lib"), { recursive: true });
  writeFileSync(join(userDir, "package.json"), JSON.stringify({ name: "dsh-git-rollback", version: "1.0.0" }));
  writeFileSync(join(userDir, "lib", "index.js"), "module.exports = {};\n");
  const patchFile = join(profile, "cordis.patch.yml");
  writeFileSync(patchFile, "- insert:\n    - id: git-rollback\n      name: dsh-git-rollback\n      config:\n        enabled: true\n        gitBin: git\n        commitPrefix: \"dsh-checkpoint\"\n        refPrefix: \"refs/dsh\"\n");
  const r = await removeRollbackPluginInstalled(bundledDir);
  check("用户自装版本不被移除", r.removed === false && existsSync(join(userDir, "package.json")), JSON.stringify(r));
  check("用户自装装载块不被移除", readFileSync(patchFile, "utf8").includes("name: dsh-git-rollback"));
  rmSync(userDir, { recursive: true, force: true });
}

// ── 2. webview 界面门控 ─────────────────────────────────────────────────────
const bundle = readFileSync("dist/webview/ui.js", "utf8");

function boot({ rollbackEnabled = false } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="app"></div></body></html>', {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    url: "https://localhost/",
  });
  const { window } = dom;
  const sent = [];
  window.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => undefined });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
  window.cancelAnimationFrame = (id) => clearTimeout(id);
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  window.eval(bundle);
  const events = [
    { event: { type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } } },
    { event: { type: "turn/end", seq: 1, time: 2000, data: { turn: 1 } } },
    { event: { type: "turn/start", seq: 2, time: 3000, data: { turn: 2 } } },
    { event: { type: "assistant/message", seq: 3, time: 3900, data: { turn: 2, step: 1, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hello" }] } } } },
    { event: { type: "turn/end", seq: 4, time: 4000, data: { turn: 2 } } },
  ];
  const dispatch = (data) => window.dispatchEvent(new window.MessageEvent("message", { data }));
  dispatch({
    kind: "init",
    lang: "zh-cn",
    sessions: [{ sessionId: "s", title: "t", running: false, blank: false, updatedAt: Date.now() }],
    current: "s",
    running: false,
    events,
    rollbackEnabled,
  });
  return { window, document: window.document, dispatch, sent };
}

const branchMenuItems = (document, window) => {
  const btn = [...document.querySelectorAll(".msg-action-btn")].find((b) => b.title === "分支 / 回退");
  btn?.click();
  return [...document.querySelectorAll(".anchored-popover .plus-menu-item .menu-item-label")].map((e) => e.textContent);
};
const slashItems = (document, window, query = "/") => {
  const input = document.querySelector("textarea.input");
  input.value = query;
  input.setSelectionRange(query.length, query.length);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  return [...document.querySelectorAll(".slash-menu .mention-item-name")].map((e) => e.textContent);
};

{
  const { document, window } = boot({ rollbackEnabled: false });
  check("默认关闭时不显示回合分隔线", document.querySelectorAll(".fork-divider").length === 0);
  const items = branchMenuItems(document, window);
  check("默认关闭时分支菜单无回退项", !items.some((x) => /撤销本回合|检查点/.test(x)) && items.includes("从此处新建分支"), JSON.stringify(items));
  const slash = ["/roll", "/re", "/check"].flatMap((q) => slashItems(document, window, q));
  check("默认关闭时斜杠提示无回退命令", !slash.some((x) => /^\/(rollback|redo|checkpoints)$/.test(x)), JSON.stringify(slash));
}

{
  const { document, window } = boot({ rollbackEnabled: true });
  check("开启时显示回合分隔线", document.querySelectorAll(".fork-divider").length === 1);
  const items = branchMenuItems(document, window);
  check("开启时分支菜单显示回退项", items.includes("撤销本回合文件改动") && items.includes("查看检查点") && items.includes("撤销本回合改动并新建分支"), JSON.stringify(items));
  const slash = ["/roll", "/re", "/check"].flatMap((q) => slashItems(document, window, q));
  check("开启时斜杠提示包含回退命令", ["/rollback", "/redo", "/checkpoints"].every((x) => slash.includes(x)), JSON.stringify(slash));
}

{
  const { document, window, dispatch } = boot({ rollbackEnabled: true });
  check("开启状态下已有分隔线", document.querySelectorAll(".fork-divider").length === 1);
  dispatch({ kind: "rollbackSetting", enabled: false });
  check("设置关闭后分隔线立即移除", document.querySelectorAll(".fork-divider").length === 0);
  const items = branchMenuItems(document, window);
  check("设置关闭后分支菜单只剩新建分支", items.length === 1 && items[0] === "从此处新建分支", JSON.stringify(items));
  const slash = ["/roll", "/re", "/check"].flatMap((q) => slashItems(document, window, q));
  check("设置关闭后斜杠提示立即隐藏回退命令", !slash.some((x) => /^\/(rollback|redo|checkpoints)$/.test(x)), JSON.stringify(slash));
  dispatch({ kind: "rollbackSetting", enabled: true });
  const items2 = branchMenuItems(document, window);
  check("设置重新开启后分支菜单恢复回退项", items2.includes("撤销本回合文件改动"), JSON.stringify(items2));
}

rmSync(root, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (failed.length) console.log("失败:", failed.map((f) => f.name).join("; "));
process.exit(failed.length ? 1 : 0);
