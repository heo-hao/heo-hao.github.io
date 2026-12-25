import { defineConfig } from 'vitepress'

// 仓库名是 heo-hao.github.io（用户站），站点在根路径，base 保持 '/'
// 若以后又改回项目页（/<repo>/），用 BASE_PATH 环境变量覆盖。
const base = process.env.BASE_PATH || '/'

export default defineConfig({
  title: '秀秀的笔记',
  description: '后端 · Agent · 大模型 · 算法 —— 记录持续扩展技术边界的过程',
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
              text: 'ThreadLocal 深度解析：Key 是弱引用为什么还会内存泄漏？',
              link: '/posts/java-threadlocal'
            },
            {
              text: 'Java 线程池深度解析：七大参数、执行流程、线程数配置、拒绝策略与线上调优',
              link: '/posts/java-thread-pool'
            },
            {
              text: '乐观锁、悲观锁、MySQL 并发控制',
              link: '/posts/mysql-optimistic-pessimistic-lock'
            }
          ]
        },
        {
          text: 'AI Agent 工程',
          collapsed: false,
          items: [
            {
              text: '高并发场景下，Agent 服务怎么设计？',
              link: '/posts/agent-high-concurrency'
            }
          ]
        },
        {
          text: '大模型面试题解',
          collapsed: false,
          items: [
            {
              text: 'KV Cache 与前缀缓存深度解析',
              link: '/posts/kv-cache-prefix-caching'
            },
            {
              text: 'temperature=0 就稳定了吗？大模型解码与采样参数',
              link: '/posts/llm-decoding-sampling'
            }
          ]
        },
        {
          text: '深度学习基础',
          collapsed: false,
          items: [
            {
              text: '卷积的「数值层」：输出尺寸、Padding/Stride 反推与感受野',
              link: '/posts/cnn-conv-arithmetic'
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
      { icon: 'github', link: 'https://github.com/heo-hao' }
    ],

    footer: {
      message: '记录 → 学习 → 技术影响力',
      copyright: 'Copyright © 2026'
    }
  }
})
