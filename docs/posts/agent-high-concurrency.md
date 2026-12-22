---
title: 高并发场景下，Agent 服务怎么设计？从 500 QPS 接入到有界并发的完整拆解
date: 2026-12-22
series: AI Agent 工程
tags: [AI Agent, 高并发, 系统设计, LLM, 面试]
summary: 高并发 Agent 服务不能靠堆线程：接入层用 task_id + Outbox + MQ 异步解耦，Worker 用有界并发控制 Agent/LLM/Tool 三层配额，模型吞吐按 Little's Law 估算，任务靠租约、幂等键和 Checkpoint 保证可靠执行。
titleVariants:
  csdn: Agent 服务如何支撑 500 QPS？高并发架构、削峰与可靠执行完整拆解
  juejin: 面试官：500 QPS、30 秒的 Agent 服务怎么设计？我画了 6 层架构
  zhihu: 高并发场景下，Agent 服务应该怎么设计？为什么不能直接加线程池？
  cnblogs: 高并发 Agent 服务设计：异步接入、有界并发、MQ 削峰与 Checkpoint
  cto: Agent 服务高并发实战：500 QPS 接入、有界并发与降级熔断
  oschina: 500 QPS 的 Agent 服务，为什么吞吐量只取决于最稀缺的下游资源
  xhs: Agent 500 QPS，6 层架构讲透
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, xhs, bili]
slug: agent-high-concurrency
repo: heo-hao/heo-hao.github.io
host: heo-hao.github.io
---

## 一、开场：一道披着后端外衣的 Agent 题

“高并发场景下，Agent 服务怎么设计？”

这道题这两年在 Agent 开发岗和大模型应用岗里出现得越来越频繁。它听起来像系统设计，实际考的是三件事：你能不能识别 Agent 和普通 CRUD 的差别；你会不会算容量；你能不能把长任务做可靠。

先把题目里的数字摆出来：

- 日常请求量 500 QPS，大促 800 QPS，瞬时脉冲 5000 QPS；
- 单个 Agent 平均执行 30 秒；
- 一个 Agent 平均调用 LLM 5 次，单次推理平均 2 秒；
- Agent 还会调用搜索、数据库、代码执行等多个外部 Tool；
- 模型供应商给出硬限制：LLM 最大并发 100，另有 RPM、TPM 配额。

如果只答“加线程池、加机器、上 MQ”，大概率撑不过追问。因为这道题最反直觉的地方在于：

> **500 QPS 乘上 30 秒，是 15000 个同时在跑的 Agent；但 100 个模型并发，按每次 2 秒算，每秒只能完成 50 次模型调用，也就是最多 10 个 Agent 任务。**

也就是说，接入层收得下 500 QPS，不代表后端能执行 500 QPS。两者之间差了 50 倍，靠加 Worker 解决不了，只能靠排队、限流、扩容和降级一起解决。

下面按一条完整的请求链路拆开讲：请求怎么接、任务怎么落库、消息怎么不丢、Worker 怎么控制并发、模型配额怎么全局限流、失败怎么恢复、进度怎么推给前端、从 500 扩到 800 又该看哪些指标。

先给结论：

> **高并发 Agent 服务的核心不是“让每个请求立刻跑完”，而是四件事：接入与执行解耦，用 MQ 削峰填谷；用多级有界并发保护 LLM 和 Tool；用任务状态机、租约、幂等键和 Checkpoint 保证长任务可靠执行；用队列等待、TTFT、Token 吞吐这些指标驱动扩缩容。**

![高并发 Agent 服务整体架构](/images/agent-architecture.png)

## 二、Agent 和普通 CRUD 到底差在哪

普通查询接口通常是“接收 HTTP → 查 Redis → 回源 MySQL → 返回”，生命周期在几十毫秒到几百毫秒，瓶颈主要在 CPU、数据库连接和网络 I/O。

Agent 服务完全不同。一个 HTTP 请求背后可能是：

1. 多轮 LLM 推理；
2. 多次 Tool 调用；
3. RAG 检索与重排；
4. 子 Agent 调度；
5. 多轮上下文传递；
6. Checkpoint 持久化。

这会带来四个核心差异：

| 维度 | 普通 CRUD | Agent 服务 |
|---|---|---|
| 执行时间 | 毫秒级，基本可控 | 30 秒起步，可能几分钟 |
| 单请求消耗 | 少量 CPU / IO | 多次 LLM、Token、外部 Tool |
| 生命周期 | 跟 HTTP 请求绑定 | 远长于 HTTP 请求 |
| 下游约束 | 连接池、数据库 QPS | 模型并发、RPM、TPM、Tool 配额 |

很多团队第一版会写成“同步接口里直接 `await agent.run()`”，小流量时没问题，一到大促就出事故：

- Tomcat 或 FastAPI 的请求线程池被长任务占满，连健康检查都进不来；
- 数据库连接被事务长期占用；
- 网关默认 60 秒超时，30 秒只是平均值，长尾任务一定会被断开；
- 前端重试一次，后端就重复执行一次，LLM 费用翻倍；
- 下游模型并发只有 100，Worker 却放进来 1000 个请求，429 和超时雪崩。

所以第一刀不是优化 Agent Prompt，而是把“接收请求”和“执行任务”切开。

## 三、六层架构：各司其职，不把鸡蛋放在一个进程里

我会把整个系统拆成六个部分：

| 组件 | 职责 | 关键约束 |
|---|---|---|
| API Gateway | 鉴权、参数校验、租户限流、幂等 | 只做短事务，不执行 Agent |
| Task Service | 创建任务、管理状态、查结果 | 与 MySQL 强一致 |
| MQ | 任务排队、削峰填谷、重试 | 至少一次投递 |
| Agent Worker | 执行 Agent Graph、ReAct 循环、调用 Tool | 无状态、可水平扩缩 |
| Resource Gateway | 统一管理 LLM、Tool 的配额和熔断 | 全局并发上限 |
| State Store | 任务状态、租约、Checkpoint、结果 | 持久化、可恢复 |
| Event Gateway | SSE / WebSocket 推送执行进度 | 与 Worker 部署解耦 |

