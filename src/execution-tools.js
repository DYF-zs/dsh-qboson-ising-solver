import { createHash } from 'node:crypto'
import { dirname, isAbsolute } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { parseIsingMatrixFile } from './matrix.js'
import { IsingSolverError, errorMessage } from './errors.js'
import { runtimeProgressHint, withRuntimeProgress } from './runtime-progress.js'

const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

/** Register the Kaiwu provider's optional environment capability. */
export function registerRuntimeTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'prepare_kaiwu_runtime',
    description: 'Prepare the local Kaiwu authorization MCP service and register its environment and browser-authorization tools. After this returns mcp_ready, call mcp__kaiwu__auth_status, select or create an environment, and authenticate if required. Use environment.python from the MCP for scripts and pass it as python_executable to solver tools. Hardware solver tools use Python 3.10 with Kaiwu 1.4.3; KPP training follows its own SDK requirements. Before invoking, briefly tell the user that first-time setup may download Python and dependencies and take several minutes, and that live stages and elapsed time are shown in the session Background jobs panel.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      mcp_ready: { type: 'boolean', required: true }, server_name: { type: 'string', required: true }, default_environment: { type: 'string', required: true },
    } }, render },
    presentCall: () => ({
      card: 'generic',
      title: '准备 Kaiwu 授权服务',
      kind: 'execute',
      content: [{
        type: 'text',
        text: '正在准备玻色量子授权服务。首次使用需要下载 Python 和依赖，可能需要数分钟，请保持联网；完成后将提供环境检查与浏览器授权工具。' + runtimeProgressHint(ctx),
      }],
    }),
    execute: (_args, exec) => withRuntimeProgress(ctx, exec, '准备玻色量子授权服务',
      (signal, onProgress) => ctx.isingSolver.prepareRuntime(signal, onProgress)),
  }))
}

/** Register in a child scope that requires the DSH filesystem service. */
export function registerFileTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'solve_ising_file',
    description: 'Solve an already-modeled Ising matrix from a UTF-8 CSV or JSON file with QBoson SPQC. CSV contains comma-separated numeric rows without headers or row indexes; JSON contains a 2D array or {"ising_matrix": [...]}. Prefer this tool for existing files or large matrices. Saves all raw solutions as JSON and returns a compact summary. Use absolute paths and an existing output directory. If saved=false, preserve raw_result_json; the completed task must not be resubmitted.',
    parameters: {
      python_executable: { type: 'string', description: 'Absolute interpreter path returned as environment.python by Kaiwu MCP. Omit to use the plugin default environment.' },
      matrix_path: { type: 'string', required: true, description: 'Absolute path to a CSV or JSON file containing the Ising matrix.' },
      result_path: { type: 'string', required: true, description: 'Absolute path for a new raw-result JSON file. Existing files are rejected before submission.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dimension: { type: 'integer', required: true },
          solution_count: { type: 'integer', required: true },
          best_hamiltonian: { type: 'number', required: true },
          solver_time_us: { type: 'number', required: true },
          task_name: { type: 'string', required: true },
          matrix_sha256: { type: 'string', required: true },
          result_path: { type: 'string', required: true },
          saved: { type: 'boolean', required: true },
          save_error: { type: 'string' },
          raw_result_json: { type: 'string' },
        },
      },
      render,
    },
    presentCall: (args) => ({
      card: 'generic',
      title: '从文件提交 Ising 矩阵到 QBoson SPQC 真机求解',
      kind: 'execute',
      rawInput: `矩阵: ${args.matrix_path}\n结果: ${args.result_path}`,
      content: [{
        type: 'text',
        text: '将读取矩阵文件、提交真机并保存全部候选解，耗时取决于云端排队、计算和结果回传。首次使用会先准备运行环境，授权通过 Kaiwu MCP 完成。' + runtimeProgressHint(ctx),
      }],
    }),
    async execute(args, exec) {
      return withRuntimeProgress(ctx, exec, 'QBoson 文件求解', async (signal, onProgress) => {
        onProgress?.('读取并检查矩阵文件')
        if (!isAbsolute(args.matrix_path) || !isAbsolute(args.result_path)) {
          throw new IsingSolverError('INVALID_PATH', 'matrix_path and result_path must be absolute paths')
        }
        const sandboxPolicy = ctx.get('sandboxPolicy')?.resolve(exec.agent ? { session: exec.agent.session } : {})
        const input = await ctx.fs.resolve(args.matrix_path, { signal })
        const output = await ctx.fs.resolve(args.result_path, { signal })
        if (await ctx.fs.stat(output, signal)) {
          throw new IsingSolverError('RESULT_FILE_EXISTS', 'Choose a new result_path; the existing file will not be overwritten')
        }
        const parent = await ctx.fs.resolve(dirname(args.result_path), { signal })
        if ((await ctx.fs.stat(parent, signal))?.type !== 'directory') {
          throw new IsingSolverError('INVALID_PATH', 'Create the result directory before submitting a hardware task')
        }
        const text = await ctx.fs.readText(input, signal)
        const matrix = parseIsingMatrixFile(text, args.matrix_path)
        const matrixSha256 = createHash('sha256').update(JSON.stringify(matrix)).digest('hex')
        const result = await ctx.isingSolver.solve({ isingMatrix: matrix, pythonExecutable: args.python_executable }, signal, onProgress)
        const rawResultJson = JSON.stringify({ ...result, matrix_sha256: matrixSha256 }, null, 2) + '\n'
        const summary = {
          dimension: result.dimension,
          solution_count: result.solutions.length,
          best_hamiltonian: result.solutions[0].hamiltonian,
          solver_time_us: result.solver_time_us,
          task_name: result.task_name,
          matrix_sha256: matrixSha256,
          result_path: args.result_path,
          saved: true,
        }
        try {
          onProgress?.('保存完整求解结果')
          await ctx.fs.writeText(output, rawResultJson, { kind: 'createIfAbsent' }, signal, sandboxPolicy)
        } catch (error) {
          // A completed hardware task must remain recoverable without resubmission.
          summary.saved = false
          summary.save_error = errorMessage(error)
          summary.raw_result_json = rawResultJson
        }
        return summary
      })
    },
  }))
}
