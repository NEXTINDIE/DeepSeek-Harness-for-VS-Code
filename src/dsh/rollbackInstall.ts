import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * 回合级 Git 回退服务端插件的自动安装器。
 *
 * 快照与回退执行由 DSH 服务端插件 `dsh-git-rollback` 承担(命令 /rollback /redo /checkpoints)。
 * 该功能为可选项(设置 `dsh.installRollbackPlugin` 默认关闭)。扩展把编译好的插件打进
 * vsix 的 `resources/dsh-git-rollback/`;只有用户显式开启设置后,激活时才安装进插件
 * 运行所需的两个解析面:
 *   1. `<dshHome>/profiles/web/node_modules/dsh-git-rollback` —— DSH 前端模块系统
 *      (clientModules)用 `createRequire(ctx.baseUrl)` 从这里解析包的 `dsh.client`
 *      声明与 `exports["./client"]`,用于网页端回合分隔线 UI 的 bundle 分发;
 *   2. `<dshHome 同级>/.dsh-vscode/server/node_modules/dsh-git-rollback`(扩展部署的
 *      DSH 服务器,存在时)与 `~` 根级 `node_modules` —— DSH host loader 对裸包名的
 *      import 从服务器部署目录向上解析 node_modules;插件必须落在该解析链上才会被
 *      真正加载(仅落在 profiles/web 会让插件列表显示"已启用"但 host 从未激活)。
 * 两个面都带 `.dsh-version` 版本标记,幂等增量更新。
 * 另在 cordis.patch.yml 追加插件装载行(已存在则跳过),并在 profile package.json
 * 写入 file: 依赖(便于日后 pnpm 规范化安装)。
 * 安装不影响服务器运行;新行在服务器下次启动时生效(扩展连接后检测并提示重启)。
 * 关闭设置时调用 removeRollbackPluginInstalled():删除带版本标记的托管副本、移除
 * 本扩展写入的装载块与 file: 依赖,并提示重启使插件卸载。用户自行安装的版本不动。
 */

const PROFILE = "web";
const PLUGIN_NAME = "dsh-git-rollback";
const VERSION_FILE = ".dsh-version";

function rollbackPatchBlock(): string {
  return (
    `- insert:\n` +
    `    - id: git-rollback\n` +
    `      name: ${PLUGIN_NAME}\n` +
    `      config:\n` +
    `        enabled: true\n` +
    `        gitBin: git\n` +
    `        commitPrefix: "dsh-checkpoint"\n` +
    `        refPrefix: "refs/dsh"\n`
  );
}

/**
 * 移除 cordis.patch.yml 中包含 git-rollback 装载项的顶层 insert 块(保留用户其它 patch 条目)。
 * 不要求 config 内容与安装时完全一致,用户改过 gitBin/commitPrefix 也能正确卸载,
 * 避免删除文件后装载行仍指向缺失插件导致下次启动失败。
 */
function removeRollbackPatchBlocks(content: string): string {
  const lines = content.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (/^- insert:\s*$/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && (lines[j] === "" || /^[ \t]/.test(lines[j]))) j++;
      const block = lines.slice(i, j).join("\n");
      if (/id:\s*git-rollback\b/.test(block) && /name:\s*dsh-git-rollback\b/.test(block)) {
        i = j;
        continue;
      }
      out.push(...lines.slice(i, j));
      i = j;
      continue;
    }
    out.push(lines[i]);
    i++;
  }
  return out.join("\n");
}

export interface InstallResult {
  /** 插件文件是否已就位(本次或之前)。 */
  installed: boolean;
  /** 本次是否发生了写入(新增/升级)。 */
  changed: boolean;
  reason?: string;
}

export interface RemoveResult {
  /** 是否存在并移除了扩展托管的安装。 */
  removed: boolean;
  /** 本次是否发生了写入(移除配置/文件/依赖)。 */
  changed: boolean;
  reason?: string;
}

/** DSH 主目录:优先 DSH_HOME 环境变量,否则 ~/.dsh。 */
export function dshHome(): string {
  const env = process.env.DSH_HOME?.trim();
  if (env) return env;
  return join(homedir(), ".dsh");
}