（严格说是“接入、任务、消息、执行、资源、状态”六层，事件推送是横切的第七个组件，但面试时讲六层更好记。）

一次完整调用链是这样的：

```
客户端
  │  POST /api/agent/tasks  (Idempotency-Key)
  ▼
API Gateway ──鉴权 / 限流 / 幂等
  ▼
Task Service ──写 agent_task + outbox（同一个 MySQL 事务）
  │  HTTP 202  { "task_id": "task_001", "status": "QUEUED" }
  ▼
Outbox Relay ──投递 MQ（失败重试）
  ▼
MQ ──按优先级排队
  ▼
Agent Worker ──消费 / 租约 / Checkpoint
  ▼
Resource Gateway ──全局并发 100 / RPM / TPM
  ├── LLM A / LLM B
  └── Search / DB / Code Tool
  ▼
State Store ──状态、结果、Checkpoint
  ▼
Event Gateway ──SSE 推送 progress / token / completed
```

注意接入层返回的是 `202 Accepted` 和 `task_id`，不是最终答案。前端拿到 `task_id` 后，再通过 SSE、WebSocket 或轮询获取进度。这样 HTTP 连接的生命周期只有几十毫秒，Agent 跑 30 秒还是 3 分钟，都不会拖垮接入层。

## 四、接入层：500 QPS 先接住，但别急着执行

接入层用 Spring Boot 还是 FastAPI 都可以，职责要收敛：

- 身份认证：校验 Token、租户权限；
- 参数校验：Agent 类型、输入长度、上下文长度；
- 限流：按 `user_id`、`tenant_id`、`agent_id`、接口维度；
- 幂等：同一个 `Idempotency-Key` 重复提交，返回同一个 `task_id`；
- 任务创建：写任务元数据，投递消息；
- 快速返回：不等待 Agent 执行结果。

一个典型请求：

```http
POST /api/agent/tasks
Content-Type: application/json
Idempotency-Key: 7f3c2a9e-20261222

{
  "agent_id": "research_agent",
  "session_id": "session_001",
  "input": "分析一下新能源汽车行业"
}
```

返回：

```json
{
  "task_id": "task_001",
  "status": "QUEUED"
}
```

幂等要做在接入层最前面，而不是让 Worker 去重。做法可以很朴素：`idempotency_key` 建唯一索引，插入冲突就查询已有任务并返回。这样用户手抖点两次、前端超时重试，都不会产生两条任务。

一个可落地的表结构是在任务表上增加幂等键，并让 `(tenant_id, idempotency_key)` 唯一：

```sql
ALTER TABLE agent_task
  ADD COLUMN idempotency_key VARCHAR(128) NOT NULL,
  ADD UNIQUE KEY uk_tenant_idem (tenant_id, idempotency_key);
```

Java 里的创建逻辑大致是：

```java
@Transactional
public CreateTaskResp create(String tenantId, String idemKey, CreateTaskCmd cmd) {
    String taskId = IdGenerator.next("task_");
    try {
        taskMapper.insert(Task.of(taskId, tenantId, idemKey, cmd));
        outboxMapper.insert(Outbox.of("msg_" + taskId, taskId, "agent_task_p1"));
        return new CreateTaskResp(taskId, "QUEUED");
    } catch (DuplicateKeyException e) {
        Task old = taskMapper.selectByIdem(tenantId, idemKey);
        return new CreateTaskResp(old.getTaskId(), old.getStatus());
    }
}
```

注意两点：

- 幂等键要带租户维度，不同租户用同一个字符串不能互相冲突；
- 插入冲突后要查已有任务并返回同一个 `task_id`，不能返回 500 让客户端换一个键重试。

### 4.1 同步、线程池、异步 MQ 怎么选

面试时可以把三种方案摆在一起对比，而不是一上来就背架构：

| 方案 | 请求线程占用 | 能否扛长任务 | 过载表现 | 适用场景 |
|---|---|---|---|---|
| 同步执行 | 整个 30 秒 | 差，网关先超时 | 线程池打满，全部接口受影响 | 内部工具、离线脚本 |
| 线程池异步 | 提交后释放，但执行仍在应用进程 | 一般，扩容受进程限制 | 队列满后拒绝，进程挂了任务丢 | 小规模、单机任务 |
| 线程池 + 持久化队列 | 提交后释放 | 较好 | 应用重启可恢复 | 中等规模 |
| MQ + Worker | 只占几十毫秒 | 好，Worker 独立扩缩 | 队列可控积压，可限流降级 | 高并发、长任务平台 |

线程池并不是完全不能用，它适合“任务短、可丢、单机”的场景；这道题里任务 30 秒起步、还要保证可靠执行，所以必须把执行生命周期从应用进程里拿出来。

如果同步执行会怎样？前面已经算过：500 QPS × 30 秒 = 15000 个并发请求。即使每个请求只占一个线程，也需要 15000 个线程；线程栈、上下文切换、数据库连接、网关超时都会先崩。所以异步化不是“优化”，是这道题的前置条件。

## 五、任务落库与 MQ 投递：为什么必须上 Outbox

接入层创建任务后，马上遇到一个经典问题：数据库和 MQ 不在同一个事务里。

先写 MySQL 再发 MQ，如果 MQ 投递失败，任务会永远停在 `QUEUED`，Worker 根本不知道；先发 MQ 再写 MySQL，消息可能先被消费，Worker 去查任务却查不到。两种顺序都有不一致窗口。

我会用 **Outbox Pattern（本地消息表）**：

```sql
CREATE TABLE agent_task (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    task_id VARCHAR(64) NOT NULL UNIQUE,
    tenant_id VARCHAR(64) NOT NULL,
    session_id VARCHAR(64),
    agent_id VARCHAR(64) NOT NULL,
    input JSON NOT NULL,
    status VARCHAR(32) NOT NULL,
    priority TINYINT NOT NULL DEFAULT 1,
    version BIGINT NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    KEY idx_status_created (status, created_at)
);

CREATE TABLE outbox_message (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    message_id VARCHAR(64) NOT NULL UNIQUE,
    task_id VARCHAR(64) NOT NULL,
    topic VARCHAR(64) NOT NULL,
    payload JSON NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    retry_count INT NOT NULL DEFAULT 0,
    next_retry_at DATETIME(3),
    created_at DATETIME(3) NOT NULL,
    KEY idx_outbox_scan (status, next_retry_at)
);
```

