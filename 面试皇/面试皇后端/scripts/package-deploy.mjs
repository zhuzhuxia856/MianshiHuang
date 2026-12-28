import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const backendRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const defaultOutput = join(dirname(backendRoot), `面试皇后端-部署包-${stamp}.tar.gz`);
const requestedOutput = resolve(process.argv[2] ?? defaultOutput);
const outputParent = realpathSync(dirname(requestedOutput));
const output = join(outputParent, basename(requestedOutput));
const insideBackend = relative(backendRoot, output);

if (!insideBackend || (!insideBackend.startsWith(`..${sep}`) && !isAbsolute(insideBackend))) {
  throw new Error('部署包必须保存在面试皇后端目录之外');
}
if (existsSync(output)) throw new Error(`部署包已存在：${output}`);

const files = [
  '.dockerignore', '.env.example', '.gitignore', 'Dockerfile', 'README.md', '邮箱登录-部署与测试.md',
  'compose.yaml', 'compose.production.yaml', 'package.json', 'package-lock.json', 'tsconfig.json',
  'vite.config.ts', 'vitest.config.ts', 'admin', 'deploy', 'legacy-gateway',
  'scripts', 'src'
];
for (const file of files) {
  if (!existsSync(join(backendRoot, file))) throw new Error(`缺少部署文件：${file}`);
}

const result = spawnSync('tar', ['-czf', output, '-C', backendRoot, ...files], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`打包失败：tar 退出码 ${result.status}`);
console.log(`部署包已生成：${output} (${statSync(output).size} 字节)`);
