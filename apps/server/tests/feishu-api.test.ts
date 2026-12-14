import { describe, expect, it, vi } from 'vitest'
import { utils, write } from 'xlsx'
import { FeishuReadClient } from '../src/services/feishu/api.js'
import { readFeishuContent } from '../src/services/feishu/content.js'

const notification = {
  message_id: 'om_notice',
  chat_id: 'oc_class',
  create_time: '1795998600000',
  msg_type: 'text',
  deleted: false,
  body: { content: JSON.stringify({ text: '周五提交课程材料' }) },
}
const window = { groupId: 'oc_class', startMs: 1795998500250, endMs: 1795999000000 }

function page(items: unknown[], pageToken?: string) {
  return Response.json({
    code: 0,
    msg: 'success',
    data: { items, has_more: pageToken !== undefined, page_token: pageToken ?? '' },
  })
}

describe('飞书个人身份读取', () => {
  it('保留内外部群和分页位置，使用只读个人凭证', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      page(
        [
          { chat_id: 'oc_class', name: '班级群', external: false },
          { chat_id: 'oc_course', name: '外部课程群', external: true },
        ],
        '下一页',
      ),
    )
    const result = await new FeishuReadClient('user-test-token', request).listGroups('上一页')
    expect(result).toEqual({
      items: [
        { id: 'oc_class', name: '班级群', external: false },
        { id: 'oc_course', name: '外部课程群', external: true },
      ],
      nextPageToken: '下一页',
    })
    expect(request).toHaveBeenCalledWith(
      new URL(
        'https://open.feishu.cn/open-apis/im/v1/chats?page_size=50&page_token=%E4%B8%8A%E4%B8%80%E9%A1%B5',
      ),
      expect.objectContaining({
        headers: { Authorization: 'Bearer user-test-token' },
        redirect: 'error',
      }),
    )
  })

  it('在同一个群的时间窗口内解析文本，保留下一页供增量同步', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        page(
          [
            notification,
            { ...notification, message_id: 'om_revoked', deleted: true, body: undefined },
            { ...notification, message_id: 'om_image', msg_type: 'image' },
          ],
          '续页',
        ),
      )
    const client = new FeishuReadClient('user-test-token', request)
    await expect(client.listMessages({ ...window, pageToken: '当前页' })).resolves.toEqual({
      items: [{ id: 'om_notice', createdAtMs: 1795998600000, text: '周五提交课程材料' }],
      nextPageToken: '续页',
    })
    const address = request.mock.calls[0]?.[0] as URL
    expect(Object.fromEntries(address.searchParams)).toEqual({
      container_id: 'oc_class',
      container_id_type: 'chat',
      start_time: '1795998499',
      end_time: '1795999000',
      sort_type: 'ByCreateTimeAsc',
      page_size: '50',
      page_token: '当前页',
    })
  })

  it('区分成功的空页与飞书权限错误', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(
        Response.json(
          { code: 230027, msg: '缺少权限' },
          {
            headers: { 'x-tt-logid': 'test-log-id' },
          },
        ),
      )
    const client = new FeishuReadClient('user-test-token', request)
    await expect(client.listMessages(window)).resolves.toEqual({
      items: [],
      nextPageToken: null,
    })
    await expect(client.listMessages(window)).rejects.toMatchObject({
      name: 'FeishuApiError',
      code: 230027,
      logId: 'test-log-id',
      message: '缺少权限',
    })
  })

  it('保留飞书正文传输超时和日志号，与收到无效 JSON 区分', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(
        new ReadableStream({ pull: (stream) => stream.error(timeout) }),
        { headers: { 'x-tt-logid': 'test-body-timeout' } },
      ))
      .mockResolvedValueOnce(new Response('<html>暂不可用</html>', { status: 502 }))
    const renew = vi.fn<(rejectedToken: string) => Promise<string>>()
    const client = new FeishuReadClient('user-test-token', request, renew)
    await expect(client.listMessages(window)).rejects.toMatchObject({
      name: 'FeishuApiError',
      status: 200,
      logId: 'test-body-timeout',
      message: '读取飞书响应正文超时',
      cause: timeout,
    })
    await expect(client.listMessages(window)).rejects.toMatchObject({
      status: 502,
      message: '飞书返回了无法识别的响应',
    })
    expect(renew).not.toHaveBeenCalled()
  })

  it('读取文件消息和富文本里的文档链接，并从消息资源接口下载原件', async () => {
    const link = 'https://school.feishu.cn/wiki/Wiki123'
    const file = {
      ...notification,
      message_id: 'om_file',
      msg_type: 'file',
      body: { content: JSON.stringify({ file_key: 'file_original', file_name: '备忘.pdf' }) },
    }
    const post = {
      ...notification,
      msg_type: 'post',
      body: { content: JSON.stringify({ title: '周备忘', content: [[{ tag: 'a', text: '原文', href: link }]] }) },
    }
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(page([file, post]))
      .mockResolvedValueOnce(new Response('原件', { headers: { 'content-type': 'application/pdf' } }))
      .mockResolvedValueOnce(Response.json({ code: 0, msg: 'ok', data: {
        node: { obj_type: 'docx', obj_token: 'Doc123', title: '周备忘' },
      } }))
      .mockResolvedValueOnce(Response.json({ code: 0, msg: 'ok', data: { content: '周五报名截止' } }))
    const client = new FeishuReadClient('user-test-token', request)

    const { items } = await client.listMessages(window)
    expect(items[0]).toMatchObject({ id: 'om_file', file: { key: 'file_original', name: '备忘.pdf' } })
    expect(items[1]?.text).toContain(link)
    expect((await client.downloadFile('om_file', 'file_original')).toString()).toBe('原件')
    expect(await client.readDocument('wiki', 'Wiki123')).toBe('周备忘\n周五报名截止')
    expect(request.mock.calls.slice(1).map(([url]) => String(url))).toEqual([
      'https://open.feishu.cn/open-apis/im/v1/messages/om_file/resources/file_original?type=file',
      'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node?token=Wiki123',
      'https://open.feishu.cn/open-apis/docx/v1/documents/Doc123/raw_content',
    ])
  })

  it('读取周备忘 Excel 原件，保留纯日期、时刻、明确的午夜和累计时长', async () => {
    const book = utils.book_new()
    const schedule = utils.aoa_to_sheet([
      ['事项', '日期', '时间', '明确截止', '时长', '人数'],
      ['报名', 46360, 14.5 / 24, 46361, 27.5 / 24, 8],
    ])
    schedule.B2.z = 'm/d/yy'
    schedule.C2.z = 'hh:mm'
    schedule.D2.z = 'yyyy-mm-dd hh:mm'
    schedule.E2.z = '[h]:mm'
    utils.book_append_sheet(book, schedule, '通知群周备忘')
    utils.book_append_sheet(book, utils.aoa_to_sheet([]), '空白页')
    utils.book_append_sheet(book, utils.aoa_to_sheet([['地点', '教学楼']]), '补充')
    const bytes = write(book, { bookType: 'xlsx', type: 'buffer' }) as Buffer
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(bytes)))
    const client = new FeishuReadClient('user-test-token', request)

    await expect(readFeishuContent(async () => client, {
      id: 'om_weekly',
      text: '',
      file: { key: 'file_weekly', name: '周备忘.xlsx' },
    })).resolves.toBe(
      '附件：周备忘.xlsx\n通知群周备忘\n事项\t日期\t时间\t明确截止\t时长\t人数\n' +
      '报名\t2026-12-04\t14:30\t2026-12-05 00:00\t27:30\t8\n\n补充\n地点\t教学楼',
    )
  })

  it('遇到重复游标、群串线或正文损坏时拒绝交付分页结果', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([], '同一页'))
      .mockResolvedValueOnce(page([{ ...notification, chat_id: 'oc_other' }]))
      .mockResolvedValueOnce(page([{ ...notification, body: { content: '{' } }]))
    const client = new FeishuReadClient('user-test-token', request)
    await expect(client.listMessages({ ...window, pageToken: '同一页' })).rejects.toThrow(
      '未推进',
    )
    await expect(client.listMessages(window)).rejects.toThrow('查询的群不一致')
    await expect(client.listMessages(window)).rejects.toThrow('不是有效 JSON')
  })

  it.each([false, true])('附件正文中途断线时从头重试一次，连续失败为 %s', async (failsAgain) => {
    const interrupted = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('未下载完的内容'))
      },
      pull(controller) {
        controller.error(new Error('内部网络信息 fixture-private'))
      },
    }), { headers: { 'x-tt-logid': 'file-fixture-log' } })
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(interrupted())
      .mockResolvedValueOnce(failsAgain ? interrupted() : new Response('完整原件'))
    const read = new FeishuReadClient('user-test-token', request).downloadFile('om_file', 'file_original')

    if (failsAgain) {
      await expect(read).rejects.toMatchObject({
        name: 'FeishuApiError',
        message: '飞书附件传输中断',
        logId: 'file-fixture-log',
      })
    } else {
      await expect(read.then((bytes) => bytes.toString())).resolves.toBe('完整原件')
    }
    expect(request).toHaveBeenCalledTimes(2)
    expect(String(request.mock.calls[0]?.[0])).toBe(String(request.mock.calls[1]?.[0]))
  })

  it.each([206, 200])('附件只返回部分字节（HTTP %s）时重试，仍不完整则报错', async (status) => {
    const partial = () => new Response('一部分', {
      status,
      headers: { 'content-length': '99', 'x-tt-logid': 'partial-file-log' },
    })
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(partial())
      .mockResolvedValueOnce(new Response('完整原件'))
      .mockResolvedValueOnce(partial())
      .mockResolvedValueOnce(partial())
    const client = new FeishuReadClient('user-test-token', request)
    expect((await client.downloadFile('om_file', 'file_original')).toString()).toBe('完整原件')
    await expect(client.downloadFile('om_file', 'file_original')).rejects.toMatchObject({
      name: 'FeishuApiError',
      message: '飞书附件返回的内容不完整',
      status,
      logId: 'partial-file-log',
    })
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('下载压缩响应时返回 fetch 解压后的完整附件', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('解压后的附件', {
      headers: { 'content-encoding': 'gzip', 'content-length': '99' },
    }))
    const client = new FeishuReadClient('user-test-token', request)
    expect((await client.downloadFile('om_file', 'file_original')).toString()).toBe('解压后的附件')
    expect(request).toHaveBeenCalledTimes(1)
  })
})