function readJson(file: string): unknown {
  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(text);
}

function readVersion(dir: string): string {
  try {
    const pkg = readJson(join(dir, "package.json")) as { version?: string };
    return String(pkg.version ?? "").trim();
  } catch {
    return "";
  }
}

/** 把插件包安装进一个 node_modules 目录(幂等;版本一致则跳过)。返回是否写入。 */
function installInto(nodeModulesDir: string, bundledDir: string): { installed: boolean; changed: boolean; reason?: string } {
  const targetDir = join(nodeModulesDir, PLUGIN_NAME);
  try {
    const bundledVersion = readVersion(bundledDir);
    const installedVersion = existsSync(join(targetDir, VERSION_FILE))
      ? readFileSync(join(targetDir, VERSION_FILE), "utf8").trim()
      : "";
    if (bundledVersion && installedVersion === bundledVersion) {
      return { installed: true, changed: false };
    }
    // 先清旧目录,避免残留旧文件(如上一版没有的 client.js)
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(join(targetDir, "lib"), { recursive: true });
    for (const file of readdirSync(join(bundledDir, "lib"))) {
      copyFileSync(join(bundledDir, "lib", file), join(targetDir, "lib", file));
    }
    copyFileSync(join(bundledDir, "package.json"), join(targetDir, "package.json"));
    // 0.2.2 起插件管理器读取 icon.svg 与 locale/*.json 做富文本详情/本地化标题;
    // 只复制 lib 会让已安装插件显示「Plugin metadata ... icon.svg ENOENT」。
    if (existsSync(join(bundledDir, "icon.svg"))) copyFileSync(join(bundledDir, "icon.svg"), join(targetDir, "icon.svg"));
    if (existsSync(join(bundledDir, "locale"))) cpSync(join(bundledDir, "locale"), join(targetDir, "locale"), { recursive: true });
    writeFileSync(join(targetDir, VERSION_FILE), bundledVersion || "0");
    return { installed: true, changed: true };
  } catch (error) {
    return { installed: false, changed: false, reason: String(error) };
  }
}

/** 把编译好的插件装进用户的 DSH(幂等;失败不抛出,返回 reason)。 */
export async function ensureRollbackPluginInstalled(bundledDir: string): Promise<InstallResult> {
  try {
    const profileDir = join(dshHome(), "profiles", PROFILE);
    // profile 尚未初始化(dsh web 还没跑过):等服务器启动创建后再装,调用方会在服务器上线后重试
    if (!existsSync(join(profileDir, "cordis.patch.yml"))) {
      return { installed: false, changed: false, reason: "profile-missing" };
    }

    // 两个解析面都安装:
    // 1) profile node_modules —— clientModules(createRequire(ctx.baseUrl))解析 dsh.client 声明
    // 2) 服务器部署 node_modules + 用户根级 node_modules —— host loader 对裸包名的 import 解析链
    const targets = [join(profileDir, "node_modules")];
    const serverModules = join(homedir(), ".dsh-vscode", "server", "node_modules");
    if (existsSync(serverModules)) targets.push(serverModules);
    const userRootModules = join(homedir(), "node_modules");
    if (existsSync(userRootModules)) targets.push(userRootModules);

    const results = targets.map((dir) => installInto(dir, bundledDir));
    const installed = results.some((r) => r.installed);
    const changed = results.some((r) => r.changed);
    const reasons = results.map((r) => r.reason).filter((r) => r !== undefined);
    if (!installed && reasons.length > 0) return { installed: false, changed: false, reason: reasons.join("; ") };

    // cordis.patch.yml 追加插件装载行(顶部注释 + 末尾 `[]` 的默认形态要原地替换)
    const patchFile = join(profileDir, "cordis.patch.yml");
    const patchContent = readFileSync(patchFile, "utf8");
    if (!patchContent.includes(PLUGIN_NAME)) {
      const block = rollbackPatchBlock();
      const trimmedEnd = patchContent.trimEnd();
      if (trimmedEnd.endsWith("[]")) {
        writeFileSync(patchFile, trimmedEnd.slice(0, trimmedEnd.lastIndexOf("[]")) + block);
      } else {
        writeFileSync(patchFile, trimmedEnd + "\n" + block);
      }
    }

    // profile package.json 依赖(file: 指向扩展内置资源,日后 pnpm install 可规范化)
    const manifestFile = join(profileDir, "package.json");
    if (existsSync(manifestFile)) {
      try {
        const manifest = readJson(manifestFile) as { dependencies?: Record<string, string> };
        if (!manifest.dependencies?.[PLUGIN_NAME]) {
          manifest.dependencies = {
            ...(manifest.dependencies ?? {}),
            [PLUGIN_NAME]: `file:${bundledDir.replace(/\\/g, "/")}`,
          };
          writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
        }
      } catch {
        // profile package.json 损坏时跳过依赖写入,不影响核心安装
      }
    }
    return { installed: true, changed };
  } catch (error) {
    console.error("[dsh] rollback plugin install failed:", error);
    return { installed: false, changed: false, reason: String(error) };
  }
}

