// 发布 0.13.75:模型选择器对齐 DSH 0.4 网页版(目录角标/分组/默认推理等级),权限下拉支持自动审查选项。
import { readFileSync, writeFileSync } from "node:fs";
const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const PREV = "0.13.74";

const EN = `## 0.13.75
- **Model picker aligned with the DSH 0.4 web UI.** The composer model pill now renders the catalog display name, its provider group and the catalog's localized \`badge\` marker (currently the \`1214\` model date badge). It shows the model's effective default reasoning effort instead of a generic "default" label, hides \`Off\` for DeepSeek's own routes unless it is the model's default, and treats a saved selection outside the available catalog as "Select model" instead of inventing a duplicate raw \`provider/model\` row. Changing models clears the previous explicit effort so the host applies the new model's default.
- **Auto review in the permission dropdown.** When the experimental auto-review plugin is active, the composer permission pill shows the localized **Auto review** ("自动审查") option with an \`EXP\` marker and its risk description; selecting it requires confirmation before \`/permission auto\` is sent. Opening the dropdown refreshes the host's process-level permission catalog, so a newly enabled plugin appears without reloading VS Code. Simplified Chinese permission descriptions no longer display raw \`perm.desc.*\` keys. All new UI strings are localized in all 12 webview languages.
- **Verified**: web-parity regression 27/27, automation 21/21, automation i18n 12/12, per-session model 7/7, continuation 6/6, AgentTeam 19/19, DSH 0.4 protocol suite 19/19, \`tsc --noEmit\`, production build.`;

const ZH = `- **模型选择器对齐 DSH 0.4 网页版**：模型胶囊显示目录中的模型名称、提供方分组与本地化的 \`badge\` 角标（当前如 \`1214\` 的模型日期标识）；显示模型实际生效的默认推理等级，不再笼统显示「默认」；DeepSeek 自家路由隐藏 \`Off\`（除非它是该模型默认等级）；已保存的当前选择不在目录中时显示「请选择模型」，不再伪造一条原始 \`provider/model\` 重复项。切换模型会清掉旧等级，由宿主按新模型的默认值解析。
- **权限下拉支持自动审查**：实验性自动审查插件启用后，输入框权限胶囊的下拉中显示本地化的**自动审查**选项、\`EXP\` 标记和风险说明；选择后先弹出确认，确认后才发送 \`/permission auto\`。每次展开权限下拉都会刷新宿主进程级权限目录，因此新启用的插件无需重载 VS Code 即可出现。简体中文权限说明不再显示 \`perm.desc.*\` 原始键名。新增文案已覆盖全部 12 种界面语言。
- **验证**：网页对齐回归 27/27、自动化 21/21、自动化本地化 12/12、每会话模型 7/7、继续生成 6/6、AgentTeam 19/19、DSH 0.4 协议回归 19/19、\`tsc --noEmit\` 与生产构建通过。`;

const pkgPath = `${root}package.json`;
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const [a, b, c] = pkg.version.split(".").map(Number);
const version = `${a}.${b}.${c + 1}`;
pkg.version = version;
pkg.scripts["test:webparity"] = "node tools/test-model-menu.mjs";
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
