import { constants as fsConstants } from 'node:fs'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IsingSolverError, errorMessage } from './errors.js'

const UV_VERSION = '0.13.8'
const PYTHON_VERSION = '3.10.22'
const KAIWU_SPEC = 'kaiwu==1.4.3'
const REQUIREMENTS_PATH = fileURLToPath(new URL('../python/requirements.txt', import.meta.url))
const RUNTIME_SCHEMA = 2

function optionalString(value) {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim()
  return text.length > 0 ? text : undefined
}

async function exists(path) {
  try {
    await access(path, fsConstants.F_OK)
    return true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

export function defaultRuntimeRoot(env = process.env) {
  const dshHome = optionalString(env.DSH_HOME) ?? resolve(homedir(), '.dsh')
  return resolve(
    optionalString(env.QBOSON_ISING_RUNTIME_DIR)
      ?? join(dshHome, 'runtimes', 'dsh-qboson-ising-solver'),
  )
}

export function venvPythonPath(venvDir, currentPlatform = platform(), manager = 'uv') {
  return currentPlatform === 'win32'
    ? manager === 'conda' ? join(venvDir, 'python.exe') : join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python')
}

function privateUvCandidates(uvDir, currentPlatform = platform()) {
  const executable = currentPlatform === 'win32' ? 'uv.exe' : 'uv'
  return [join(uvDir, executable), join(uvDir, 'bin', executable)]
}

function macExecutableCandidates(name, home = homedir()) {
  if (name === 'uv') {
    return [join(home, '.local', 'bin', 'uv'), '/opt/homebrew/bin/uv', '/usr/local/bin/uv']
  }
  return [
    ...['miniforge3', 'miniconda3', 'anaconda3'].map((directory) => join(home, directory, 'bin', 'conda')),
    '/opt/anaconda3/bin/conda', '/opt/miniconda3/bin/conda',
  ]
}

function installerUrl(currentPlatform = platform()) {
  const suffix = currentPlatform === 'win32' ? 'install.ps1' : 'install.sh'
  return `https://astral.sh/uv/${UV_VERSION}/${suffix}`
}

function shellCandidates(currentPlatform = platform()) {
  return currentPlatform === 'win32' ? ['pwsh', 'powershell'] : ['sh']
}

function runtimeEnv(root, base = process.env) {
  return {
    ...base,
    UV_PYTHON_INSTALL_DIR: join(root, 'python'),
    UV_CACHE_DIR: join(root, 'uv-cache'),
    UV_NO_MODIFY_PATH: '1',
    UV_NO_PROGRESS: '1',
    PYTHONUTF8: '1',
  }
}

async function collectProcess(handle, onProgress) {
  let stdout = ''
  let stderr = ''
  const pending = { stdout: '', stderr: '' }
  const actions = { Downloading: '正在下载', Downloaded: '下载完成', Collecting: '正在获取', Building: '正在构建', Built: '构建完成' }
  const report = (chunk, stream) => {
    if (!onProgress) return
    const lines = (pending[stream] + chunk).split(/[\r\n]+/)
    pending[stream] = lines.pop()
    for (const line of lines) {
      const text = line.trim()
      if (/^Downloading and Extracting Packages/.test(text)) {
        onProgress('正在下载并解压环境依赖')
        continue
      }
      if (/^Collecting package metadata/.test(text)) {
        onProgress('正在解析环境依赖')
        continue
      }
      const packageMatch = /^(Downloading|Downloaded|Collecting|Building|Built)\s+(?:wheel for )?([\w.-]+)(?=\s|$)/.exec(text)
      if (packageMatch) onProgress(`${actions[packageMatch[1]]}：${packageMatch[2]}`)
      const installed = /^Installed (\d+) packages?\b/.exec(text)
      if (installed) onProgress(`已安装 ${installed[1]} 个依赖`)
    }
  }
  handle.stdout?.setEncoding?.('utf8')
  handle.stderr?.setEncoding?.('utf8')
  handle.stdout?.on?.('data', (chunk) => {
    stdout += chunk
    report(chunk, 'stdout')
  })
  handle.stderr?.on?.('data', (chunk) => {
    stderr += chunk
    report(chunk, 'stderr')
  })
  const outcome = await handle.done
  report('\n', 'stdout')
  report('\n', 'stderr')
  return { outcome, stdout, stderr }
}

/**
 * Managed Python 3.10 runtime for the Kaiwu worker.
 *
 * The runtime is provisioned under $DSH_HOME, contains `kaiwu`, and is
 * addressed directly by the provider when launching the worker.
 */
export class ManagedKaiwuRuntime {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.explicitPython = optionalString(config.pythonExecutable ?? process.env.QBOSON_ISING_PYTHON)
    this.autoSetup = config.autoSetup !== false
    this.kaiwuSpec = optionalString(config.kaiwuSpec ?? process.env.QBOSON_KAIWU_SPEC) ?? KAIWU_SPEC
    this.root = resolve(optionalString(config.runtimeDir) ?? defaultRuntimeRoot())
    this.venvDir = join(this.root, 'venv')
    this.managedPython = venvPythonPath(this.venvDir)
    this.uvDir = join(this.root, 'uv')
    this.bootstrapDir = join(this.root, 'bootstrap')
    this.setupPromise = undefined
  }

  async resolvePython(signal, { autoSetup = this.autoSetup, onProgress } = {}) {
    await mkdir(this.root, { recursive: true })

    if (this.explicitPython) {
      await this.assertCompatiblePython(this.explicitPython, signal, true)
      return this.explicitPython
    }

    if ((await this.inspectEnvironment()).environment_status === 'ready') {
      try {
        await this.assertCompatiblePython(this.managedPython, signal, true)
        return this.managedPython
      } catch {
        signal?.throwIfAborted()
        // A partial or stale runtime is repaired below.
      }
    }

    if (!autoSetup) {
      throw new IsingSolverError(
        'PYTHON_RUNTIME_MISSING',
        'The managed Kaiwu Python 3.10 runtime is not ready and automatic setup is disabled.',
      )
    }

    await this.ensureSetup(signal, onProgress)
    return this.managedPython
  }

  async inspectEnvironment() {
    if (this.explicitPython) {
      return { environment_status: 'ready', python_executable: this.explicitPython }
    }
    const current = await this.runtimeMetadataMatches()
    for (const python of new Set([this.managedPython, venvPythonPath(this.venvDir, platform(), 'conda')])) {
      if (await exists(python)) {
        return { environment_status: current && python === this.managedPython ? 'ready' : 'invalid', python_executable: python }
      }
    }
    return { environment_status: 'missing' }
  }

  async readMetadata() {
    try {
      return JSON.parse(await readFile(join(this.root, 'runtime.json'), 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async runtimeMetadataMatches() {
    const value = await this.readMetadata()
    const matches = value?.schema === RUNTIME_SCHEMA
      && value.python === PYTHON_VERSION
      && value.kaiwu === this.kaiwuSpec
      && value.requirements === await this.requirementsFingerprint()
    if (matches) this.managedPython = venvPythonPath(this.venvDir, platform(), value.manager)
    return matches
  }

  async requirementsFingerprint() {
    return this.kaiwuSpec === KAIWU_SPEC
      ? createHash('sha256').update(await readFile(REQUIREMENTS_PATH)).digest('hex')
      : undefined
  }

  async ensureSetup(signal, onProgress) {
    if (this.setupPromise) return this.setupPromise
    this.setupPromise = this.setup(signal, onProgress).finally(() => {
      this.setupPromise = undefined
    })
    return this.setupPromise
  }

  async setup(signal, onProgress) {
    if (signal?.aborted) throw signal.reason ?? new IsingSolverError('ABORTED', 'Runtime setup aborted')

    await mkdir(this.root, { recursive: true })
    console.error(`[dsh-qboson-ising-solver] Preparing private Python ${PYTHON_VERSION}/Kaiwu runtime...`)

    onProgress?.('选择环境管理器')
    const manager = await this.selectManager(signal, onProgress)
    const env = runtimeEnv(this.root)
    this.managedPython = venvPythonPath(this.venvDir, platform(), manager.kind)
    const previous = await this.readMetadata()
    let reuse = previous?.schema === RUNTIME_SCHEMA && previous.python === PYTHON_VERSION
      && previous.manager === manager.kind && await exists(this.managedPython)
      && (previous.kaiwu !== this.kaiwuSpec || previous.requirements !== await this.requirementsFingerprint())
    if (reuse) {
      try {
        await this.assertCompatiblePython(this.managedPython, signal, false)
      } catch {
        signal?.throwIfAborted()
        reuse = false
      }
    }
    const operation = reuse ? 'Updating dependencies in' : `Creating environment with ${manager.kind}:`
    console.error(`[dsh-qboson-ising-solver] ${operation} ${this.venvDir}`)

    if (!reuse) await rm(this.venvDir, { recursive: true, force: true })

    if (!reuse && manager.kind === 'conda') {
      onProgress?.(`下载并创建 Python ${PYTHON_VERSION} 环境（conda）`)
      await this.runChecked(
        [manager.executable, 'create', '--yes', '--no-default-packages', '--prefix', this.venvDir, `python=${PYTHON_VERSION}`, 'pip'],
        { env, signal, onProgress, code: 'PYTHON_SETUP_FAILED' },
      )
    } else if (!reuse) {
      onProgress?.(`下载并创建 Python ${PYTHON_VERSION} 环境（uv）`)
      await this.runChecked(
        [manager.executable, 'venv', '--python', PYTHON_VERSION, this.venvDir],
        { env, signal, onProgress, code: 'PYTHON_SETUP_FAILED' },
      )
    }

    const licensePath = join(this.venvDir,
      ...(platform() === 'win32' ? ['Lib'] : ['lib', `python${PYTHON_VERSION.split('.').slice(0, 2).join('.')}`]),
      'site-packages', 'kaiwu', 'license.lic')
    const license = reuse ? await readFile(licensePath).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    }) : undefined
    try {
      onProgress?.(reuse ? '更新 Kaiwu SDK 及依赖' : '安装 Kaiwu SDK 及依赖')
      const argv = manager.kind === 'conda'
        ? [this.managedPython, '-m', 'pip', 'install', '--no-input', '--disable-pip-version-check',
          ...(this.kaiwuSpec === KAIWU_SPEC ? ['-r', REQUIREMENTS_PATH] : [this.kaiwuSpec])]
        : this.kaiwuSpec === KAIWU_SPEC
          ? [manager.executable, 'pip', 'sync', '--python', this.managedPython, REQUIREMENTS_PATH]
          : [manager.executable, 'pip', 'install', '--python', this.managedPython, this.kaiwuSpec]
      await this.runChecked(argv, { env, signal, onProgress, code: 'KAIWU_INSTALL_FAILED' })
    } finally {
      if (license) {
        // Preserve the SDK License across package replacement and failed installs.
        await mkdir(dirname(licensePath), { recursive: true })
        await writeFile(licensePath, license, { mode: 0o600 })
      }
    }

    onProgress?.('验证 Python 与 Kaiwu SDK')
    await this.assertCompatiblePython(this.managedPython, signal, true)

    await writeFile(join(this.root, 'runtime.json'), `${JSON.stringify({
      schema: RUNTIME_SCHEMA,
      python: PYTHON_VERSION,
      kaiwu: this.kaiwuSpec,
      requirements: await this.requirementsFingerprint(),
      manager: manager.kind,
    }, null, 2)}\n`, 'utf8')

    console.error(`[dsh-qboson-ising-solver] Runtime ready: ${this.managedPython}`)
  }

  async selectManager(signal, onProgress) {
    const uv = await this.findUv(signal)
    if (uv) return { kind: 'uv', executable: uv }
    const conda = await this.findConda(signal)
    if (conda) return { kind: 'conda', executable: conda }
    return { kind: 'uv', executable: await this.ensureUv(signal, onProgress) }
  }

  async findUv(signal) {
    try {
      const uv = await this.ctx.subprocess.resolveExecutable('uv', process.env, signal)
      if (await this.isUsableUv(uv, signal)) return uv
    } catch {
      // Check the plugin-private installation next.
    }

    const candidates = [
      ...(platform() === 'darwin' ? macExecutableCandidates('uv') : []),
      ...privateUvCandidates(this.uvDir),
    ]
    for (const candidate of candidates) {
      if (await exists(candidate) && await this.isUsableUv(candidate, signal)) return candidate
    }
  }

  async findConda(signal) {
    const candidates = [optionalString(process.env.CONDA_EXE)]
    try {
      candidates.push(await this.ctx.subprocess.resolveExecutable('conda', process.env, signal))
    } catch {
      // CONDA_EXE also supports installations initialized by the parent shell.
    }
    if (platform() === 'darwin') candidates.push(...macExecutableCandidates('conda'))
    for (let candidate of candidates.filter(Boolean)) {
      if (platform() === 'win32' && /\.(bat|cmd)$/i.test(candidate)) {
        const directory = dirname(candidate)
        const condaRoot = basename(dirname(directory)).toLowerCase() === 'library'
          ? resolve(directory, '..', '..')
          : dirname(directory)
        candidate = join(condaRoot, 'Scripts', 'conda.exe')
      }
      try {
        const version = await this.runChecked([candidate, '--version'], {
          env: process.env, signal, code: 'CONDA_VERSION_FAILED',
        })
        if (/^conda\s+\d+\./.test(version.trim())) return candidate
      } catch {
        // Try the next discovered executable.
      }
    }
  }

  async ensureUv(signal, onProgress) {
    await mkdir(this.bootstrapDir, { recursive: true })
    await mkdir(this.uvDir, { recursive: true })

    const currentPlatform = platform()
    if (!['win32', 'linux', 'darwin'].includes(currentPlatform)) {
      throw new IsingSolverError(
        'UNSUPPORTED_PLATFORM',
        `Automatic Python setup is not supported on ${currentPlatform}. Set QBOSON_ISING_PYTHON to a compatible Python 3.10 interpreter.`,
      )
    }

    const url = installerUrl(currentPlatform)
    onProgress?.('下载 uv 环境管理器')
    let response
    try {
      response = await fetch(url, { signal })
    } catch (error) {
      throw new IsingSolverError('UV_DOWNLOAD_FAILED', `Failed to download the pinned uv installer: ${errorMessage(error)}`)
    }
    if (!response.ok) {
      throw new IsingSolverError('UV_DOWNLOAD_FAILED', `Failed to download uv installer (${response.status} ${response.statusText})`)
    }

    const extension = currentPlatform === 'win32' ? '.ps1' : '.sh'
    const installerPath = join(this.bootstrapDir, `uv-${UV_VERSION}${extension}`)
    await writeFile(installerPath, await response.text(), 'utf8')

    let shell
    for (const candidate of shellCandidates(currentPlatform)) {
      try {
        shell = await this.ctx.subprocess.resolveExecutable(candidate, process.env, signal)
        break
      } catch {
        // Try the next shell name.
      }
    }
    if (!shell) {
      throw new IsingSolverError('UV_BOOTSTRAP_FAILED', 'No supported shell was found to bootstrap the private Python runtime')
    }

    const env = {
      ...process.env,
      UV_UNMANAGED_INSTALL: this.uvDir,
      UV_NO_MODIFY_PATH: '1',
    }
    const argv = currentPlatform === 'win32'
      ? [shell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installerPath]
      : [shell, installerPath]

    onProgress?.('安装 uv 环境管理器')
    await this.runChecked(argv, { env, signal, code: 'UV_BOOTSTRAP_FAILED' })

    for (const candidate of privateUvCandidates(this.uvDir)) {
      if (await exists(candidate)) return candidate
    }

    throw new IsingSolverError('UV_BOOTSTRAP_FAILED', `uv installer completed but no uv executable was found under ${this.uvDir}`)
  }

  async isUsableUv(candidate, signal) {
    const version = await this.runChecked([candidate, '--version'], {
      env: process.env, signal, code: 'UV_VERSION_FAILED',
    })
    return /^uv\s+\d+\./.test(version.trim())
  }

  async assertCompatiblePython(python, signal, requireKaiwu) {
    const script = [
      'import sys',
      'assert sys.version_info[:2] == (3, 10), f"Python 3.10 required, got {sys.version.split()[0]}"',
      requireKaiwu ? 'import kaiwu' : '',
      'print(sys.executable)',
    ].filter(Boolean).join('; ')

    await this.runChecked(
      [python, '-c', script],
      { env: { ...process.env, PYTHONUTF8: '1' }, signal, code: 'PYTHON_RUNTIME_INVALID' },
    )
  }

  async runChecked(argv, { env, signal, code, cwd = this.root, onProgress }) {
    signal?.throwIfAborted()
    let executable = argv[0]
    if (!isAbsolute(argv[0]) && !argv[0].includes('/') && !argv[0].includes('\\')) {
      try {
        executable = await this.ctx.subprocess.resolveExecutable(argv[0], env, signal)
      } catch {
        // spawn will provide the definitive error below.
      }
    }

    signal?.throwIfAborted()
    let handle
    try {
      handle = this.ctx.subprocess.spawn({
        argv: [executable, ...argv.slice(1)],
        cwd,
        env,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 5_000,
      })
    } catch (error) {
      throw new IsingSolverError(code, `Failed to start ${argv[0]}: ${errorMessage(error)}`)
    }

    const onAbort = () => handle.terminate()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const { outcome, stdout, stderr } = await collectProcess(handle, onProgress)
      signal?.throwIfAborted()
      if (outcome?.exitCode !== 0) {
        const detail = (stderr || stdout).trim().slice(-4_000)
        throw new IsingSolverError(code, `${argv[0]} exited with code ${String(outcome?.exitCode)}${detail ? `: ${detail}` : ''}`)
      }
      return stdout
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export const runtimeInternals = {
  UV_VERSION,
  PYTHON_VERSION,
  KAIWU_SPEC,
  REQUIREMENTS_PATH,
  installerUrl,
  privateUvCandidates,
  runtimeEnv,
}
