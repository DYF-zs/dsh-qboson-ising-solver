import { IsingSolverError, errorMessage } from './errors.js'

/** Run an existing tool operation with session-owned DSH job progress. */
export async function withRuntimeProgress(ctx, exec, label, run) {
  const jobs = ctx.get('jobs')
  if (!jobs) return run(exec.signal)

  const controller = new AbortController()
  const signal = AbortSignal.any([exec.signal, controller.signal])
  const owner = exec.agent?.id
  let operation
  let id
  try {
    id = jobs.start({
      kind: 'qboson',
      label,
      owner,
      toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      run(job) {
        const started = Date.now()
        const report = (stage) => {
          job.updateProgress(stage)
          job.append(`[${Math.floor((Date.now() - started) / 1000)}s] ${stage}\n`)
        }
        operation = Promise.resolve().then(() => run(signal, report))
        return {
          cancel: (reason) => controller.abort(new IsingSolverError('ABORTED', reason ?? '操作已取消')),
          done: operation.then(
            () => ({ status: 'completed' }),
            (error) => ({ status: signal.aborted ? 'killed' : 'failed', detail: errorMessage(error) }),
          ),
        }
      },
    })
  } catch (error) {
    if (!['JOB_CONTROLLER_UNAVAILABLE', 'JOB_LIMIT_REACHED'].includes(error.code)) throw error
    return run(exec.signal)
  }

  let settled
  try {
    do {
      settled = await jobs.wait(id, 60_000, owner)
    } while (settled.status === 'running' || settled.status === 'stopping')
    return await operation
  } finally {
    if (settled && settled.status !== 'running' && settled.status !== 'stopping') jobs.remove(id, owner)
  }
}

export function runtimeProgressHint(ctx) {
  return ctx.get('jobs') ? '请展开会话的“后台任务”，查看当前阶段、耗时和实时准备记录。' : ''
}
