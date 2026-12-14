import fs from 'node:fs/promises'
import path from 'node:path'
import { marked } from 'marked'

const POST = 'docs/posts/mysql-optimistic-pessimistic-lock.md'
const OUT = 'dist-content'

const raw = await fs.readFile(POST, 'utf8')

const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
const frontmatter = fmMatch ? fmMatch[1] : ''
const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')

// 去掉正文开头的 H1（各平台标题是独立字段，避免重复）
// 图片改成博客上的绝对地址，各平台都能直接加载
const bodyNoH1 = body
  .replace(/^\s*#\s+.*\r?\n/, '')
  .replace(/\]\(\/images\//g, `](https://${process.env.BLOG_HOST || 'shelden-hao.github.io'}/blog/images/`)


// 极简 frontmatter 解析，只需要标量
const meta = {}
for (const line of frontmatter.split(/\r?\n/)) {
  const m = line.match(/^(\w+):\s*(.+)$/)
  if (m) meta[m[1]] = m[2].trim()
}

// titleVariants 是多行嵌套，单独抠
const variants = {}
const vBlock = frontmatter.match(/titleVariants:\r?\n((?:\s{2}\w+:.*\r?\n?)+)/)
if (vBlock) {
  for (const line of vBlock[1].split(/\r?\n/)) {
    const m = line.match(/^\s{2}(\w+):\s*(.+)$/)
    if (m) variants[m[1]] = m[2].trim()
  }
}

await fs.mkdir(OUT, { recursive: true })

// 1. 各平台 Markdown 正文（正文一致，标题不同）
await fs.writeFile(path.join(OUT, 'body.md'), bodyNoH1, 'utf8')

// 2. 富文本编辑器用 HTML
const html = marked.parse(bodyNoH1, { gfm: true, breaks: false })

// 给表格加边框属性，老编辑器也认
const htmlStyled = html
  .replace(/<table>/g, '<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;width:100%">')
  .replace(/<th>/g, '<th style="background:#f2f3f5;text-align:left;padding:6px 10px;border:1px solid #dee0e3">')
  .replace(/<td>/g, '<td style="padding:6px 10px;border:1px solid #dee0e3">')

await fs.writeFile(path.join(OUT, 'body.html'), htmlStyled, 'utf8')

// 3. 平台清单
const platforms = {
  csdn: variants.csdn || meta.title,
  juejin: variants.juejin || meta.title,
  zhihu: variants.zhihu || meta.title,
  cnblogs: variants.cnblogs || meta.title,
  cto: variants.cto || meta.title,
  oschina: variants.oschina || meta.title,
  wechat: meta.title,
  xhs: meta.title
}

await fs.writeFile(path.join(OUT, 'titles.json'), JSON.stringify(platforms, null, 2), 'utf8')

const stat = await fs.stat(path.join(OUT, 'body.md'))
console.log({
  bodyChars: stat.size,
  htmlChars: htmlStyled.length,
  tables: (htmlStyled.match(/<table/g) || []).length,
  codeBlocks: (htmlStyled.match(/<pre>/g) || []).length,
  images: (htmlStyled.match(/<img/g) || []).length,
  titles: platforms
})