创建任务时，在同一个本地事务里写两条记录：

```sql
BEGIN;
INSERT INTO agent_task(task_id, tenant_id, agent_id, input, status, created_at, updated_at)
VALUES ('task_001', 'tenant_a', 'research_agent', '{"input":"..."}', 'QUEUED', NOW(3), NOW(3));

INSERT INTO outbox_message(message_id, task_id, topic, payload, status, created_at)
VALUES ('msg_001', 'task_001', 'agent_task_p1', '{"task_id":"task_001"}', 'PENDING', NOW(3));
COMMIT;
```

后台的 Outbox Relay 轮询 `PENDING` 记录，投递 MQ，成功后把状态改成 `SENT`。如果 Relay 在“MQ 已发送、状态未更新”之间宕机，消息会重复投递；这不是 bug，而是至少一次投递的必然结果。所以消费端必须幂等，下一节会讲。

MySQL 与 MQ 双写的取舍可以直接回答面试官：

- 事务消息：依赖具体 MQ，RocketMQ 支持得比较好；
- Outbox：通用、可审计、能重试，代价是多一张表和一点延迟；
- 本地消息表 + 定时补偿：实现最简单，适合中小团队。

不管选哪种，核心都是“不要让两个系统之间出现不确定的中间态”。

![Outbox 与任务创建流程](/images/agent-outbox.png)

## 六、容量估算：15000 个并发任务，为什么只配几十个 Worker

终于到了这道题最关键的数学部分。

### 6.1 先算接入并发

按 Little's Law：

$$
L = \lambda \times W
$$

- `L`：平均并发任务数；
- `λ`：任务到达速率；
- `W`：平均任务执行时间。

日常 500 QPS、平均 30 秒：

```
L = 500 × 30 = 15000
```

如果要求所有任务立刻开始执行，平均要同时运行 15000 个 Agent Task。注意，这只是“要求立刻执行”的并发量，不等于 Worker 数量，更不等于 LLM 并发。

### 6.2 再算模型侧的真实吞吐

题目给的约束是：LLM 最大并发 100，单次推理 2 秒，一个任务平均调用 5 次。

模型每秒最多处理：

```
100 ÷ 2 = 50 次 LLM 调用/秒
```

折算成任务吞吐量：

```
50 ÷ 5 = 10 个 Agent 任务/秒
```

也就是说，即便 Worker 无限多，模型侧也只能每秒完成 10 个任务。接入层来 500 个/秒，队列每秒净增 490 个，这就是“接得住”和“跑得完”的差距。

### 6.3 需要多少在途 Agent 和 Worker

Agent 的 30 秒里，并不是一直占着 LLM 并发。它大约 10 秒在模型调用里（5 次 × 2 秒），20 秒在 Tool、检索、状态读写和调度上。

要喂满 100 个 LLM 并发，需要同时有：

```
在途 Agent 数 = 任务吞吐 × 平均耗时
             = 10 × 30
             = 300 个
```

平均每个时刻 300 个 Agent 在途，其中约 100 个正在等 LLM，另外 200 个在等其他资源。假设每个 Worker 最多同时执行 10 个 Agent：

```
Worker 数 = 300 ÷ 10 = 30 个（理论下限）
```

生产环境再留 30%～50% 余量应对长尾和滚动发布，大约 45～60 个 Worker。不是 15000 个，也不是 1500 个。

下面这张表把扩容关系说清楚（假设单次 LLM 调用仍是 2 秒、单任务 5 次）：

| 目标任务吞吐 | 需要 LLM 调用/秒 | 需要 LLM 并发 | 在途 Agent 数 | 理论 Worker 数（10 Agent/Worker） |
|---|---:|---:|---:|---:|
| 10 任务/秒 | 50 | 100 | 300 | 30 |
| 50 任务/秒 | 250 | 500 | 1500 | 150 |
| 100 任务/秒 | 500 | 1000 | 3000 | 300 |

所以面试官问“500 QPS 需要多少 Worker”，更好的回答不是直接报一个数，而是先说清楚：**Worker 数量由模型配额和 Agent 的等待占比决定，不由接入 QPS 单独决定。** 如果模型并发只有 100，配 300 个 Worker 也只是让更多任务卡在模型网关门口。

### 6.4 排队积压有多快

假设大促瞬时 5000 QPS，持续 1 分钟，而系统消费能力按上面的 10 任务/秒算：

```
新增积压 = (5000 - 10) × 60 = 299400 个任务
```

按 10 任务/秒消化，需要约 8.3 小时。即使脉冲只持续 10 秒，也会积压约 49900 个任务，要 83 分钟才能清空。

这就是为什么 MQ 只能“削峰”，不能“消灭峰”。没有准入控制和优先级，低优先级任务会把队列堵死，所有用户一起等到超时。

### 6.5 容量不够时，前端应该怎么选

容量差距这么大，通常要从四个方向一起解：

1. 扩模型并发：申请更高配额、多模型多区域路由、Batch 推理；
2. 降单任务成本：减少无意义 LLM 轮次，能并行 Tool 的并行，能缓存的结果缓存；
3. 做准入控制：队列满、等待超阈值时直接返回 `429` 或“排队中”，不要无限收任务；
4. 分优先级：交互式任务优先，后台分析任务可以被延迟甚至降级。

