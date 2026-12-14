import type { AgentTask } from '@tm/shared/contracts'

// sync 决定是否可以启动整批查新。作业正文和附件是另外的网络请求。
type SchoolTurn =
  | { storedOnly: true; sync: 'none' }
  | { storedOnly: false; sync: 'none' | 'tool' | 'full' | 'elearning' }

const stored: SchoolTurn = { storedOnly: true, sync: 'none' }
const noSync: SchoolTurn = { storedOnly: false, sync: 'none' }

function asksForSyncStatus(message: string) {
  // 查询已有同步状态先交给模型，避免一打开旧结果就触发新的全量抓取。
  return /(?:上次|上一次|最近一次|刚才)[^，。！？；,.!?;\n]{0,20}同步|同步(?:的)?(?:状态|进度|结果|失败原因|成功了吗|完成了吗|怎么样)/.test(
    message,
  )
}

// 文本入口识别明确的来源限制。结构化限制独立生效，不交给模型重新解释。
function usesStoredData(text: string) {
  if (asksForSyncStatus(text)) return true
  return text
    .split(/[,。！？;.!?\n]/)
    .some(
      (clause) =>
        /(?:别|无需|禁止|不[要许能必用再去想]|不需要|不允许).{0,12}(?:同步|刷新|查新|联网|上网|教务|学校|eLearning)/i.test(
          clause,
        ) ||
        /不(?:同步|刷新|查新|联网|上网)|(?:同步|刷新|查新).{0,5}(?:算了|免了|先停|暂停|就不用|就不必)/.test(
          clause,
        ) ||
        /(?:只|仅|就).{0,10}(?:日历|本地|现有|已有|已保存|已同步|缓存|当前记录|离线)/.test(
          clause,
        ) ||
        /(?:日历|本地|缓存)(?:里|中|上)的?(?:安排|考试|课表|作业)/.test(clause),
    )
}

/** 只读本轮持久化的用户原话。首次规划和进程恢复后的实际派发共用同一个判断。 */
export function schoolTurn(row: Pick<AgentTask, 'messages' | 'mode'>): SchoolTurn {
  const turn = row.messages.findLast((entry) => entry.role === 'user')
  if (!turn || turn.schoolAccess === 'stored') return stored
  const text = turn.text.normalize('NFKC').replace(/[^\S\n]+/g, '')
  // 引用的通知和示例不能单独触发同步。
  const message = text.replace(/“[^”]*”|「[^」]*」|"[^"]*"/g, '')
  if (usesStoredData(message)) return stored
  if (row.mode !== 'execute' || turn.mode === 'preview') return noSync
  if (
    /(?:课表|课程|考试|论文|教务)/.test(message) &&
    /录入方式|添加方式|先确认|直接录入|自动录入|直接添加/.test(message)
  )
    return stored
  const refersToSchool = /eLearning|复旦教务|学校(?:网站|系统|平台)?[里上]/i.test(message)
  // 明确指向目录或附件中的题目时，直接用用户给出的材料。
  const refersToLocalMaterial =
    /(?:(?:这个|当前|所选|选中的|本机|本地)(?:工作区|工作目录|目录|文件夹)|(?:这个|这份|上传的|我发的)?附件)[里中内下][^，。！？；,.!?;\n]*(?:作业|课表|考试)/.test(
      message,
    )
  if (refersToLocalMaterial && !refersToSchool) return stored
  const assignments = /作业|eLearning/i.test(message)
  const academic = /课表|上课|考试|论文考核|课程安排|教务|学校数据|学校日程/.test(message)
  const lookup =
    /^(查|看)|查询|查[一看下]|帮我[查看]|看[一下看]|列出|哪些|什么|还有|有没有|多少|几[点门项份个次]|哪[天节门日]|截止|到期|过期|没[写做交完]|最新|刚发布|同步|刷新/.test(
      message,
    )
  // 「把这周的作业做了」同样依赖当前作业清单，即使用户没有说「查询」。
  const startCurrentAssignment =
    (refersToSchool || !turn.attachments?.length) &&
    /^(?:请|麻烦)?(?:你|帮我|给我)?(?:先)?(?:把[^，。！？；,.!?;\n]*作业[^，。！？；,.!?;\n]*(?:做|写|完成)|(?:做|写|完成)[^，。！？；,.!?;\n]*作业)/.test(
      message,
    )
  if ((lookup || startCurrentAssignment) && (assignments || academic)) {
    return { storedOnly: false, sync: academic ? 'full' : 'elearning' }
  }
  // 未指定具体查询范围的主动同步请求，交由模型选择工具参数。
  return /(?:同步|刷新)(?:一下|下)?(?:全部|所有)?(?:复旦|学校)|(?:复旦|学校)(?:同步|刷新)/.test(
    message,
  )
    ? { storedOnly: false, sync: 'tool' }
    : noSync
}