/**
 * 停用并移除由本扩展托管的 Git 回退插件(把设置改为关闭时调用)。
 * 只删除带 `.dsh-version` 标记的 node_modules 副本、我们写入的 cordis patch 块
 * 和本扩展写入的 file: 依赖;用户通过 `dsh plugin add` 自己装的版本不会被误删。
 */
export async function removeRollbackPluginInstalled(bundledDir?: string): Promise<RemoveResult> {
  try {
    const profileDir = join(dshHome(), "profiles", PROFILE);
    if (!existsSync(join(profileDir, "cordis.patch.yml"))) {
      return { removed: false, changed: false, reason: "profile-missing" };
    }

    let changed = false;
    let removed = false;

    const targets = [join(profileDir, "node_modules")];
    const serverModules = join(homedir(), ".dsh-vscode", "server", "node_modules");
    if (existsSync(serverModules)) targets.push(serverModules);
    const userRootModules = join(homedir(), "node_modules");
    if (existsSync(userRootModules)) targets.push(userRootModules);
    for (const dir of targets) {
      const targetDir = join(dir, PLUGIN_NAME);
      if (!existsSync(join(targetDir, VERSION_FILE))) continue; // 非本扩展安装:保留
      rmSync(targetDir, { recursive: true, force: true });
      changed = true;
      removed = true;
    }

    const manifestFile = join(profileDir, "package.json");
    let oursDependency = false;
    if (existsSync(manifestFile)) {
      try {
        const manifest = readJson(manifestFile) as { dependencies?: Record<string, string> };
        const value = manifest.dependencies?.[PLUGIN_NAME];
        oursDependency =
          typeof value === "string" &&
          value.startsWith("file:") &&
          ((bundledDir !== undefined && value.includes(bundledDir.replace(/\\/g, "/"))) ||
            /[\\/]resources[\\/]dsh-git-rollback/.test(value) ||
            value.includes(".dsh-vscode"));
        if (oursDependency && manifest.dependencies) {
          delete manifest.dependencies[PLUGIN_NAME];
          writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
          changed = true;
          removed = true;
        }
      } catch {
        // 清单损坏时跳过
      }
    }

    // 只在确实是本扩展托管安装(有版本标记副本,或依赖仍指向扩展内置资源)时才移除装载块;
    // 用户自己 dsh plugin add 装的版本没有这些标记,应保持原样。
    if (removed || oursDependency) {
      const patchFile = join(profileDir, "cordis.patch.yml");
      const patchContent = readFileSync(patchFile, "utf8");
      const cleaned = removeRollbackPatchBlocks(patchContent);
      if (cleaned !== patchContent) {
        const trimmed = cleaned.replace(/\r\n/g, "\n").trimEnd();
        const hasEntry = trimmed.split("\n").some((line) => /^\s*-\s/.test(line));
        writeFileSync(patchFile, hasEntry ? `${trimmed}\n` : trimmed ? `${trimmed}\n[]\n` : "[]\n");
        changed = true;
        removed = true;
      }
    }
    return { removed, changed };
  } catch (error) {
    console.error("[dsh] rollback plugin removal failed:", error);
    return { removed: false, changed: false, reason: String(error) };
  }
}
