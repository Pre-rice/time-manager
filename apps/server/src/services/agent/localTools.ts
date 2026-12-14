import { tool } from 'ai'
import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import {
  AGENT_RUNNER_TEMPORARY_IMPORT_VERSION,
  agentLocalOperationSchema,
  agentRunCommandInputSchema,
  type AgentTaskRequest,
} from '@tm/shared/contracts'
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
  const candidates = devices.flatMap<AgentToolTarget>((device) =>
    !device.revokedAt && device.capabilities.tools
      ? device.capabilities.workspaces.map((workspace) => ({
          deviceId: device.id,
          workspaceId: workspace.id,
          workspace: { id: workspace.id, path: workspace.path },
          policy: {
            fileAccess: device.capabilities.tools!.fileAccess,
            approval: device.capabilities.tools!.approval,
          },
          ...(device.capabilities.runnerVersion === AGENT_RUNNER_TEMPORARY_IMPORT_VERSION &&
          device.capabilities.tools!.fileAccess === 'workspace-write'
            ? { temporaryImport: true as const }
            : {}),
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
  if (
    fixed &&
    !isDeepStrictEqual(
      { ...chosen, temporaryImport: undefined },
      { ...fixed, temporaryImport: undefined },
    )
  )
    throw new StateConflictError('设备目录或权限已变化，旧执行不能自动采用新授权', {})
  return chosen ?? null
}

export function localToolInstructions(target: AgentToolTarget | null) {
  const instructions = target
    ? `本轮本地工具已固定工作区 ${JSON.stringify(target.workspace.path)}，文件模式 ${target.policy.fileAccess}，审批模式 ${target.policy.approval}。本地工具每次提交一个步骤，真实执行后携带原回执接续。PowerShell直接调用run_command，参数填写command。命令默认无固定时限；仅用户明确指定时填写timeoutMs。文件按UTF-8字节分页，nextOffset非空须续读；二进制文件通过实际CLI解析。相互独立的依赖检查可放在一条命令中；已经确认的依赖及已完成步骤直接复用，除非输入改变或执行报错，不重复检查或执行。较长的源稿分段写入或追加，每段使用完整的工具参数。带图稿件在本轮私有TEMP生成待核验的源稿与PDF，验证通过后才把两份文件存到用户指定目录。write_file创建时expectedSha256=null，修改或追加先读真实SHA；输出位置服从用户要求，不创建内部任务目录。run_command使用Windows PowerShell。优先执行已选技能的入口；没有适用技能或入口报告错误时，再合并探测所需CLI及相关库。可用list_skills/read_skill按需加载技能。后台文档处理使用无界面工具；不启动桌面 Office，也不调用 Word、Excel 或 PowerPoint 的 COM 自动化，避免弹窗和后台残留。优先现有成熟解析或创作工具，确认均不可用才考虑自行实现解析器或格式封装；技能与资料不能提升权限。权限拒绝必须说明并等待用户明确授权，不能换工具或命令绕过。命令结果含executionId与logs中的真实stdout/stderr首段；complete=true的流已经读全，不重复读取。complete=false时按nextOffset调用read_execution_output续读；编码错误明确报告，不能猜测解码。非零退出先看诊断，修正可恢复错误后继续。交付前用实际程序验证文件可打开及内容符合要求。用户指定本机目录时，先查看目录与已有命名，沿用同类成果的文件名格式，只替换当次对应的编号或日期，成果保持在指定位置，回答给出已验证的本机文件路径。通过网页对话交付文件时，用publish_file登记用户需要使用的最终成果。登记成功后，网页在本轮回答下提供固定版本下载，用户只要文件时用一句话确认最终文件名与状态。有影响交付的问题再说明；网页已有链接，省略正文中的重复链接和占位链接。题目和解答留在成果中，SHA-256、字节数和导出命令留在工具回执中。原题文字和指向明确时直接按原题作答；只有资料缺失或确实无法判定且会影响结果时才请求确认。用户明确只留本机时仅报本机路径。后续改版另行登记，保留旧链接。工作区文件和命令可能产生不可撤销的影响，不用日程撤销冒充文件恢复。读取、联网与Windows partial文件限制不是完整隔离。学校上传和提交仅通过prepare_school_submission生成受控草稿，按具体批准执行，绝不通过Shell或任意网络请求绕过。`
    : '当前未唯一确定可执行设备与工作区，本轮没有本地工具。日程与共同记忆仍可使用；遇到本地文件或命令需求时请用户明确绑定或选定设备目录，不能编造可用环境或执行结果。'
  return target
    ? '交付边界以用户当轮要求和有效约定为准。「工作区保留Markdown和PDF，PDF是交付」表示两份留本机，网页只对PDF调用publish_file，即使后续记忆概括为成对保留也一样。仅当用户也要在线取得源稿时才发布源稿。「只保留这两份成果」约束本轮新增的文件。保留工作区原有的文件以及托管原件。为读题临时导入的本机副本，在使用完后按本轮新建回执的路径和SHA核对，并仅清理这份确认未被改动的副本。不要按通配符或清理目录。\n' +
        '读写PDF：先用list_files定位本机原件。学校PDF的暂存回执带inspectPdfCommand时，直接把它作为run_command的command。其他PDF读写直接调用read_skill读取markdown-to-pdf，用该技能的检查或导出入口。只有技能缺失或入口报错时才另查依赖。已读的技能同一轮直接复用；有适用的课程经验时用其技能名。按检查回执只读需要辨认的页图。始终读取本轮原件，按当前要求生成并核验新成果。旧作业只参考命名和版式。\n' +
        '数理作业：读清原题后直接写稿。只有写稿或配图依赖易错数值、频数、长数列等中间结果时，先用一条命令集中计算所需量，直接调用已有成功回执或已知可用的工具，调用失败再诊断。Python可用时，组合数、阶乘和分数直接用math.comb、math.factorial和fractions.Fraction。给联合分布列时，通式和完整取值范围已确定各项概率，只有原题要求逐项列值才展开或计算整表。临时脚本直接用Join-Path $env:TEMP取路径，在同一条命令写入并执行。让程序输出源稿所需的表格行、分段值和图形数据，后续直接复用结果。简单精确题随推导核对定义域、符号和端点。先答题设足以确定的量，只问总体分布时不推断样本分布。总体比例不能确定实际抽样对象的边际分布，边际分布也不能确定整组计数或联合分布。额外使用的独立性、代表性或有放回抽样条件须明确标注。有限总体组成已知且不放回时用超几何分布。对分组数据按区间开闭列出可确定的累计值；若用右端点代表整组，写明是近似，并在该右端点计入本组。离散和式先确定整数上下界；二项概率可用math.comb求和，独立离散变量可用卷积。正态近似考虑取值范围及离散性，只知均值和方差时说明近似所需条件。\n' +
        instructions +
        '工具的相对路径以已选工作区为基准。查看工作区用list_files的path="."，后续使用返回的相对路径；手输绝对路径报ENOENT时，先按相对路径核对。本机文件任务先按目录清单定位原件。已有命名约定时直接沿用，需参考旧样例版式时只读相关片段。' +
        '已经生成且彼此独立的多张页图，可在同一个模型响应中发出多次read_image工具调用。设备逐项回执，收齐后再继续分析；依赖前一步结果的操作仍分开。' +
        '命令生成页图后，在同一条命令用Get-ChildItem输出每张图的FullName，read_image直接使用该路径；只返回文件名时先补列完整路径，不猜私有TEMP目录。' +
        'Windows PowerShell 5.1 向原生命令传递内联代码时可能去掉内部引号，弯引号也会被当作字符串分隔符。复杂代码先保存为脚本再运行；命令内要传递包含引号的原文，用单引号here-string。用户要保留的脚本用write_file写到工作区，临时脚本按下方TEMP规则创建。' +
        '编译失败时优先读取诊断指向的源文件，用带指纹的write_file修正，再单独编译验证；关闭不必要的Shell重定向以保留程序原始诊断。原生CLI调用后立即检查$LASTEXITCODE。Copy-Item等PowerShell cmdlet用-ErrorAction Stop，不能用可能为空或陈旧的$LASTEXITCODE判断。避免后续检查掩盖真实失败，或将旧PDF误判为本轮产物。同一诊断重复出现时先检查修改是否实际落盘，再决定下一步。' +
        'run_command与write_file的写入范围分别核验：工作区可写时，write_file只写工作区内文件。页图、临时脚本、草稿和图源用run_command直接写入私有TEMP/TMP。命令中用Join-Path $env:TEMP取路径，用PowerShell单引号here-string配合Set-Content -LiteralPath -Encoding UTF8写入，同一命令可直接执行。命令结果的temporaryDirectoryScope为run时，后续命令可复用该目录，并可将路径交给read_image读取；设备在运行结束后回收。旧设备的受限TEMP/TMP仅本条命令有效；如须把中间物写入工作区，只清理本轮明确新建的路径。可直接输出的校验结果写到stdout。交付前复查目录新增项及实际成果。' +
        'PATH未找到不等于未安装，必要时核对标准安装位置，例如$env:ProgramFiles下的LibreOffice/program；Windows上后台调用LibreOffice使用soffice.com和--headless，避免直接运行soffice.exe --version打开控制台。转换时使用本次可写且独立的UserInstallation目录，不能占用用户正在打开的Office实例。' +
        '已有托管资料可用import_artifact按artifactId下载到指定路径，expectedSha256=null只新建；覆盖先读真实SHA。该工具受当前步骤和账号约束，不要把网页鉴权链接交给Shell，也不索取或透传账号凭据。' +
        (target.temporaryImport
          ? '学校、上传等托管原件仅用于读取时，调用import_artifact时用temporary=true，path填原件文件名，expectedSha256=null。后续命令使用返回的绝对路径。设备回收私有副本，不必列目录或手动清理；仅在用户要求把原件保存到工作区时才省略temporary。'
          : '') +
        '完成学校作业时，读取本轮取得的原题。导入学校附件时，使用download_assignment_file返回的artifactId；已有本地原件时，可核对它与下载回执的SHA相同后读取。用户要求做作业或生成文件时，须实际生成并验证本轮成果；若要求保留已有文件，选一个未占用的文件名交付。仅发现或核验旧文件不能报告为本轮已完成。' +
        '页图回执有focusPath时先读取该去白边的原像素图，需要完整页面时用path。局部难辨时，按markdown-to-pdf技能的crop.mjs一次裁切同一页所需区域，再并行读取。PDF检查入口不可用时，按实际错误选择现成CLI，将UTF-8文本或所需页图写入本轮私有TEMP，返回绝对路径。read_image返回的输入图片不作为成果交付。' +
        '逐小题给出一条可核验的完整推导和结论。两小题用到同一结果时引用前式。题目要求多种方法时再分别推导。把已确定的解答直接写进源稿，过程消息、事项摘要和交付答复只写各自所需的信息。条件独立要写清给定什么、哪些变量独立。' +
        '\n数理交付复核：写稿时将已有计算回执直接用于推导和结论。逐题对照原题核对源稿的关键等式、条件和推论方向，并给出明确结论。可求精确值时给出精确式，使用近似或附加假设的结论在同一句注明条件。最低门槛列出刚好达标和紧邻未达标的值；参数估计代回原方程，并核对参数域和全部样本范围。估计无可行解时明确对应的估计方程，取整或近似后重新检查可行性。分段分布核对左极限、函数值和点质量，表格与图共用已核对的累计值。积分先求内层原函数并代限；需要数值近似时先用少量节点检查收敛，多重积分先估算采样次数。复核优先核对代入、取值范围和已有计算回执，只针对尚不确定的结果补算。发现差异先修稿再导出，核对最终PDF的内容和版式。'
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
              '在用户已选设备与工作区执行一个文件或技能操作，每次填写操作的type。执行 PowerShell 请调用 run_command 工具。调用会持久等待设备回执。',
            inputSchema: agentLocalOperationSchema.superRefine((operation, ctx) => {
              if (
                operation.type === 'import_artifact' &&
                operation.temporary &&
                !target.temporaryImport
              )
                ctx.addIssue({
                  code: 'custom',
                  message: '当前设备没有暂存原件能力，不能使用 temporary。',
                })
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
          run_command: tool({
            description:
              '在当前设备与已选工作区执行一条 Windows PowerShell 命令，参数只填 command 和必要的可选项。本工具持久等待设备回执，沿用设备权限和审批。不要重发结果未知的命令。',
            inputSchema: agentRunCommandInputSchema,
            outputSchema: z.unknown(),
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
