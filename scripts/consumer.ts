import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { runServer } from 'verdaccio'
import { testCli } from './test-cli.ts'

// Windows TEMP can use an 8.3 alias while Vite serves the client from the long path.
const cwd = await mkdtemp(join(await realpath(tmpdir()), 'liva-consumer-'))
const write = (name: string, data: string) => writeFile(join(cwd, name), data)
const run = async (command: string, ...args: string[]) => {
  const result = await promisify(execFile)(command, args, {
    cwd,
    shell: process.platform === 'win32' && !command.endsWith('.exe'),
    env: { ...process.env, npm_config_userconfig: join(cwd, '.npmrc') },
  })
  console.log(result.stdout)
}
const config = join(cwd, 'verdaccio.yaml')
await write(
  'verdaccio.yaml',
  JSON.stringify({
    storage: './storage',
    web: { enable: false },
    uplinks: {},
    packages: { '@liva-ui/*': { access: '$all', publish: '$all' } },
    log: { type: 'stdout', format: 'pretty', level: 'error' },
  }),
)
const registry = await runServer(config)
try {
  registry.listen(0, '127.0.0.1')
  await once(registry, 'listening')
  const host = '127.0.0.1:' + registry.address().port
  const url = 'http://' + host
  const account = await fetch(url + '/-/user/org.couchdb.user:fixture', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'fixture', password: crypto.randomUUID() }),
  })
  if (!account.ok) {
    throw new Error(await account.text())
  }
  const { token } = await account.json()
  await write(
    '.npmrc',
    '@liva-ui:registry=' +
      url +
      '\n//' +
      host +
      '/:_authToken=' +
      token +
      '\nignore-scripts=true\n',
  )
  for (const archive of await readdir('artifacts')) {
    if (archive.endsWith('.tgz')) {
      await cp(resolve('artifacts', archive), join(cwd, archive))
      await run('npm', 'publish', archive, '--registry=' + url, '--tag=latest', '--ignore-scripts')
    }
  }
  await testCli(cwd)
  await cp('fixtures/consumer', cwd, { recursive: true })
  await cp('fixtures/consumer/vite.config.ts.in', join(cwd, 'vite.config.ts'))
  await cp('packages/bundle-size/fixture/Button.vue', join(cwd, 'Button.vue'))
  await cp('packages/bundle-size/fixture/main.ts', join(cwd, 'main.js'))
  const root = JSON.parse(await readFile('package.json', 'utf8'))
  const manager = process.env.CONSUMER_MANAGER ?? 'npm'
  const vite = process.env.CONSUMER_VITE ?? '8'
  const plus = vite === 'plus'
  await write(
    'package.json',
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: { vue: process.env.CONSUMER_VUE ?? '3', '@liva-ui/vue': 'latest' },
      devDependencies: {
        vite: plus ? 'npm:@voidzero-dev/vite-plus-core@8.4.4000' : vite,
        ...(plus ? { 'vite-plus': root.devDependencies['vite-plus'] } : {}),
        '@vitejs/plugin-vue': '6',
        '@liva-ui/vite': 'latest',
        typescript: '5.9.3',
        '@types/node': '22',
        '@playwright/test': root.devDependencies['@playwright/test'],
      },
    }),
  )
  await write(
    'types.ts',
    "import {createApp} from 'vue'\nimport liva from '@liva-ui/vue'\ncreateApp({}).use(liva)\n",
  )
  if (manager === 'yarn') {
    await write(
      '.yarnrc.yml',
      JSON.stringify({
        nodeLinker: 'node-modules',
        npmPreapprovedPackages: ['@liva-ui/*'],
        enableScripts: false,
        enableImmutableInstalls: false,
        unsafeHttpWhitelist: ['127.0.0.1'],
        npmScopes: { 'liva-ui': { npmRegistryServer: url } },
        enableGlobalCache: false,
      }),
    )
    await run('yarn', 'install', '--mode=skip-build')
  } else {
    await run(manager, 'install', '--ignore-scripts')
  }
  const node = process.env.CONSUMER_NODE ?? process.execPath
  await run(
    node,
    'node_modules/typescript/bin/tsc',
    '--strict',
    '--noEmit',
    '--target',
    'esnext',
    '--module',
    'nodenext',
    'types.ts',
    'vite.config.ts',
    'check.ts',
  )
  await run(node, 'check.ts')
} finally {
  registry.close()
  await rm(cwd, { recursive: true, force: true })
}
