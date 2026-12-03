import { createHash } from 'node:crypto'
import { readFile, readdir, mkdir, writeFile, access } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ManagedKaiwuRuntime, runtimeInternals, venvPythonPath } from './runtime-manager.js'
import { IsingSolverError } from './errors.js'

const MCP_SOURCE = fileURLToPath(new URL('../mcp/kaiwu-license-mcp/', import.meta.url))

/** Provision Kaiwu License MCP and connect it through DSH's MCP client. */
export class KaiwuLicenseMcp {
  constructor(ctx, runtime = new ManagedKaiwuRuntime(ctx)) {
    this.ctx = ctx
    this.runtime = runtime
    this.root = join(this.runtime.root, 'license-mcp')
    this.venvDir = join(this.root, 'venv')
    this.fiber = undefined
  }

  async prepare(signal, onProgress) {
    if (this.fiber?.state === 2) return this.info()
    onProgress?.('检查授权服务运行环境')
    await mkdir(this.root, { recursive: true })
    const modules = (await readdir(join(MCP_SOURCE, 'kaiwu_license_mcp'))).filter(name => name.endsWith('.py')).sort()
    const files = ['pyproject.toml', 'run_server.py', ...modules.map(name => `kaiwu_license_mcp/${name}`)]
    const source = await Promise.all(files.map(file => readFile(join(MCP_SOURCE, file))))
    const fingerprint = createHash('sha256').update(Buffer.concat(source)).digest('hex')
    const metadataPath = join(this.root, 'runtime.json')
    let metadata
    try {
      metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    let python = metadata && venvPythonPath(this.venvDir, process.platform, metadata.manager)
    let exists = false
    if (python) {
      try { await access(python); exists = true } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    if (!exists || metadata.fingerprint !== fingerprint) {
      onProgress?.('检查 uv / conda 环境管理器')
      const manager = await this.runtime.selectManager(signal, onProgress)
      const env = runtimeInternals.runtimeEnv(this.runtime.root)
      if (!exists) {
        onProgress?.(`下载并创建 Python ${runtimeInternals.PYTHON_VERSION} 环境（${manager.kind}）`)
        python = venvPythonPath(this.venvDir, process.platform, manager.kind)
        const argv = manager.kind === 'uv'
          ? [manager.executable, 'venv', '--python', runtimeInternals.PYTHON_VERSION, this.venvDir]
          : [manager.executable, 'create', '--yes', '--no-default-packages', '--prefix', this.venvDir, `python=${runtimeInternals.PYTHON_VERSION}`, 'pip']
        await this.runtime.runChecked(argv, { env, signal, onProgress, code: 'MCP_ENVIRONMENT_FAILED' })
      }
      onProgress?.('安装 Kaiwu 授权 MCP 及依赖')
      const install = manager.kind === 'uv'
        ? [manager.executable, 'pip', 'install', '--python', python, '--reinstall-package', 'kaiwu-license-mcp', MCP_SOURCE]
        : [python, '-m', 'pip', 'install', '--disable-pip-version-check', MCP_SOURCE]
      await this.runtime.runChecked(install, { env, signal, onProgress, code: 'MCP_INSTALL_FAILED' })
      await writeFile(metadataPath, JSON.stringify({ fingerprint, manager: exists ? metadata.manager : manager.kind }), 'utf8')
    }
    signal?.throwIfAborted()
    onProgress?.('连接 Kaiwu 授权 MCP')
    const bridge = await import('@deepseek-ai/dsh-mcp-client')
    const fiber = this.ctx.plugin(bridge, {
      serverName: 'kaiwu', transport: 'stdio', command: python,
      args: ['-m', 'kaiwu_license_mcp.server'], cwd: this.root,
      env: {
        PYTHONUTF8: '1',
        UV_PYTHON_INSTALL_DIR: join(this.runtime.root, 'python'),
        UV_CACHE_DIR: join(this.runtime.root, 'uv-cache'),
        KAIWU_SDK_PACKAGE: this.runtime.kaiwuSpec,
        KAIWU_EXTRA_ENVS: [process.env.KAIWU_EXTRA_ENVS, this.runtime.venvDir, this.info().default_environment].filter(Boolean).join(delimiter),
      },
      toolCallTimeoutMs: 600_000, startupTimeoutMs: 30_000, failOnStartupError: true,
    })
    this.fiber = fiber
    const abort = () => { void fiber.dispose() }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await fiber.inertia
      signal?.throwIfAborted()
      if (fiber.state !== 2) throw new IsingSolverError('MCP_CONNECTION_FAILED', '授权 MCP 连接失败，请检查 DSH 插件日志后重试。')
    } catch (error) {
      await fiber.dispose()
      this.fiber = undefined
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    onProgress?.('授权 MCP 已就绪，请检查或选择 Kaiwu 环境')
    return this.info()
  }

  info() {
    return { mcp_ready: true, server_name: 'kaiwu', default_environment: this.runtime.explicitPython ?? join(this.runtime.root, 'environments', 'kaiwu') }
  }
}