![Little's Law 与模型吞吐上限](/images/agent-littles-law.png)

## 七、Agent Worker：接入并发不等于执行并发

Worker 从 MQ 消费消息后，典型流程是：

```python
async def process_task(task):
    lease = await acquire_task_lease(task.id, worker_id="worker_01")
    if not lease:
        return  # 已被其他 Worker 接管，直接 ACK

    try:
        await update_status(task.id, "RUNNING", lease.version)
        config = {"configurable": {"thread_id": task.session_id}}
        result = await agent_graph.ainvoke(task.input, config=config)
        await save_result(task.id, result, lease.version)
        await update_status(task.id, "SUCCEEDED", lease.version)
    except Exception as e:
        await handle_failure(task, e, lease.version)
```

这里有几个细节：

- Worker 不能把执行状态只放内存，否则容器一挂任务就丢；
- 任务被接管前要先拿租约，避免两个 Worker 同时执行；
- 状态更新要带版本号或条件更新，防止旧 Worker 把新状态覆盖掉。

### 7.1 四种并发不是一回事

| 并发类型 | 含义 | 控制方式 |
|---|---|---|
| 接入并发 | 同时接多少 HTTP 请求 | 异步 I/O、连接池、网关限流 |
| Agent 并发 | 同时执行多少 Agent Task | Worker 数、进程内信号量 |
| LLM 并发 | 同时发多少模型请求 | LLM Gateway、全局配额 |
| Tool 并发 | 同时调多少外部工具 | 工具级信号量、连接池、租户配额 |

很多方案只做了 Worker 的 `asyncio.Semaphore(10)`，就以为控制住了并发。这是一个经典陷阱：**进程内 Semaphore 是单机的，不是集群的。**

假设部署 10 个 Worker，每个都允许 50 个 LLM 请求，那么集群理论并发是 500，而模型供应商只给 100，结果就是 400 个请求在网关排队或直接 429。

### 7.2 本地有界 + 全局配额

正确做法是两层：

- 本地信号量：保护单个 Worker 不被太多协程拖垮，例如每 Worker 最多 10 个 Agent、最多 50 个 LLM 调用、最多 20 个搜索调用；
- 全局配额：在 Resource Gateway 或 Redis 中做集群级并发控制，所有 Worker 共享 100 个模型槽位。

简化示意：

```python
import asyncio

agent_sem = asyncio.Semaphore(10)
llm_sem = asyncio.Semaphore(50)
search_sem = asyncio.Semaphore(20)

async def execute_agent(task):
    async with agent_sem:
        return await agent_graph.ainvoke(task.input)

async def call_llm(model, messages):
    async with llm_sem:
        # 真实项目还要先向全局 LLM Gateway 申请配额
        return await model.ainvoke(messages)

async def search_tool(query):
    async with search_sem:
        return await real_search(query)
```

全局并发可以用 Redis 的有序集合记录“租约到期时间”，用 Lua 原子地清理过期槽位并申请新槽位；也可以直接让所有模型请求经过 LLM Gateway，由 Gateway 维护信号量、队列和超时。后者更容易做统一观测和熔断。

另外要区分“并发”和“速率”：

- 并发是同一时刻最多有多少个请求在跑；
- RPM 是每分钟最多发多少次请求；
- TPM 是每分钟最多消耗多少 Token。

一个模型可能并发没满，但 TPM 先打满了。所以 Gateway 需要同时检查这三个维度，并优先按实际 Token 用量扣减配额，而不是只数请求数。

### 7.3 全局并发槽位：用租约，不要用计数器

如果暂时没有统一的 LLM Gateway，可以用 Redis 的有序集合做一个“带租约的全局信号量”。每个槽位是一条带过期时间的记录，申请和释放都用 Lua 保证原子性：

```lua
-- KEYS[1] = llm:slots:model_a
-- ARGV[1] = ttl_ms, ARGV[2] = limit, ARGV[3] = lease_id
local t = redis.call("TIME")
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local ttl = tonumber(ARGV[1])
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)
if redis.call("ZCARD", KEYS[1]) >= tonumber(ARGV[2]) then
  return 0
end
redis.call("ZADD", KEYS[1], now + ttl, ARGV[3])
redis.call("PEXPIRE", KEYS[1], ttl * 2)
return 1
```

释放就是 `ZREM llm:slots:model_a <lease_id>` 加 `ZREMRANGEBYSCORE` 清理；调用耗时可能超过 TTL 时，Worker 需要定时续租，否则槽位会被提前回收，导致实际并发超过上限。

为什么不直接 `INCR` / `DECR`？因为 Worker 可能崩溃，计数器不会自动归还。用 ZSET 记录过期时间，天然能回收死掉的租约。但它仍然只是进程外的并发控制，生产环境还要配合 Gateway 的 RPM/TPM 配额，并处理 Redis 不可用时的兜底策略，例如直接拒绝新请求而不是放开限制。

### 7.4 同一 session 的任务必须串行

还有一个容易被忽略的约束：不同用户的会话可以并行，同一个会话往往必须串行。

假设用户在一个 session 里连续发了两条消息，第一条还在跑，第二条已经开始执行。两个 Agent 会同时读写同一份对话上下文和长期记忆，可能出现：

- 第二个任务读不到第一个任务的输出，回答基于旧上下文；
- 两个任务同时更新 Checkpoint，版本冲突；
- 同一份记忆被并发改写，后写覆盖先写；
- 两个任务重复调用同一个有副作用的 Tool。

做法是给每个 `session_id` 加一把带 TTL 的租约锁，或者按 `session_id` 做分区，把同一会话的任务固定投递到同一个队列，保证单会话单写者。第二条消息可以进入 `WAITING_SESSION` 状态排队，而不是直接失败。

这把锁的粒度要控制好：只锁会话，不锁全局；租约要能续期，Worker 挂了能自动释放。它保护的是“会话状态的一致性”，不是模型并发，二者不要混为一谈。

![有界并发与背压](/images/agent-backpressure.png)

## 八、MQ 削峰：队列不是垃圾桶，要有优先级和反压

MQ 的作用是把生产速度和消费速度解耦，但队列不能无限堆。任务调度至少要有四个机制：

### 8.1 优先级队列

| 优先级 | 典型任务 | 调度策略 |
|---|---|---|
| P0 | 核心付费、交互式任务 | 优先消费，有保留容量 |
| P1 | 普通用户交互任务 | 正常消费 |
| P2 | 后台分析、批处理 | 低优先级，可延迟 |
| P3 | 离线评测、数据清洗 | 空闲时消费 |

不能让 P0 永远绝对优先，否则 P2、P3 会饿死。可以叠加：

- 加权公平队列：给不同租户、不同优先级分配权重；
- 租户配额：单个租户最多占集群 20% 的消费能力；
- Aging：等待越久优先级逐步提升；
- 最大等待时间：超过阈值直接失败或通知用户，不无限排队。

### 8.2 MQ 选型

| MQ | 适合场景 | 代价 |
|---|---|---|
| Kafka | 高吞吐、大规模任务流、分区顺序 | 延迟消息、复杂路由要自己补 |
| RocketMQ | 业务消息、延迟消息、重试、事务消息 | 运维复杂度中等 |
| RabbitMQ | 复杂路由、灵活队列 | 极高吞吐下要小心流控 |
| Redis Streams | 中小规模异步任务、消费者组 | 持久化和堆积能力有限 |

企业级 Agent 平台我会优先考虑 Kafka 或 RocketMQ；如果团队已经在用 RabbitMQ，也没必要为了这道题换栈。关键是消费端幂等、死信队列、延迟重试和积压监控。

### 8.3 反压：队列快满了要拒绝新请求

监控队列长度、最老消息年龄、消费延迟。当等待时间超过阈值时，接入层直接返回：

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 30

{"code":"QUEUE_BUSY","message":"当前排队较长，请稍后重试"}
```

这比“接收 30 万个任务然后全部超时”好得多，至少用户知道发生了什么，系统也不会被无效任务拖死。

### 8.4 动态扩缩容看队列，不看 CPU

Agent Worker 大部分时间在等 LLM 和 Tool，CPU 可能只有 20%，但 MQ 已经积压几十万条。只按 CPU 做 HPA 会严重滞后。

更合理的扩缩容信号：

- MQ 队列积压量；
- 最老消息等待时间；
- 每个 Worker 当前运行任务数；
- 实际消费速率；
- 模型网关的可用并发和 429 比例。

Kubernetes 可以用 KEDA 基于队列长度扩缩，HPA 可以设置自定义指标。扩 Worker 只能把在途 Agent 拉到模型上限，**不能突破模型配额**，所以 Worker 扩容策略要和 LLM 配额申请联动。

## 九、限流、熔断、降级：三件事不要混在一起

面试里经常有人把这三个词混着说。它们解决的是不同层次的问题：

| 机制 | 目的 | 主要位置 |
|---|---|---|
| 限流 | 防止流量超过系统承载能力 | API Gateway、租户入口 |
| 熔断 | 下游故障时快速失败，防止故障扩散 | 调用下游的客户端侧 |
| 降级 | 故障时保留核心业务能力 | Agent 业务层、路由层 |

### 9.1 限流：保护自己

限流维度包括 `user_id`、`tenant_id`、`agent_id`、接口和 IP。常用算法：

- 令牌桶：按固定速率放令牌，允许一定突发；
- 滑动窗口：统计最近一段时间的请求数，比固定窗口平滑；
- 并发信号量：限制同时正在执行的任务数，不限制总请求数。

分布式限流可以用 Redis + Lua 做原子令牌桶。伪代码：

```lua
-- KEYS[1] = bucket key
-- ARGV[1] = rate (tokens/s), ARGV[2] = capacity, ARGV[3] = now_ms
local data = redis.call("HMGET", KEYS[1], "tokens", "ts")
local tokens = tonumber(data[1]) or tonumber(ARGV[2])
local last = tonumber(data[2]) or tonumber(ARGV[3])
local delta = math.max(0, tonumber(ARGV[3]) - last) / 1000
tokens = math.min(tonumber(ARGV[2]), tokens + delta * tonumber(ARGV[1]))
if tokens < 1 then
  redis.call("HMSET", KEYS[1], "tokens", tokens, "ts", ARGV[3])
  return 0
end
tokens = tokens - 1
redis.call("HMSET", KEYS[1], "tokens", tokens, "ts", ARGV[3])
redis.call("PEXPIRE", KEYS[1], 60000)
return 1
```

这段只表达原子扣减的思路，生产环境还要处理时钟、批量申请和 Redis 集群槽位。

### 9.2 熔断：下游挂了就别再打

经典三状态：

- CLOSED：正常调用，统计失败率；
- OPEN：失败率超过阈值，直接快速失败；
- HALF_OPEN：放少量探测请求，成功则恢复，失败则继续打开。

Java 可以用 Resilience4j 或 Sentinel，Go 可以用 gobreaker，Python 可以自己封装或选现成库。

特别注意：LLM 返回 429 不一定是“服务故障”，可能是配额耗尽或限流。要结合 `Retry-After`、RPM、TPM 和错误类型判断：配额问题应该降速或换模型，而不是把整个模型熔断后长时间不恢复。

### 9.3 降级：保住核心体验

主模型不可用时，常见降级顺序：

1. 同模型不同区域 / 账号池重试（只对幂等请求）；
2. 切备用模型；
3. 降低 Agent 能力，例如关闭联网搜索，只保留 RAG；
4. 返回部分结果 + 明确提示，而不是硬等超时；
5. 对非核心后台任务直接延迟到低峰期。

模型降级不能只看价格和延迟，还要检查：

- Prompt 兼容性；
- Tool Calling 能力；
- 结构化输出格式；
- 上下文长度；
- 推理质量。

否则备用模型能返回 HTTP 200，却不会正确调用工具，Agent 工作流照样失败。

![限流、熔断与降级的位置](/images/agent-degrade.png)

## 十、任务可靠性：Worker 宕机、消息重复怎么办

长任务一定会遇到失败：Worker 被 K8s 驱逐、模型超时、Tool 返回 500、网络抖动、消息重复投递。可靠性要分层做。

### 10.1 任务状态机

一个最小状态机：

```
QUEUED ──领取──▶ RUNNING ──成功──▶ SUCCEEDED
                   │
                   ├─可重试失败──▶ RETRY_WAIT ──▶ QUEUED
                   ├─不可重试──▶ FAILED
                   └─超时/租约过期──▶ QUEUED（换 Worker 重跑）
```

生产环境还可以有 `WAITING_TOOL`、`WAITING_APPROVAL`、`CANCELED`。状态更新必须带条件，例如：

```sql
UPDATE agent_task
SET status = 'RUNNING',
    worker_id = 'worker_02',
    version = version + 1,
    updated_at = NOW(3)
WHERE task_id = 'task_001'
  AND status = 'QUEUED';
```

影响行数为 1 的 Worker 才拿到执行权。任何状态流转都要校验前置状态，不能允许 `SUCCEEDED → RUNNING` 这种回退。

### 10.2 重复消费与租约

MQ 通常是至少一次投递。设想：

```
Worker 1 消费 task_001
  → Agent 执行成功
  → 还没 ACK
  → Worker 1 宕机
  → MQ 重新投递
  → Worker 2 再次消费
```

光靠“状态从 QUEUED 改成 RUNNING”还不够，因为 Worker 运行中也可能崩溃。需要租约：

```text
task_id: task_001
worker_id: worker_01
lease_expire_at: 16:30:00
lease_version: 10
```

Worker 执行期间定期续租；如果宕机，租约过期后调度器把任务重新放回队列。

这里还有一个更隐蔽的问题：租约过期不代表旧 Worker 已经停止运行。旧 Worker 可能只是 GC 卡顿，恢复后继续写结果。因此需要 **Fencing Token（栅栏令牌）**：每次重新获取租约，`lease_version` 递增；所有状态写入都带上版本号做条件更新，旧 Worker 用过期版本写入会失败。

### 10.3 Tool 调用的幂等

Agent 调用支付、下单、发邮件这类有副作用的 Tool 时，重试可能造成重复业务。

比如支付系统已经扣款成功，但响应丢了，Worker 超时重试，用户就被扣了两次。解决方案是给每次 Tool 调用分配唯一幂等键：

```text
idempotency_key = task_id + node_id + tool_call_id
```

由 Tool 服务或下游业务系统保证：相同幂等键只产生一次业务副作用。Agent 侧的 Checkpoint 只能恢复工作流状态，不能自动保证外部副作用不重复，这两件事必须分开做。

### 10.4 Checkpoint：断点续跑，而不是从头再来

以 LangGraph 为例，可以用 PostgresSaver 保存 Graph 状态：

```python
from langgraph.checkpoint.postgres import PostgresSaver

checkpointer = PostgresSaver(connection_pool)
graph = builder.compile(checkpointer=checkpointer)

config = {"configurable": {"thread_id": "session_001"}}
result = await graph.ainvoke(input_data, config=config)
```

如果执行到“搜索 Tool”之后 Worker 挂了，新 Worker 可以加载已持久化的 Graph 状态，从下一个节点继续，而不是重新调用前几轮 LLM。

Checkpoint 也有成本：

- 不能把全部历史消息和中间结果无限写进去，要控制状态大小；
- 不需要每个节点都落库，关键节点和 Tool 调用前后保存即可；
- 要设置保留周期和归档策略，避免 Checkpoint 表无限膨胀。

### 10.5 失败要分类，不是所有异常都重试

Agent 的异常五花八门，但重试策略只能分两类：

| 类型 | 例子 | 处理 |
|---|---|---|
| 可重试 | LLM 超时、429、5xx、网络抖动、租约过期 | 指数退避 + 抖动，限制最大次数 |
| 不可重试 | 参数错误、鉴权失败、内容安全拦截、Prompt 超长 | 直接失败，给用户明确原因 |
| 半可重试 | Tool 返回业务冲突、库存不足 | 交回 Agent 决策，不盲目重试同一调用 |

```python
RETRYABLE = (TimeoutError, RateLimitError, Upstream5xxError)

async def run_with_retry(fn, max_attempts=3):
    for attempt in range(1, max_attempts + 1):
        try:
            return await fn()
        except RETRYABLE as e:
            if attempt == max_attempts:
                raise
            delay = min(30, 2 ** attempt) + random.uniform(0, 0.5)
            await asyncio.sleep(delay)
        except Exception as e:
            raise NonRetryableError(str(e)) from e
```

重试次数耗尽后进入死信队列，保留原始输入、最后错误、执行轨迹和租约版本，方便排查和人工重放。不要让同一条坏消息无限循环，否则它会持续占用 Worker 和模型配额。

### 10.6 优雅下线：别让发布把在途任务全杀掉

Worker 每次滚动发布都会收到 `SIGTERM`。如果进程立刻退出，正在跑的 Agent 会直接中断。正确顺序是：

1. 停止从 MQ 拉取新消息；
2. 继续执行在途任务，并正常续租；
3. 在宽限期内完成 Checkpoint 和状态更新，再 ACK 消息；
4. 超过宽限期还没完成的任务，主动释放租约，让其他 Worker 接管；
5. 进程退出。

Kubernetes 里可以设置 `terminationGracePeriodSeconds: 60`，再加一个 `preStop` 让 Service 先把流量摘掉。任务本身如果执行时间可能超过 60 秒，就要依赖租约和 Checkpoint 恢复，而不是指望进程永远不被杀。

这里还有一个工程细节：下线时释放租约会让任务立刻被重新投递，可能造成短时间重复执行。所以“抢占执行权”的条件更新和 Tool 幂等键必须始终生效，不能只在异常路径上才想起来。

![任务可靠性：状态机、租约与 Checkpoint](/images/agent-reliability.png)

## 十一、SSE / WebSocket：30 秒的任务，用户怎么看到进度

异步化之后，前端不能一直转圈。需要把执行进度从 Worker 推出来，通常由独立的 Event Gateway 承担。

Worker 每到关键节点就发事件，例如：

```text
event: progress
data: {"node":"rag_retrieval","status":"running"}

event: token
data: {"content":"新能源汽车行业"}

event: tool
data: {"tool":"search","status":"success"}

event: completed
data: {"task_id":"task_001"}
```

技术选型：

| 场景 | 推荐 | 原因 |
|---|---|---|
| 单向 Token 流 | SSE | 简单、自动重连、走 HTTP |
| 任务进度推送 | SSE | 服务端单向即可 |
| 客户端实时中断/交互 | WebSocket | 双向通信 |
| 普通后台任务 | HTTP 轮询 | 实现和运维最简单 |

Event Gateway 要独立部署，Worker 把事件发到 Redis Stream 或消息队列，Gateway 再推给前端。这样 Worker 可以任意扩缩容，前端也不依赖某一个 Worker 实例。

SSE 还有一个容易忽略的点：断线重连后的补发。客户端重连时带上 `Last-Event-ID`，Gateway 从事件流里补发缺失事件；否则用户刷新页面后进度会倒退或者卡住。

## 十二、从 500 扩到 800 QPS：看指标，不要拍脑袋

大促从 500 涨到 800 QPS，不是“Worker 数量乘以 1.6”就完事。要先建立观测体系：

| 模块 | 关键指标 |
|---|---|
| API Gateway | QPS、P95/P99、连接数、错误率、429 比例 |
| MQ | 队列长度、最老消息等待时间、消费速率、死信数量 |
| Worker | 运行任务数、任务耗时、CPU、内存、GC |
| LLM Gateway | 并发使用率、RPM、TPM、TTFT、Token 吞吐、429、超时 |
| Tool | 调用耗时、超时率、错误率、幂等冲突数 |
| DB / Checkpoint | 慢 SQL、连接池、Checkpoint 写入耗时、锁等待 |

其中最重要的三个业务指标：

1. **Queue Waiting Time**：任务在队列里等了多久，直接决定用户体感；
2. **TTFT**：模型从收到请求到输出第一个 Token 的时间；
3. **Token Throughput**：单位时间生成的 Token 数，决定模型侧真实吞吐。

不同瓶颈对应不同扩容动作：

- 接入层 CPU 高：扩 API 实例、调连接池、加网关限流；
- MQ 积压：先看是 Worker 不够还是模型配额不够；
- Worker 在途数低、等待长：查 LLM 排队、Tool 超时、Checkpoint 写入慢；
- LLM 并发打满：申请配额、多模型分流、Batch；
- Tool 报错多：熔断、降级到缓存或跳过该工具。

### 12.1 压测怎么设计

上线前至少做四组压测，且都用模拟 LLM 延迟，不要直接打真实模型：

1. 基准：500 QPS × 30 秒，确认 P95 端到端耗时和队列等待；
2. 峰值：800 QPS，确认 LLM 并发使用率达到 100% 时没有雪崩；
3. 脉冲：5000 QPS × 30 秒，确认限流、429、队列积压和恢复时间符合预期；
4. 故障注入：随机杀 Worker、随机让 Tool 超时，验证没有重复副作用、任务最终能恢复。

验收目标要具体，例如：

- 500 QPS 下，任务创建接口 P99 < 200ms；
- 800 QPS 且模型配额同步扩容时，队列等待 P95 < 5s，任务成功率 ≥ 99.5%；
- 5000 QPS 脉冲下，接入层不雪崩，超载请求快速返回 429；
- 故障注入 1000 次，重复扣款 / 重复下单为 0。

这些数字不是行业标准，而是面试时可以主动给出的“我会怎么验收”。有数字的方案，比“保证高可用”这种空话可信得多。

### 12.2 多模型路由与租户配额

当单模型配额成为瓶颈时，LLM Gateway 不能只是一个转发代理，还要承担路由和配额管理：

| 任务类型 | 路由策略 | 失败降级 |
|---|---|---|
| 复杂规划 / 代码生成 | 强推理模型，独立配额池 | 切备用强模型，降级前先暂停非核心任务 |
| 普通问答 / 摘要 | 低成本模型，按租户限速 | 切同级别模型或缓存结果 |
| 分类 / 抽取 | 小模型，可批量合并请求 | 规则兜底或延迟重试 |
| 高风险 Tool 决策 | 强模型 + 人工确认 | 不自动降级到无 Tool Calling 能力的模型 |

路由维度不只看价格，还要看上下文长度、Tool Calling、结构化输出和延迟。每个模型池单独设置并发、RPM、TPM 三道闸门，池与池之间可以做隔离，避免一个租户的批量任务把交互式任务的配额吃光。

租户配额建议做成“权重 + 上限”两层：

- 权重：付费租户权重高，免费租户权重低，通过加权公平队列分配消费机会；
- 上限：任何单租户最多使用集群 20% 的 Worker 和模型并发，防止噪声邻居；
- 预算：按天或按月限制 Token 消耗，超额后降级到小模型或排队。

举个扩容例子：如果模型并发从 100 提到 160，单任务仍然是 5 次调用、每次 2 秒，那么模型侧上限从 10 任务/秒提到 16 任务/秒，在途 Agent 从 300 提到 480，Worker 理论下限从 30 提到 48。这个计算可以直接回答“老板要扩到 800 QPS，你怎么办”：

- 800 QPS 只是接入层的峰值，真正要扩的是模型并发和配额；
- 如果业务只要求每秒完成 16 个任务，其余可以排队，那么 160 并发、约 48 个 Worker 就够；
- 如果业务要求 800 个任务都立刻执行，需要 800 × 30 = 24000 个在途 Agent，对应 4000 个 LLM 并发，这已经不是加机器能解决的，必须重新讨论产品承诺和排队策略。

把“接入 QPS”和“完成吞吐”分开说，是这道题最容易被面试官记住的地方。

## 十三、面试怎么答：90 秒版本 + 追问链

如果面试官只给你两分钟，可以按这个顺序回答：

> 这题我会先区分接入并发、Agent 并发和模型并发。500 QPS、30 秒，如果同步执行就是 15000 个并发任务，所以接入层必须异步化：创建 task_id 落库，通过 Outbox 消息表保证数据库和 MQ 一致，返回 202，前端用 SSE 或轮询拿结果。
>
> 执行层用 Worker 消费 MQ，但要按模型配额做有界并发。按 100 个模型并发、每次 2 秒、每任务 5 次调用算，模型上限是每秒 10 个任务，对应大约 300 个在途 Agent；每个 Worker 跑 10 个的话，理论 30 个 Worker，再加余量。接入来 500 个每秒，多出来的只能排队，所以要有优先级、租户配额、队列等待监控和过载拒绝，扩 Worker 不能突破模型配额。
>
> 可靠性上，任务要有状态机、租约和 Fencing Token，Tool 调用要有幂等键，Graph 用 Checkpoint 断点续跑。最后用队列等待、TTFT、Token 吞吐和 429 比例驱动扩缩容。

常见的追问可以这样接：

- **为什么不用线程池直接跑？** 30 秒长任务会占满请求线程和连接，同步接口无法承载 500 QPS；线程池只能控制并发，解决不了生命周期和下游配额。
- **MQ 积压了怎么办？** 先判断是消费能力不足还是模型配额不足；Worker 可以按队列长度扩，模型配额不够只能限流、分流、换模型或降级。
- **消息重复消费怎么办？** 条件更新抢执行权 + 租约 + Fencing Token + Tool 幂等键，四件套缺一不可。
- **模型 429 怎么处理？** 区分限流、配额和故障，读 Retry-After，做退避、换账号池或降级，不要无脑重试。
- **为什么不用 CPU 扩容？** Worker 大部分时间在等 LLM 和 Tool，CPU 低但队列可能已经爆了，应该看队列长度和等待时间。
- **怎样保证不重复扣款？** Checkpoint 不管外部副作用，必须由 Tool 侧按幂等键保证。

### 13.1 追问链速查表

| 面试官追问 | 不推荐回答 | 更好的回答 |
|---|---|---|
| 为什么不能同步跑？ | “加线程池就行” | 30 秒任务会占满请求线程和连接，网关先超时；执行生命周期必须与 HTTP 解耦 |
| 500 QPS 要多少 Worker？ | 直接报一个拍脑袋数字 | 先算模型吞吐 10 任务/秒，再按 30 秒在途时间算 300 个在途 Agent，约 30 个 Worker 起步 |
| MQ 能解决 5000 QPS 吗？ | “能，MQ 就是削峰的” | 只能吸收短时脉冲；持续生产大于消费时积压线性增长，要配合限流、扩容和拒绝 |
| Outbox 会不会重复发消息？ | “不会，事务保证只发一次” | 至少一次投递，Relay 宕机可能重复；消费端靠条件更新、租约和幂等键兜底 |
| 进程内 Semaphore 够吗？ | “每个 Worker 限 50 就行” | 它只管单机，集群总并发是 50 × Worker 数；全局配额要放 Gateway 或 Redis |
| 模型 429 怎么办？ | “重试三次” | 区分限流、配额和故障；读 Retry-After，退避、换池或降级，避免重试风暴 |
| Worker 挂了任务怎么办？ | “MQ 会重投” | 租约过期重投 + Fencing Token 防旧 Worker 覆盖 + Checkpoint 续跑 + Tool 幂等 |
| 为什么要 SSE 网关？ | “Worker 直接推给前端” | Worker 可任意扩缩、重启，事件要经独立网关，支持重连补发 |
| 800 QPS 怎么扩？ | “Worker 数量乘 1.6” | 先看瓶颈：队列、TTFT、Token 吞吐、429；扩模型配额和 Worker 要联动 |

### 13.2 三个最容易答错的点

第一，**把接入 QPS 当成完成吞吐**。这是整道题最大的坑。接入层加机器可以接住 5000 QPS，但如果模型每秒只能完成 10 个任务，队列一定会涨。面试时主动把“完成吞吐”算出来，比背十篇八股文都有用。

第二，**以为 MQ 可以无限削峰**。MQ 只是缓冲区，不是免费容量。队列无限堆积的结果是任务等待几小时、全部超时、重试又把队列放大。必须有最大队列长度、最大等待时间、优先级和过载拒绝。

第三，**以为 Checkpoint 等于幂等**。Checkpoint 保存的是工作流状态，能让 Agent 从中间节点继续跑；但支付、下单、发邮件这些外部副作用，必须由幂等键和下游系统保证只发生一次。两者是互补关系，不是二选一。

## 十四、总结

高并发 Agent 服务的设计，本质上是在处理“慢、贵、长、不可靠”四个字：

- 慢：LLM 和 Tool 的延迟不可控，所以接入与执行解耦；
- 贵：模型并发和 Token 有限，所以要做全局有界并发和配额；
- 长：任务生命周期远超 HTTP 请求，所以要有状态机、租约和 Checkpoint；
- 不可靠：消息会重复、Worker 会挂、Tool 会超时，所以要有幂等和补偿。

把这句话记住就够了：

> **接入层负责快速收单，MQ 负责排队削峰，Worker 负责执行，Resource Gateway 负责守住模型和 Tool 的配额，State Store 负责让任务挂掉还能接着跑。**

### 附：关键数字速记

| 项目 | 计算 | 结果 |
|---|---|---|
| 立刻执行全部任务所需并发 | 500 QPS × 30s | 15000 个在途 Agent |
| 模型调用吞吐上限 | 100 并发 ÷ 2s | 50 次 LLM 调用/秒 |
| 任务完成吞吐上限 | 50 ÷ 5 次/任务 | 10 个任务/秒 |
| 打满模型配额所需在途 Agent | 10 任务/秒 × 30s | 300 个 |
| 理论 Worker 下限 | 300 ÷ 10 Agent/Worker | 30 个 |
| 5000 QPS 持续 10 秒的积压 | (5000 - 10) × 10 | 49900 个任务 |
| 清空上述积压所需时间 | 49900 ÷ 10 | 约 83 分钟 |
| 模型并发扩到 160 后的任务吞吐 | 160 ÷ 2 ÷ 5 | 16 个任务/秒 |

最后留一个问题：如果老板要求你把 500 QPS 的 Agent 平台扩到 2000 QPS，但模型供应商最多只给 200 个并发，你会先动架构的哪一层？欢迎在评论区说说你的方案。
