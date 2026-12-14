import { mkdtemp, open, readFile, rmdir, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { convert } from 'pandoc-wasm'
import { NodeCompiler } from '@myriaddreamin/typst-ts-node-compiler'

const layout = `#set page(paper: "a4", margin: (x: 17mm, y: 16mm))
#set text(font: "Microsoft YaHei", lang: "zh", size: 10.5pt)
#set par(leading: 0.62em)
#let align-point = $&$.body.func()
#let cases(..args) = {
  let rows = args.pos().map(row => {
    if not row.has("children") { return row }
    let align = row.children.position(item => item.func() == align-point)
    if align == none { return row }
    let left = row.children.slice(0, align)
    let last = left.filter(item => item.func() != [ ].func()).last(default: none)
    if last != none and last.func() == h { return row }
    left.sum(default: []) + h(0.75em) + row.children.slice(align).sum()
  })
  math.cases(..args.named(), ..rows)
}
`
const prepareMarkup = `
function RawBlock() return {} end
function RawInline() return {} end

local function prepareMath(text)
  local slash = string.char(92)
  -- texmath 不识别显示样式的二项式命令，由公式的上下文决定字号。
  text = text:gsub(slash .. "dbinom%f[^%a]", slash .. "binom")
  -- TeX 中未加花括号的上下标只占一个字符：^13 表示上标 1 后跟 3。
  text = text:gsub("([_^]%s*)(%d)(%d)", "%1{%2}%3")
  -- Pandoc 的 Typst writer 会把负细空格扩大为 -1em，导致字形重叠。
  text = text:gsub(slash .. "+!", function(token)
    if #token % 2 == 1 then return token end
    return token:sub(1, -3) .. " "
  end)
  -- Typst writer 会把普通括号的单字上下标和后续变量合并，如 (x)^ab 中的 ab。
  -- 将空组放进上下标，保留该符号的作用范围，也不会把另一个上下标从括号上拆开。
  text = text:gsub("([%)%]]%s*[_^]%s*)({%s*%w%s*})", function(prefix, script)
    return prefix .. script:sub(1, -2) .. "{}}"
  end)
  return (text:gsub("([%)%]]%s*[_^]%s*)(%w)", "%1{%2{}}"))
end

function Math(math)
  local slash = string.char(92)
  local parts = pandoc.List()
  local cursor = 1
  -- 公式中的文本命令可包含字面括号和上下标符号，原样保留其参数。
  for start, command, body in math.text:gmatch("()" .. slash .. "(%a+)%s*()") do
    if start >= cursor and (command:match("^text") or command == "mbox" or command == "operatorname") then
      local first, last = math.text:find("%b{}", body)
      if first == body then
        parts:insert(prepareMath(math.text:sub(cursor, start - 1)))
        parts:insert(math.text:sub(start, last))
        cursor = last + 1
      end
    end
  end
  parts:insert(prepareMath(math.text:sub(cursor)))
  math.text = table.concat(parts)
  return math
end

function Pandoc(doc)
  local blocks = pandoc.List()
  for index, block in ipairs(doc.blocks) do
    local label = block.t == "Para" and #block.content == 1 and block.content[1]
    local title = label and label.t == "Strong" and pandoc.utils.stringify(label)
    local question = title and (title:match("^%d+$") or title:match("^（%d+）") or title:match("^%(%d+%)"))
    local subquestion = label and label.t == "Str"
      and (label.text:match("^（%d+）$") or label.text:match("^%(%d+%)$"))
    local nextBlock = doc.blocks[index + 1]
    local final = block.t == "Para" and block.content[#block.content]
    local ending = final and final.t == "Str" and final.text
    local equation = nextBlock and nextBlock.t == "Para" and #nextBlock.content == 1 and nextBlock.content[1]
    -- 空行分隔的引导句与独立公式在 Pandoc 中是两个段落。
    local introduction = ending and equation and equation.t == "Math" and equation.mathtype == "DisplayMath"
      and (ending:match("：$") or ending:match(":$") or ending:match("即$") or ending:match("于是$")
        or ending:match("由$") or ending:match("得$") or ending:match("为$") or ending:match("则$")
        or ending:match("故$") or ending:match("所以$") or ending:match("因此$") or ending:match("是$"))
    local caption = label and label.t == "Image" and nextBlock and nextBlock.t == "Para"
      and pandoc.utils.stringify(nextBlock):lower()
    local hasCaption = caption and (caption:match("^图%s*%d+%s*：") or caption:match("^图%s*%d+%s*:")
      or caption:match("^figure%s+%d+%s*:") or caption:match("^fig%.%s*%d+%s*:"))
    if block.t == "Para" then keepFormulaIntroductions(block) end
    if question or subquestion or introduction or hasCaption
      or (block.t == "Para" and nextBlock and nextBlock.t == "Table") then
      blocks:insert(pandoc.RawBlock("typst", "#block(sticky: true)["))
      blocks:insert(block)
      blocks:insert(pandoc.RawBlock("typst", "]"))
    else
      blocks:insert(block)
    end
  end
  doc.blocks = blocks
  return doc
end

function keepFormulaIntroductions(block)
  local content = pandoc.List()
  local start = 1
  for i, item in ipairs(block.content) do
    if item.t == "Math" and item.mathtype == "DisplayMath" then
      local hasIntroduction = i > start + 1 and block.content[i - 1].t == "SoftBreak"
      if hasIntroduction then content:insert(pandoc.RawInline("typst", "#block(sticky: true)[")) end
      local last = hasIntroduction and i - 2 or i - 1
      for index = start, last do content:insert(block.content[index]) end
      if hasIntroduction then
        content:insert(pandoc.RawInline("typst", "]"))
        content:insert(block.content[i - 1])
      end
      content:insert(item)
      start = i + 1
      -- 保留连续公式之间的换行，下一段从其后的正文开始判定。
      if block.content[start] and block.content[start].t == "SoftBreak" then
        content:insert(block.content[start])
        start = start + 1
      end
    end
  end
  for i = start, #block.content do content:insert(block.content[i]) end
  block.content = content
end
`

async function renderPdf(markdown) {
  // 先移除外来原生指令，再保护题号、公式引导句和图注的分页关系。
  const result = await convert(
    {
      from: 'markdown+tex_math_single_backslash+raw_html+raw_attribute-raw_tex-implicit_figures',
      to: 'typst',
      filters: [{ type: 'lua', path: 'prepare-markup.lua' }],
      'extract-media': 'media',
    },
    markdown,
    { 'prepare-markup.lua': prepareMarkup },
  )
  const warnings = result.warnings.filter((entry) => entry.verbosity !== 'INFO')
  if (warnings.length || result.stderr) {
    const diagnostics = warnings.map((entry) => entry.pretty).concat(result.stderr)
    throw new Error(diagnostics.filter(Boolean).join('\n'))
  }

  // 排版使用空的私有根目录，正文与图像均映射进内存。
  const workspace = await mkdtemp(join(tmpdir(), 'tm-markdown-pdf-'))
  try {
    const compiler = NodeCompiler.create({ workspace })
    for (const [path, blob] of Object.entries(result.mediaFiles)) {
      if (!/^media\/[0-9a-f]{40}\.(?:png|jpe?g|gif|webp)$/i.test(path)) {
        throw new Error('插图须使用 PNG、JPEG、GIF 或 WebP 的 Base64 数据链接')
      }
      compiler.mapShadow(join(workspace, path), Buffer.from(await blob.arrayBuffer()))
    }
    const compiled = compiler.compile({ mainFileContent: layout + result.stdout })
    const diagnostics = compiled.takeDiagnostics()
    if (diagnostics?.shortDiagnostics.length) {
      throw new Error(diagnostics.shortDiagnostics.map(({ message }) => message).join('\n'))
    }
    const document = compiled.result
    if (!document) throw new Error('排版未生成文档')
    return {
      pdf: compiler.pdf(document),
      pages: document.numOfPages,
      formulas: compiler.query(document, { selector: 'math.equation' }).length,
      images: compiler.query(document, { selector: 'image' }).length,
    }
  } finally {
    await rmdir(workspace)
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (
    args.length !== 2 ||
    !/^(\.md|\.markdown)$/i.test(extname(args[0])) ||
    !/^\.pdf$/i.test(extname(args[1]))
  ) {
    throw new Error('用法：node render.mjs <源稿.md> <新文件.pdf>')
  }
  const [source, output] = args.map((path) => resolve(path))
  const markdown = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(source))
  if (!markdown.trim()) throw new Error('Markdown 源稿为空')
  const { pdf, pages, formulas, images } = await renderPdf(markdown)
  const file = await open(output, 'wx').catch((error) => {
    if (error.code === 'EEXIST') throw new Error(`输出已存在：${basename(output)}`)
    throw error
  })
  try {
    try {
      await file.writeFile(pdf)
    } finally {
      await file.close()
    }
  } catch (error) {
    await unlink(output)
    throw error
  }
  console.log(
    JSON.stringify({
      method: 'markdown-to-pdf',
      version: 1,
      sha256: createHash('sha256').update(pdf).digest('hex'),
      path: output,
      bytes: pdf.length,
      pages,
      formulas,
      images,
    }),
  )
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
