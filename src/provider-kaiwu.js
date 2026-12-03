import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { IsingSolverService } from './service.js'
import { validateIsingMatrix } from './matrix.js'
import { validateAndNormalizeResult } from './result.js'
import { KaiwuWorkerClient } from './worker-client.js'
import { KaiwuLicenseMcp } from './license-mcp.js'
import { ManagedKaiwuRuntime } from './runtime-manager.js'
import { IsingSolverError, errorMessage } from './errors.js'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_WORKER_PATH = resolve(PACKAGE_ROOT, 'python', 'qboson_ising_worker', 'worker.py')
const DEFAULT_TIMEOUT_MS = 3_600_000
const DEFAULT_GRACE_MS = 5_000

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new IsingSolverError('INVALID_CONFIG', `${name} must be a positive integer`)
  }
  return parsed
}

function optionalString(value) {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim()
  return text.length > 0 ? text : undefined
}

async function waitForPreparation(promise, signal) {
  if (!signal) return promise
  signal.throwIfAborted()
  let onAbort
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Kaiwu SDK provider for ctx.isingSolver. */
export default class KaiwuIsingSolverProvider extends IsingSolverService {
  static inject = ['subprocess']

  constructor(ctx, config = {}) {
    super(ctx)

    this.ctx = ctx

    this.timeoutMs = positiveInteger(
      config.timeoutMs ?? process.env.ISING_DSH_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
      'timeoutMs',
    )

    const graceMs = positiveInteger(
      config.graceMs ?? process.env.ISING_DSH_GRACE_MS,
      DEFAULT_GRACE_MS,
      'graceMs',
    )

    const intervalMinutes = positiveInteger(
      config.intervalMinutes ?? process.env.KAIWU_CIM_INTERVAL_MINUTES,
      1,
      'intervalMinutes',
    )

    this.baseEnv = {
      KAIWU_PROJECT_NO: optionalString(config.projectNo ?? process.env.KAIWU_PROJECT_NO),
      KAIWU_CHECKPOINT_DIR: optionalString(config.checkpointDir ?? process.env.KAIWU_CHECKPOINT_DIR),
      KAIWU_TASK_NAME_PREFIX: optionalString(config.taskNamePrefix ?? process.env.KAIWU_TASK_NAME_PREFIX) ?? 'ising_dsh',
      KAIWU_CIM_INTERVAL_MINUTES: String(intervalMinutes),
      ISING_DSH_LOG_PATH: optionalString(config.logPath ?? process.env.ISING_DSH_LOG_PATH),
      ISING_DSH_LOG_LEVEL: optionalString(config.logLevel ?? process.env.ISING_DSH_LOG_LEVEL) ?? 'INFO',
      PYTHONUTF8: '1',
    }

    this.runtime = new ManagedKaiwuRuntime(ctx, config)
    this.clients = new Set()
    this.licenseMcp = new KaiwuLicenseMcp(ctx, this.runtime)
    this.preparation = undefined
    this.workerPath = optionalString(config.workerPath ?? process.env.QBOSON_ISING_WORKER_PATH) ?? DEFAULT_WORKER_PATH
    this.cwd = optionalString(config.cwd) ?? process.cwd()
    this.graceMs = graceMs

    ctx.effect(() => () => {
      this.preparation?.controller.abort(new IsingSolverError('PROVIDER_DISPOSED', 'Kaiwu solver provider disposed'))
      return Promise.all([...this.clients].map((client) => client.dispose()))
    })
  }

  async workerClient(signal, onProgress, pythonExecutable) {
    const runtime = pythonExecutable ? new ManagedKaiwuRuntime(this.ctx, { pythonExecutable, runtimeDir: this.runtime.root }) : this.runtime
    const python = await runtime.resolvePython(signal, { onProgress })
    const status = await this.checkRuntime(signal, python)
    if (status.environment_status !== 'ready' || status.license_status !== 'valid') {
      await this.prepareRuntime(signal, onProgress)
      if (status.environment_status !== 'ready') {
        throw new IsingSolverError('PYTHON_RUNTIME_INVALID', `${python} 的运行环境不可用。${status.message ?? '请通过 Kaiwu MCP 选择或创建 Python 3.10 / Kaiwu 1.4.3 求解环境。'}`, { python_executable: python })
      }
      throw new IsingSolverError('LICENSE_REQUIRED', `请对 ${python} 调用 mcp__kaiwu__auth_status / mcp__kaiwu__authenticate 完成授权，再使用同一 python_executable 求解。`, { python_executable: python })
    }
    signal?.throwIfAborted()
    const client = new KaiwuWorkerClient(this.ctx, {
      pythonExecutable: python,
      workerPath: this.workerPath,
      cwd: this.cwd,
      graceMs: this.graceMs,
    })
    this.clients.add(client)
    return client
  }

  async checkRuntime(signal, pythonExecutable) {
    signal?.throwIfAborted()
    const environment = pythonExecutable ? { environment_status: 'ready', python_executable: pythonExecutable } : await this.runtime.inspectEnvironment()
    const result = { ...environment, license_status: 'not_checked', runtime_dir: this.runtime.root }
    if (!environment.python_executable) return result
    try {
      const stdout = await this.runtime.runChecked(
        [environment.python_executable, '-B', this.workerPath, '--check-runtime'],
        { env: { PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }, signal, cwd: this.cwd, code: 'RUNTIME_CHECK_FAILED' },
      )
      Object.assign(result, JSON.parse(stdout))
      const expectedVersion = /^kaiwu==([^\s]+)$/.exec(this.runtime.kaiwuSpec)?.[1]
      if (environment.environment_status === 'invalid'
        || (!pythonExecutable && !this.runtime.explicitPython && expectedVersion && result.kaiwu_version !== expectedVersion)) {
        result.environment_status = 'invalid'
        result.message = '运行环境需要更新，请通过 Kaiwu MCP 检查并准备目标环境。'
      }
    } catch (error) {
      signal?.throwIfAborted()
      result.environment_status = 'invalid'
      result.message = `Python 运行环境无法检查：${errorMessage(error)}`
    }
    return result
  }

  async prepareRuntime(signal, onProgress) {
    signal?.throwIfAborted()
    if (!this.preparation) {
      const preparation = { controller: new AbortController(), waiters: 0, listeners: new Set(), stage: '准备 Kaiwu 授权 MCP' }
      this.preparation = preparation
      preparation.promise = this.licenseMcp.prepare(preparation.controller.signal, (stage) => {
        preparation.stage = stage
        for (const listener of preparation.listeners) listener(stage)
      }).finally(() => {
        this.preparation = undefined
      })
    }
    const preparation = this.preparation
    preparation.waiters++
    if (onProgress) {
      preparation.listeners.add(onProgress)
      onProgress(preparation.stage)
    }
    try {
      return await waitForPreparation(preparation.promise, signal)
    } finally {
      preparation.listeners.delete(onProgress)
      if (--preparation.waiters === 0 && this.preparation === preparation) preparation.controller.abort()
    }
  }

  async solve(request, signal, onProgress) {
    const dimension = validateIsingMatrix(request?.isingMatrix)
    let client
    let taskName
    try {
      client = await this.workerClient(signal, onProgress, request.pythonExecutable)
      taskName = `${this.baseEnv.KAIWU_TASK_NAME_PREFIX}_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      onProgress?.('正在提交真机任务并等待结果，耗时取决于云端排队与计算')
      const raw = await client.request(
        { op: 'solve', ising_matrix: request.isingMatrix, task_name: taskName },
        signal,
        this.timeoutMs,
        this.baseEnv,
      )
      return validateAndNormalizeResult(raw, dimension)
    } catch (error) {
      if (!taskName) throw error
      throw new IsingSolverError(
        signal?.aborted ? 'ABORTED' : error instanceof IsingSolverError ? error.code : 'SOLVER_ERROR',
        `${errorMessage(error)}\n任务名：${taskName}。如已提交云端，请在平台核对任务状态后再决定是否重试。`,
        { ...error?.details, task_name: taskName },
      )
    } finally {
      try {
        await client?.dispose()
      } finally {
        this.clients.delete(client)
      }
    }
  }
}
