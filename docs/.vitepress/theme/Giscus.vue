<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useData } from 'vitepress'

// 填好这三项后评论区自动生效，漏填则整块不渲染。
// repo 需要是公开仓库，并在 https://giscus.app 安装 App、开启 Discussions。
const REPO = 'heo-hao/heo-hao.github.io'
const REPO_ID = ''
const CATEGORY_ID = ''

const enabled = ref(false)
const { isDark } = useData()

onMounted(() => {
  if (!REPO_ID || !CATEGORY_ID) return
  enabled.value = true
  const s = document.createElement('script')
  s.src = 'https://giscus.app/client.js'
  s.async = true
  s.crossOrigin = 'anonymous'
  s.setAttribute('data-repo', REPO)
  s.setAttribute('data-repo-id', REPO_ID)
  s.setAttribute('data-category', 'Announcements')
  s.setAttribute('data-category-id', CATEGORY_ID)
  s.setAttribute('data-mapping', 'pathname')
  s.setAttribute('data-strict', '0')
  s.setAttribute('data-reactions-enabled', '1')
  s.setAttribute('data-emit-metadata', '0')
  s.setAttribute('data-input-position', 'top')
  s.setAttribute('data-theme', isDark.value ? 'dark' : 'light')
  s.setAttribute('data-lang', 'zh-CN')
  document.getElementById('giscus-slot')?.appendChild(s)
})
</script>

<template>
  <div v-if="enabled" class="giscus-wrap">
    <div id="giscus-slot" />
  </div>
</template>

<style scoped>
.giscus-wrap {
  margin-top: 48px;
  padding-top: 24px;
  border-top: 1px solid var(--vp-c-divider);
}
</style>
