// Metro 打包配置 —— **这一份是 P1-D 必须有的，不是可选优化**。
//
// ## 为什么必须自定义 resolver
//
// 本项目的源码（四端 + packages/shared）全部用 **`./x.js` 形式的相对导入**，
// 因为 TypeScript 的 `moduleResolution: bundler` + ESM 输出要求「导入路径写编译后的
// 文件名」。`tsc` 与 Vite 都按这个规则解析到 `./x.ts`。
//
// **Metro 默认不做这个映射。** 它拿到 `./src/theme/useTheme.js` 就只找真的
// `.js` 文件，找不到直接报：
//
//   Unable to resolve module ./src/theme/useTheme.js
//
// 这正是第一次 `npx expo export` 实测到的失败。所以下面给 Metro 补上
// 「`.js` 找不到时回退到 `.ts` / `.tsx`」这一步。
//
// ## 为什么只对**相对路径**回落，不对包名做
// 包（如 `@tm/shared/time`）的解析交给 `exports` 字段处理，
// 那是另一套语义（package exports）。混在一起会让「包名写 `.js`」这种错误
// 也被静默修好，反而掩盖问题。相对路径的回落是明确、有限的。
//
// ## 顺带要处理的第二件事：workspace 软链
// `@tm/shared` 通过 pnpm 软链到 `packages/shared`。Metro 默认只看项目目录，
// 必须把 monorepo 根加进 `watchFolders`，否则改 shared 的代码不会触发重新打包
// （而且 `packages/shared/src/**` 的类型文件也可能解析不到）。

const { getDefaultConfig } = require('expo/metro-config')
const path = require('node:path')
const fs = require('node:fs')

const projectRoot = __dirname
// monorepo 根：apps/mobile → apps → 根
const workspaceRoot = path.resolve(projectRoot, '..', '..')

const config = getDefaultConfig(projectRoot)

// ① 让 Metro 能看见 packages/shared 与根 node_modules
config.watchFolders = [workspaceRoot]
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
]

/**
 * ② pnpm 的虚拟存储**可能不在工作区里** —— 在就必须加进 watchFolders。
 *
 * `pnpm-workspace.yaml` 把 `virtualStoreDir` 指到了盘根（`D:\.pnpm-vstore\p1`），
 * 那是为了解决 Windows 的 260 字符路径限制（见 `docs/PROGRESS.md`「Android 终于编出 APK」）。
 * 代价是依赖的真实文件跑到了工作区**外**，而 **Metro 只肯读 watchFolders 范围内的文件**，
 * 于是 `index.ts` 的 `import 'expo'` 直接报：
 *
 *   Unable to resolve "expo" from "apps\mobile\index.ts"
 *
 * 位置**不写死** —— 写死会和 `pnpm-workspace.yaml` 漂移。
 * 从任一软链反推即可：pnpm 的布局固定为
 * `<虚拟存储>/<包名>@<版本>/node_modules/<包名>`，所以真实路径**往上三级**就是虚拟存储根。
 * 默认布局下（虚拟存储就在 `node_modules/.pnpm`）反推出来落在工作区内，push 是幂等的。
 */
const virtualStoreDir = (() => {
  try {
    const real = fs.realpathSync(path.resolve(projectRoot, 'node_modules', 'expo'))
    return path.resolve(real, '..', '..', '..')
  } catch {
    /* 解析不了（例如还没 install）就不加 —— 让默认解析去报错，不在这里兜底 */
    return null
  }
})()

if (virtualStoreDir && !config.watchFolders.includes(virtualStoreDir)) {
  config.watchFolders.push(virtualStoreDir)
}

/** 依次尝试的候选扩展名。顺序与 TypeScript 的解析顺序一致 */
const FALLBACK_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.jsx']

const defaultResolveRequest = config.resolver.resolveRequest

config.resolver.resolveRequest = (context, moduleName, platform) => {
  /**
   * 只处理「相对路径且以 `.js` 结尾」的导入。
   *
   * `moduleName` 形如 `./theme/useTheme.js` / `../data/hooks.js`。
   * 绝对路径与包名一律走默认解析。
   */
  if (moduleName.startsWith('.') && moduleName.endsWith('.js')) {
    const base = path.resolve(path.dirname(context.originModulePath), moduleName)
    const withoutExt = base.slice(0, -'.js'.length)

    for (const ext of FALLBACK_EXTENSIONS) {
      const candidate = withoutExt + ext
      if (fs.existsSync(candidate)) {
        // 递归调用默认解析，但目标改成真实存在的 .ts/.tsx
        const rewritten = `./${path.relative(path.dirname(context.originModulePath), candidate)}`
        return (defaultResolveRequest ?? context.resolveRequest)(context, rewritten, platform)
      }
    }

    /**
     * 一个都不存在 → **不在这一层兜底成「随便找找」**，交给默认解析去报错。
     * 静默返回一个别的东西会让「导入写错了」变成运行时的怪现象。
     */
    if (fs.existsSync(base)) {
      return (defaultResolveRequest ?? context.resolveRequest)(context, moduleName, platform)
    }
  }

  return (defaultResolveRequest ?? context.resolveRequest)(context, moduleName, platform)
}

module.exports = config
