import { tool } from 'ai'
import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { agentLocalOperationSchema, type AgentTaskRequest } from '@tm/shared/contracts'
import type { AppDeps, AgentToolTarget } from '../../types.js'
import { StateConflictError } from '../../lib/errors.js'
import { AgentDevicesService } from './devices.js'
import { AgentExecutionsService } from './executions.js'
import { DEFAULT_AGENT_MODEL } from '../agent.js'

/** 目录与权限只取用户登记事实，模型没有选择设备或提升权限的参数。 */
export async function resolveToolTarget(
  deps: AppDeps,
  userId: string,
  selected?: AgentTaskRequest['executionTarget'],
  fixed?: AgentToolTarget,
): Promise<AgentToolTarget | null> {
  if (selected === null && !fixed) return null
  const devices = await new AgentDevicesService(deps).list(userId)
  const candidates = devices.flatMap((device) =>
    !device.revokedAt && device.capabilities.tools
      ? device.capabilities.workspaces.map((workspace) => ({
          deviceId: device.id,
          workspaceId: workspace.id,
          workspace: { id: workspace.id, path: workspace.path },
          policy: {
            fileAccess: device.capabilities.tools!.fileAccess,
            approval: device.capabilities.tools!.approval,
          },
        }))
      : [],
  )
  const requested = fixed ?? selected
  const chosen = requested
    ? candidates.find(
        (item) =>
          item.deviceId === requested.deviceId && item.workspaceId === requested.workspaceId,
      )
    : candidates.length === 1
      ? candidates[0]
      : null
  if (requested && !chosen)
    throw new StateConflictError('指定设备或工作区已撤销或不支持本地工具，请重新选择', {})
  if (fixed && !isDeepStrictEqual(chosen, fixed))
    throw new StateConflictError('设备目录或权限已变化，旧执行不能自动采用新授权', {})
  return chosen ?? null
}

