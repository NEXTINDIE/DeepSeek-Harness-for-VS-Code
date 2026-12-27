// 发布 0.13.74:适配 DSH 0.4.0-rc.1;Git 回退插件改为设置开启后才安装启用(默认关闭)。
import { readFileSync, writeFileSync } from "node:fs";
const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const PREV = "0.13.73";

const EN = `## 0.13.74
- **DSH 0.4.0-rc.1 compatibility.** The extension now reads session and subagent history from \`session/events\` (replacing the removed \`session/page\`), the model catalog from \`models/catalog\` (replacing \`session/modelCatalog\`), and session content search from the streaming \`session/searchStream\` (collecting \`matches\` frames until \`done\`; \`available:false\` reports search unavailable and the UI falls back to local title matching). On older hosts (0.2.2-rc.3 and earlier) each new endpoint falls back automatically to the previous one. Verified live against 0.4.0-rc.1: ping, session create/list, history, catalog mapping, search stream, projections, AgentTeam toggle and command listing; the new optional 0.4 features (auxiliary model configuration, connectors/MCP, multi-directory workspaces, Forge review/worktrees, Office preview, etc.) are not wired into the extension UI and are skipped when not composed. DSH 0.4.0-rc.1 requires Node \`^24.22.3 || >=26.13.1\` for the server.
- **Git rollback is now opt-in and off by default.** \`dsh.installRollbackPlugin\` defaults to \`false\`: the extension no longer installs the bundled \`dsh-git-rollback\` plugin unless the user enables the setting. While off, rollback buttons, branch-menu rollback entries, turn dividers and the \`/rollback\` \`/redo\` \`/checkpoints\` slash completions are hidden; a previously extension-managed install (version-marked copies, our \`cordis.patch.yml\` load block and the \`file:\` dependency) is removed on activation or when the setting is turned off, and the extension offers a DSH server restart. A plugin installed manually is left untouched. Turning the setting on installs/enables it and offers the same restart; the webview updates immediately. The new disabled notice is localized in all 14 host l10n bundles and the setting description in all 13 package NLS files.
- **Verified**: new protocol suite 19/19 (including gateway-prefixed missing-endpoint fallbacks), rollback opt-in suite 27/27, live 0.4.0-rc.1 probe, live 0.4.0-rc.1 rollback plugin load 11/11 and disable/unload 6/6, old-host 0.2.2-rc.3 fallback probe, plus automation 21/21, automation i18n 12/12, per-session model 7/7, continuation 6/6, AgentTeam 19/19, \`tsc --noEmit\`, production build.`;

const ZH = `- **兼容 DSH 0.4.0-rc.1**:会话与子代理历史改走 \`session/events\`(取代已移除的 \`session/page\`),模型目录改走 \`models/catalog\`(取代 \`session/modelCatalog\`),会话内容搜索改走流式 \`session/searchStream\`(收集所有 \`matches\` 帧直到 \`done\`;\`available:false\` 时报告搜索不可用,界面回退本地标题匹配)。老宿主(0.2.2-rc.3 及更早)上新端点不可用时自动回退旧端点。已在真实 0.4.0-rc.1 服务器验证 ping、会话创建/列表、历史、目录映射、搜索流、投影、AgentTeam 开关与命令列表;0.4 新增的可选功能(辅助模型配置、连接器/MCP、多本地目录工作区、Forge 审阅/工作树、Office 预览等)尚未接入扩展 UI,部署未组合时跳过。DSH 0.4.0-rc.1 服务端要求 Node \`^24.22.3 || >=26.13.1\`。
- **Git 回退改为可选、默认关闭**:\`dsh.installRollbackPlugin\` 默认 \`false\`,用户开启设置后扩展才会安装并启用随包的 \`dsh-git-rollback\` 插件。关闭时回退按钮、分支菜单回退项、回合分隔线以及 \`/rollback\` \`/redo\` \`/checkpoints\` 斜杠提示全部隐藏;此前由本扩展托管安装的副本(带版本标记)、写入的 \`cordis.patch.yml\` 装载块与 \`file:\` 依赖会在激活或关闭设置时被移除,并提示重启 DSH 服务器。用户自行安装的插件不会被改动。开启设置会安装/启用插件并提示重启;界面状态即时同步。新增的停用提示已本地化到全部 14 个宿主 l10n 包,设置说明已更新到全部 13 个 package NLS 文件。
- **验证**:新增协议回归 19/19(含带 \`gateway/\` 前缀的端点缺失回退)、回退可选回归 27/27、真实 0.4.0-rc.1 服务器探测、真实 0.4.0-rc.1 回退插件加载 11/11 与关闭卸载 6/6、老宿主 0.2.2-rc.3 回退探测,以及自动化 21/21、自动化本地化 12/12、每会话模型 7/7、继续生成 6/6、AgentTeam 19/19、\`tsc --noEmit\` 与生产构建通过。`;

const pkgPath = `${root}package.json`;
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const [a, b, c] = pkg.version.split(".").map(Number);
const version = `${a}.${b}.${c + 1}`;
pkg.version = version;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
let readme = readFileSync(`${root}README.md`, "utf8");
readme = readme.split(`Latest: ${PREV}`).join(`Latest: ${version}`).split(`最新版本:${PREV}`).join(`最新版本:${version}`);
writeFileSync(`${root}README.md`, readme, "utf8");
for (const f of ["CHANGELOG.md", ".dsh/agent/extension-changelog.md"]) {
  const path = `${root}${f}`;
  const s = readFileSync(path, "utf8");
  const marker = f === "CHANGELOG.md" ? "# Changelog\n\n" : "# dsh-vscode Changelog";
  const i = s.indexOf(marker);
  writeFileSync(path, `${s.slice(0, i + marker.length)}\n${EN.trim()}\n${ZH.trim()}\n\n${s.slice(i + marker.length)}`, "utf8");
  console.log(`${f}: entry added`);
}
console.log(`released v${version}`);
