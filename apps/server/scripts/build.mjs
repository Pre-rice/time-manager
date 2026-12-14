import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const serverRoot = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

// 共享包直接导出 TypeScript，必须随入口编译；第三方依赖留给 Node 正常加载。
const external = Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })
  .filter(([, version]) => !version.startsWith('workspace:'))
  .map(([name]) => name)

await build({
  absWorkingDir: serverRoot,
  entryPoints: process.argv.includes('--vercel')
    ? { vercel: 'api/index.ts' }
    : {
        index: 'src/serve.ts',
        runner: 'scripts/agent-runner.ts',
        'create-user': 'scripts/create-user.ts',
      },
  outdir: 'dist',
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  external,
  sourcemap: true,
  logLevel: 'info',
})
