# 全部文章

按系列归类。每篇都尽量写清"为什么"，而不只是"怎么做"。

## 大模型面试题解

- [KV Cache 与前缀缓存深度解析：从 Prefill/Decode 到 PagedAttention、RadixAttention 与企业级 Prompt Caching](./kv-cache-prefix-caching.md) —— 从 O(n³) 到 O(n²)、512 KiB/token 的显存账本，到 Prefix Caching、RAG 固定排序、PagedAttention 与 GQA/MLA，8 个追问问透 KV Cache 与 Prompt Caching。
- [temperature=0 就稳定了吗？大模型解码方式与采样参数一次讲透](./llm-decoding-sampling.md) —— 从 Greedy、Beam、Top-k、Top-p、Temperature 到「temperature=0 为什么还会飘」、投机解码与参数速查表，附 12 个追问和手算题。

## 深度学习基础

- [卷积的「数值层」：从输出尺寸公式到 Padding/Stride 反推、感受野与参数量](./cnn-conv-arithmetic.md) —— 一个公式 O = ⌊(N − K + 2P)/S⌋ + 1，讲透 Padding 反推、Stride 选择、floor 丢数据、代码验证、感受野/参数量与 1×1、深度可分离、空洞、转置卷积，附 12 个高频追问。

## AI Agent 工程

- [高并发场景下，Agent 服务怎么设计？从 500 QPS 接入到有界并发的完整拆解](./agent-high-concurrency.md) —— 500 QPS × 30 秒为什么不能同步跑？用容量估算、Outbox、有界并发、租约与 Checkpoint 讲透高并发 Agent 服务。

## 后端并发控制

- [ThreadLocal 深度解析：Key 是弱引用为什么还会内存泄漏？](./java-threadlocal.md) —— 从 ThreadLocalMap 源码到内存泄漏、线程池串数据与 TTL，一次讲透 15 个高频追问。
- [Java 线程池深度解析：七大参数、执行流程、线程数配置、拒绝策略与线上调优](./java-thread-pool.md) —— 从源码执行流程到线上调优、OOM 与 Agent 并发，16 个高频追问一次讲透。
- [乐观锁、悲观锁、MySQL 并发控制](./mysql-optimistic-pessimistic-lock.md) —— 7 个高频问题，从 CAS 到分布式锁，附任务状态流转的工程实践。
