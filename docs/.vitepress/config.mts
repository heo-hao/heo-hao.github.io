import { defineConfig } from 'vitepress'

// 部署到 GitHub Pages 项目页时，base 需要是 '/<仓库名>/'
// 本地开发不需要设置；CI 里由 workflow 通过 BASE_PATH 注入。
const base = process.env.BASE_PATH || '/'

export default defineConfig({
  title: '秀秀的笔记',
  description: '前端视角看后端：Vue3、TypeScript、Spring Boot 与工程化实践',
  base,
  lang: 'zh-CN',
  cleanUrls: true,
  lastUpdated: true,
  head: [
    ['link', { rel: 'icon', href: `${base}favicon.ico` }]
  ],

  markdown: {
    lineNumbers: true
  },

  themeConfig: {
    outline: { level: [2, 3], label: '本页目录' },

    nav: [
      { text: '首页', link: '/' },
      { text: '全部文章', link: '/posts/' }
    ],

    sidebar: {
      '/posts/': [
        {
          text: '后端并发控制',
          collapsed: false,
          items: [
            {
              text: '乐观锁、悲观锁、MySQL 并发控制',
              link: '/posts/mysql-optimistic-pessimistic-lock'
            }
          ]
        }
      ]
    },

    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索文章', buttonAriaLabel: '搜索文章' },
          modal: {
            noResultsText: '没有找到结果',
            resetButtonTitle: '清除条件',
            footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' }
          }
        }
      }
    },

    docFooter: { prev: '上一篇', next: '下一篇' },
    darkModeSwitchLabel: '主题',
    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '目录',

    socialLinks: [
      { icon: 'github', link: 'https://github.com/Shelden-Hao' }
    ],

    footer: {
      message: '记录 → 学习 → 技术影响力',
      copyright: 'Copyright © 2026'
    }
  }
})