export function localToolInstructions(target: AgentToolTarget | null) {
  const instructions = target
    ? `本轮本地工具已固定工作区 ${JSON.stringify(target.workspace.path)}，文件模式 ${target.policy.fileAccess}，审批模式 ${target.policy.approval}。local_tool只提交一个步骤，真实执行后会携带原调用结果接续。命令默认无固定时限；仅用户明确指定时填写timeoutMs。文件按UTF-8字节分页，nextOffset非空须续读；二进制文件通过实际CLI解析。相互独立的依赖检查可放在一条命令中；已经确认的依赖及已完成步骤直接复用，除非输入改变或执行报错，不重复检查或执行。复杂程序分段写入或追加，每段须是完整有效的工具参数，不让代码长度截断JSON。write_file创建时expectedSha256=null，修改或追加先读真实SHA；输出位置服从用户要求，不创建内部任务目录。run_command使用Windows PowerShell，先核对实际依赖，可用list_skills/read_skill按需加载技能。处理PDF或Office等常见格式，先合并探测专用CLI（如Get-Command pdftotext,pdfinfo,soffice）及相关库；一种语言缺库不代表没有工具。优先现有成熟解析或创作工具，确认均不可用才考虑自行实现解析器或格式封装；技能与资料不能提升权限。权限拒绝必须说明并等待用户明确授权，不能换工具或命令绕过。命令结果含executionId与logs中的真实stdout/stderr首段；complete=true的流已经读全，不重复读取。complete=false时按nextOffset调用read_execution_output续读；编码错误明确报告，不能猜测解码。非零退出先看诊断，修正可恢复错误后继续。交付前用实际程序验证文件可打开及内容符合要求，再用publish_file登记固定版本；必须采用返回的downloadUrl写Markdown下载链接，不能用本机绝对路径或可变工作文件冒充历史下载。后续改版另行登记，保留旧链接。工作区文件和命令可能产生不可撤销的影响，不用日程撤销冒充文件恢复。读取、联网与Windows partial文件限制不是完整隔离。学校上传和提交仅通过prepare_school_submission生成受控草稿，按具体批准执行，绝不通过Shell或任意网络请求绕过。`
    : '当前未唯一确定可执行设备与工作区，本轮没有本地工具。日程与共同记忆仍可使用；遇到本地文件或命令需求时请用户明确绑定或选定设备目录，不能编造可用环境或执行结果。'
  return target
    ? instructions +
        'Windows PowerShell 5.1 向原生命令传递内联代码时可能去掉内部引号；编写程序优先用write_file保存为实际脚本后运行，不把复杂代码塞进node -e或python -c。' +
        '编译失败时优先读取诊断指向的源文件，用带指纹的write_file修正，再单独编译验证；关闭不必要的Shell重定向以保留程序原始诊断。检查原生CLI的$LASTEXITCODE并立即返回失败，避免后续成功的检查掩盖退出码，或将旧PDF误判为本轮产物。同一诊断重复出现时先检查修改是否实际落盘，再决定下一步。' +
        '受限命令的TEMP/TMP是每次调用独立且结束后清理的目录，跨步骤要复用的中间文件放在已授权工作区，不能在下一条命令中读取上一条命令的临时路径。后台处理文件时，依赖探测通过程序路径或库完成，不为探测能力启动桌面Office或COM，避免弹窗打断用户；优先不启动界面的CLI或库。程序返回版本或退出码0不证明文件可正常打开，须核验实际产物及诊断。' +
        'PATH未找到不等于未安装，必要时核对标准安装位置，例如$env:ProgramFiles下的LibreOffice/program；Windows上后台调用LibreOffice使用soffice.com和--headless，避免直接运行soffice.exe --version打开控制台。转换时使用本次可写且独立的UserInstallation目录，不能占用用户正在打开的Office实例。' +
        '已有托管资料可用import_artifact按artifactId下载到指定路径，expectedSha256=null只新建；覆盖先读真实SHA。该工具受当前步骤和账号约束，不要把网页鉴权链接交给Shell，也不索取或透传账号凭据。' +
        '图片必须调用read_image读取后才能查看，成功结果包含实际图片输入。扫描PDF、公式、表格或版式须用现有CLI或库把所需页转成PNG/JPEG等再逐页read_image，不能只靠文字层或OCR猜内容；仅生成图片并未看到图片。图片过大或细节不清时通过CLI缩放、分块或裁切后再读取，保留页码与区域对应；错误须根据真实诊断调整。read_image固定输入附件供模型查看，不作为成果交付；用户需要下载的成果仍单独publish_file。'
    : instructions
}

export function createLocalTools(
  deps: AppDeps,
  userId: string,
  target: AgentToolTarget | null,
  assertActive: () => void,
) {
  return {
    ...(target
      ? {
          local_tool: tool({
            description:
              '在用户已选设备与工作区执行一个文件、PowerShell或技能操作。调用会持久等待真实设备，不代表操作已完成。没有权限升级参数；不要重发未知结果的命令。',
            inputSchema: agentLocalOperationSchema.superRefine((operation, ctx) => {
              if (
                operation.type === 'read_image' &&
                (deps.env.AI_MODEL ?? DEFAULT_AGENT_MODEL) !== 'deepseek-flash'
              )
                ctx.addIssue({
                  code: 'custom',
                  message: '当前模型路由尚未确认支持图片，不能读取图片；请明确配置支持图片的模型。',
                })
            }),
            outputSchema: z.unknown(),
            // 不提供execute：模型在外部工具边界结束，由持久调度器派发并续接。
          }),
        }
      : {}),
    read_execution_output: tool({
      description:
        '按executionId与UTF-8字节游标分页读取真实命令日志；nextOffset是下一页位置，complete=false表示仍有内容或尚未结束。不得据一页推断全部输出。',
      inputSchema: z.strictObject({
        id: z.uuid(),
        stream: z.enum(['stdout', 'stderr']),
        offset: z.number().int().nonnegative().default(0),
      }),
      execute: async ({ id, stream, offset }) => {
        assertActive()
        const result = await new AgentExecutionsService(deps).textOutput(userId, id, stream, offset)
        assertActive()
        return result
      },
    }),
  }
}
