#!/usr/bin/env node
/**
 * 直接从 npm 上游拉取 DeepSeek Harness 运行时到 build/dsh-runtime。
 *
 * ── 为什么不再依赖 dsh-desktop ───────────────────────────────────────────────
 * 历史上 mobile 的运行时来自 dsh-desktop 的 resources/dsh-runtime（461MB /
 * 26496 文件，且必须在 win32 上 npm install 产出）。这带来两个硬伤：
 *   1. GitHub Actions 的 runner 上没有那个仓库，runtime-pack.yml 只能靠作者本机
 *      手动触发、把产物当 artifact 传进来；artifact 30 天过期后 apk-build 必挂；
 *   2. mobile 的版本永远被 desktop 的构建节奏绑住，无法独立跟进上游。
 *
 * 现在改成：mobile 自己按 package.json 的 config.dshVersion 从 npm 拉
 * @deepseek-ai/dsh（只装生产依赖），再由 pack-runtime.mjs 打 Android 补丁并
 * 打包。两仓库彻底解耦，CI 上 Windows runner 全程自包含。
 *
 * 用法：
 *   node scripts/fetch-runtime.mjs                 # 版本取 config.dshVersion
 *   node scripts/fetch-runtime.mjs --version 0.3.0-rc.4
 *   node scripts/fetch-runtime.mjs --force          # 忽略版本一致跳过
 *
 * 环境变量：
 *   DSH_DSH_VERSION   覆盖版本（优先级高于 config.dshVersion，低于 --version）
 *   DSH_NPM_REGISTRY  覆盖 npm registry
 *   DSH_RUNTIME_DIR   覆盖运行时目标目录（默认 build/dsh-runtime）
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = '') {
    const i = process.argv.indexOf(`--${name}`);
    const v = i >= 0 ? process.argv[i + 1] : undefined;
    return v && !v.startsWith('--') ? v : fallback;
}

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const dshVersion =
    arg('version') ||
    process.env.DSH_DSH_VERSION ||
    rootPkg?.config?.dshVersion;
if (!dshVersion) {
    console.error('[fetch-runtime] 缺少 dsh 版本：给 --version，或在 package.json 里设 config.dshVersion');
    process.exit(1);
}

const targetDir = process.env.DSH_RUNTIME_DIR
    ? path.resolve(process.env.DSH_RUNTIME_DIR)
    : path.join(ROOT, 'build', 'dsh-runtime');
const packToolsDir = path.join(ROOT, 'build', 'pack-tools');
const force = process.argv.includes('--force');

// CI（GitHub runner，在美国）直连上游；本机（国内）走镜像。
// 与 dsh-desktop 的 fetch-dsh.mjs 同一策略：runner 走中国代理是绕远路且多一个故障点。
const inCI = process.env.CI === 'true' || process.env.CI === '1';
const registry =
    process.env.DSH_NPM_REGISTRY ||
    (inCI ? 'https://registry.npmjs.org' : 'https://registry.npmmirror.com');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npmBase = [
    'install',
    '--ignore-scripts',
    '--prefer-offline',
    '--no-audit',
    '--no-fund',
    '--loglevel=error',
    '--maxsockets=25',
    `--registry=${registry}`,
];

function run(cmd, args, cwd) {
    const r = spawnSync(cmd, args, {
        cwd,
        stdio: 'inherit',
        shell: process.platform === 'win32',
        env: { ...process.env },
    });
    if (r.status !== 0) {
        console.error(`[fetch-runtime] ${cmd} ${args.join(' ')} 失败（exit=${r.status}）`);
        process.exit(r.status ?? 1);
    }
}

// 1) 拉取 dsh 生产依赖树
fs.mkdirSync(targetDir, { recursive: true });
fs.writeFileSync(
    path.join(targetDir, 'package.json'),
    JSON.stringify(
        {
            name: 'dsh-runtime',
            version: '0.0.0',
            private: true,
            description: 'Vendored DeepSeek Harness runtime (production dependencies only).',
            dependencies: { '@deepseek-ai/dsh': dshVersion },
        },
        null,
        2,
    ) + '\n',
);

const installedMarker = path.join(targetDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
let skipInstall = false;
if (!force && fs.existsSync(installedMarker)) {
    try {
        const cur = JSON.parse(fs.readFileSync(installedMarker, 'utf8'));
        if (cur.version === dshVersion) {
            console.log(`[fetch-runtime] 运行时已存在且版本一致（${dshVersion}），跳过安装。用 --force 强制重装。`);
            skipInstall = true;
        } else {
            console.log(`[fetch-runtime] 版本不一致：现有 ${cur.version} → 目标 ${dshVersion}，开始安装`);
        }
    } catch {
        /* 解析失败则继续安装 */
    }
}
if (!skipInstall) {
    console.log(`[fetch-runtime] 安装 @deepseek-ai/dsh@${dshVersion} → ${path.relative(ROOT, targetDir)}`);
    console.log(`[fetch-runtime] registry = ${registry}`);
    run(npmCmd, ['install', '--omit=dev', ...npmBase.slice(1)], targetDir);
}

const check = JSON.parse(fs.readFileSync(installedMarker, 'utf8'));
console.log(`[fetch-runtime] 运行时就绪：@deepseek-ai/dsh@${check.version}`);

// 2) 单独装一份 tar 供 pack-runtime.mjs 打包用。
//    刻意与运行时树分离：不污染打进 APK 的 node_modules，也不再 require
//    dsh-desktop 的 node_modules/tar。版本与 desktop 锁定一致。
fs.mkdirSync(packToolsDir, { recursive: true });
fs.writeFileSync(
    path.join(packToolsDir, 'package.json'),
    JSON.stringify({ name: 'dsh-pack-tools', version: '0.0.0', private: true, dependencies: { tar: '7.5.22' } }, null, 2) + '\n',
);
const tarMarker = path.join(packToolsDir, 'node_modules', 'tar', 'package.json');
if (force || !fs.existsSync(tarMarker)) {
    console.log('[fetch-runtime] 安装打包工具 tar@7.5.22 → build/pack-tools');
    run(npmCmd, npmBase, packToolsDir);
} else {
    console.log('[fetch-runtime] 打包工具 tar 已就绪，跳过');
}
console.log('[fetch-runtime] 全部完成');
