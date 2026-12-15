---
title: Java 线程池深度解析：七大参数、执行流程、线程数配置、拒绝策略与线上调优
date: 2026-12-15
series: 后端并发控制
tags: [Java, 线程池, 并发编程, 面试, 后端]
summary: 线程池调优不是把线程数调大，而是在 CPU、内存、等待时间、下游承载和 SLA 之间找平衡。七大参数、执行流程、拒绝策略、动态调优与 OOM 一次讲透。
titleVariants:
  csdn: Java 线程池七大参数详解：执行流程、线程数配置、拒绝策略与线上调优
  juejin: 面试被追问了 10 个线程池问题，我把七大参数到线上调优整理成一篇
  zhihu: Java 线程池的核心参数和执行流程是什么？线程数到底该怎么设置？
  cnblogs: Java 线程池深度解析：七大参数、执行流程、线程数配置与拒绝策略
  cto: Java 线程池实战：七大参数、线程数配置、拒绝策略与线上动态调优
  oschina: 从七大参数到线上调优：Java 线程池一次讲透
  wechat: 线程池别再乱配了：七大参数、线程数配置与线上调优一次讲透
  xhs: 线程池参数别乱配！面试必问
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, oschina, wechat, xhs]
---

线程池是 Java 后端面试中非常重要的一块。它表面上考的是 `ThreadPoolExecutor` 的七大参数，但面试官通常不会只让你背参数，而是会沿着下面这条链路一直追问：

1. 为什么需要线程池？直接创建线程有什么问题？
2. 线程池七大参数分别是什么？参数之间如何协同？
3. 核心线程数、最大线程数、队列容量到底应该怎么设置？
4. CPU 密集型和 I/O 密集型任务有什么区别？
5. 任务提交后，线程池内部究竟按照什么顺序执行？
6. 四种拒绝策略分别是什么？业务中如何选择？
7. 线程池如何动态调整？如何验证参数是否合理？
8. 线程池会不会 OOM？如何避免？
9. `execute()` 和 `submit()` 有什么区别？Future 中的异常如何处理？
10. 电商、微服务、Agent 并发调用工具时，如何设计线程池隔离？

核心观点：

**线程池参数调优不是简单地把线程数调大，而是在 CPU、内存、任务等待时间、下游服务承载能力和业务 SLA 之间寻找平衡。**

在企业级后端系统中，我们通常不会只创建一个全局线程池处理所有业务，而是按照任务类型、业务重要程度和下游资源进行隔离，再结合监控数据动态调整。

## 一、为什么需要线程池？线程池解决了什么问题？
### 1. 为什么 Java 后端需要多线程？
先从一个实际业务场景理解。

假设一个电商系统收到用户下单请求，需要执行：

```text
用户下单
   |
   +----> 创建订单
   |
   +----> 扣减库存
   |
   +----> 计算优惠
   |
   +----> 发送消息
   |
   +----> 生成订单通知
```

如果所有操作都串行执行：

```java
createOrder();
deductInventory();
calculateDiscount();
sendMessage();
sendNotification();
```

假设每个操作耗时：

| 操作 | 耗时 |
|-|-|
| 创建订单 | 30ms |
| 扣减库存 | 50ms |
| 计算优惠 | 40ms |
| 发送消息 | 80ms |
| 发送通知 | 100ms |
| 总计 | 300ms |

那么整个流程可能需要 300ms。

如果其中一些任务没有严格的先后依赖，就可以并发执行：

```text
                 创建订单
                    |
                    v
                 主流程

扣减库存 ---------+
计算优惠 ---------+----> 并发执行
发送消息 ---------+
发送通知 ---------+
```

这样可以缩短整体等待时间。

当然，真实下单流程中库存扣减、优惠计算和订单状态之间可能存在依赖关系，不能为了并发而破坏业务一致性。并发的前提是任务之间具备合理的依赖边界。

### 2. 为什么不直接每次都 new Thread？
例如：

```java
public void doBusiness() {

    new Thread(() -> {
        // 执行业务任务
    }).start();

}
```

这种写法简单，但在高并发场景下存在几个问题。

**问题一：线程创建和销毁有开销。**

线程不是普通 Java 对象。创建线程涉及操作系统线程资源分配、栈空间分配、线程调度等成本。

**问题二：线程数量不可控。**

假设每秒有 1000 个请求，每个请求都创建 5 个线程，那么短时间内可能产生大量线程。

线程过多会带来：

- 操作系统调度开销增加；
- 线程上下文切换频繁；
- 每个线程需要占用一定的栈内存；
- CPU 时间被大量线程竞争；
- 可能触发 `OutOfMemoryError: unable to create native thread`。

**问题三：缺乏统一的任务管理能力。**

直接创建线程很难统一管理：

- 最大并发量；
- 任务排队；
- 任务取消；
- 异常处理；
- 线程命名；
- 优雅关闭；
- 拒绝策略；
- 监控指标。

### 3. 线程池解决的核心问题
线程池本质上是一个线程和任务的管理器。

![线程池整体结构：任务提交方 → ThreadPoolExecutor（核心线程、非核心线程、任务阻塞队列、拒绝策略）→ 工作线程执行任务](/images/threadpool-structure.png)

线程池的主要价值：

1. **线程复用**：减少线程频繁创建和销毁的开销。
2. **并发控制**：限制同时执行的任务数量。
3. **任务缓冲**：通过阻塞队列暂存任务。
4. **过载保护**：达到处理能力上限时触发拒绝策略。
5. **统一管理**：提供任务提交、关闭、监控和异常处理能力。

这里有一个非常重要的认知：

**线程池不仅是为了提高性能，也是为了控制系统资源，避免流量过大时无限制地消耗线程和内存。**

## 二、ThreadPoolExecutor 七大核心参数
Java 中最核心的线程池实现类是：

```text
java.util.concurrent.ThreadPoolExecutor
```

它的构造方法包含七个参数：

```java
public ThreadPoolExecutor(
    int corePoolSize,
    int maximumPoolSize,
    long keepAliveTime,
    TimeUnit unit,
    BlockingQueue<Runnable> workQueue,
    ThreadFactory threadFactory,
    RejectedExecutionHandler handler
)
```

七大参数如下：

| 参数 | 含义 | 主要作用 |
|-|-|-|
| `corePoolSize` | 核心线程数 | 维持的核心工作线程数量 |
| `maximumPoolSize` | 最大线程数 | 线程池允许创建的最大工作线程数 |
| `keepAliveTime` | 空闲存活时间 | 非核心线程空闲多久后回收 |
| `unit` | 时间单位 | 指定 keepAliveTime 的单位 |
| `workQueue` | 工作队列 | 暂存等待执行的任务 |
| `threadFactory` | 线程工厂 | 创建线程、设置名称和属性 |
| `handler` | 拒绝策略 | 线程池无法接收任务时如何处理 |

下面逐个讲清楚。

### 1. corePoolSize：核心线程数
核心线程数表示线程池中希望长期维持的工作线程数量。

例如：

```java
corePoolSize = 8;
```

表示线程池通常会维持 8 个核心工作线程。

这里需要注意一个细节：

**核心线程不代表线程池创建时就立即创建。**

默认情况下，ThreadPoolExecutor 是在有任务提交时逐步创建核心线程的。

如果希望线程池初始化时就创建核心线程，可以调用：

```java
executor.prestartAllCoreThreads();
```

核心线程数主要决定线程池的基础处理能力。

假设有 8 个核心线程：

```text
ThreadPoolExecutor
   |
   +-- Worker-1
   +-- Worker-2
   +-- Worker-3
   +-- Worker-4
   +-- Worker-5
   +-- Worker-6
   +-- Worker-7
   +-- Worker-8
```

当任务到来时，这些线程可以并发执行任务。

### 2. maximumPoolSize：最大线程数
最大线程数表示线程池允许创建的最大工作线程数量。

例如：

```java
corePoolSize = 8;
maximumPoolSize = 20;
```

那么线程池最多可以有 20 个工作线程。

为什么需要最大线程数？

因为核心线程数可能不足以应对突发流量。

假设：

- 8 个核心线程正在执行任务；
- 工作队列已经满了；
- 又有新的任务提交。

这时线程池可以继续创建非核心线程，直到达到最大线程数 20。

因此，最大线程数提供了一定的突发流量处理能力。

但需要特别强调：

**最大线程数并不是线程池一开始就创建的线程数，也不是线程池始终维持的线程数。**

它只是允许创建的上限。

### 3. keepAliveTime：非核心线程空闲存活时间
假设：

```java
corePoolSize = 8;
maximumPoolSize = 20;
keepAliveTime = 60;
unit = TimeUnit.SECONDS;
```

如果突发流量导致线程池创建了 20 个线程，等流量下降后，超过核心线程数的线程会逐渐空闲。

那么这些非核心线程空闲 60 秒后，就可以被回收。

```text
高峰期：

20 个工作线程
      |
      v
流量下降
      |
      v
多出来的 12 个线程空闲
      |
      v
空闲超过 60 秒
      |
      v
回收非核心线程
      |
      v
保留 8 个核心线程
```

默认情况下，核心线程不会因为超过 keepAliveTime 而被回收。

但是可以通过：

```java
executor.allowCoreThreadTimeOut(true);
```

让核心线程也可以在空闲超时后被回收。

这适合一些低频、资源敏感、允许线程重新创建的任务场景。

### 4. unit：时间单位
它只是 keepAliveTime 的时间单位，例如：

```text
TimeUnit.SECONDS
TimeUnit.MILLISECONDS
TimeUnit.MINUTES
```

一般设置秒级或分钟级即可，具体根据业务流量变化决定。

### 5. workQueue：工作队列
工作队列是线程池非常关键的参数。

它负责保存已经提交、但暂时没有工作线程执行的任务。

例如：

```java
new LinkedBlockingQueue<>(1000);
```

表示工作队列最多可以存放 1000 个等待执行的任务。

常见的阻塞队列如下：

| 队列 | 特点 | 适用场景及风险 |
|-|-|-|
| `ArrayBlockingQueue` | 有界数组队列 | 容量明确，内存可控 |
| `LinkedBlockingQueue` | 链表队列 | 可设置容量；不设置时近似无界 |
| `SynchronousQueue` | 不存储任务 | 任务必须直接交给工作线程 |
| `PriorityBlockingQueue` | 优先级队列 | 按优先级执行，不是普通 FIFO |
| `DelayQueue` | 延迟队列 | 适用于延迟任务 |

我在企业级服务中通常更倾向于使用**有界队列**。

原因是无界队列有一个很大的风险：

如果任务提交速度长期超过任务处理速度，队列会持续积压，最终可能占用大量堆内存，导致 OOM。

例如：

```java
new LinkedBlockingQueue<>();
```

这个构造方式默认容量接近 `Integer.MAX_VALUE`，实际效果接近无界队列。

它还有一个容易被忽略的影响：

**使用无界队列时，线程池通常不会因为队列满而创建超过核心线程数的线程。**

所以即使你设置：

```java
corePoolSize = 8;
maximumPoolSize = 100;
```

只要无界队列还能接收任务，线程池通常也不会扩展到 100 个线程。

### 6. threadFactory：线程工厂
线程工厂负责创建线程。

默认线程工厂会创建普通工作线程，但在生产项目中，我们通常会自定义线程工厂。

例如：

```java
ThreadFactory factory = new ThreadFactory() {

    private final AtomicInteger counter =
            new AtomicInteger(1);

    @Override
    public Thread newThread(Runnable r) {

        Thread thread = new Thread(
                r,
                "order-worker-" + counter.getAndIncrement()
        );

        thread.setDaemon(false);

        return thread;
    }
};
```

为什么要自定义？

主要有三个原因：

1. **线程命名**：便于通过线程 Dump 定位问题。
2. **线程属性**：可以统一设置 daemon、优先级等属性。
3. **排障能力**：不同业务线程池使用不同前缀，便于监控和日志分析。

例如：

```text
order-worker-1
order-worker-2
payment-worker-1
inventory-worker-1
```

在线上排查 CPU 飙高、线程阻塞、死锁等问题时，线程名称非常有价值。

### 7. handler：拒绝策略
当线程池无法接收新任务时，就会触发拒绝策略。

一般来说，是线程池已经达到最大线程数，并且工作队列也无法再接收任务。

JDK 提供四种常见拒绝策略：

| 策略 | 行为 | 特点 |
|-|-|-|
| `AbortPolicy` | 抛出 RejectedExecutionException | 默认策略，明确暴露过载 |
| `CallerRunsPolicy` | 由提交任务的线程执行 | 通过降低提交速度形成反压 |
| `DiscardPolicy` | 直接丢弃新任务 | 不抛异常，容易静默丢任务 |
| `DiscardOldestPolicy` | 丢弃队列最早的任务，再尝试提交新任务 | 可能损失已排队的旧任务 |

这四种策略后面还会详细讲，尤其是业务中应该如何选择。

## 三、线程池七大参数是如何协同工作的？
只知道七个参数还不够，真正重要的是理解它们之间的关系。

我们假设创建一个线程池：

```java
ThreadPoolExecutor executor =
        new ThreadPoolExecutor(
                8,                      // 核心线程数
                20,                     // 最大线程数
                60,                     // 空闲存活时间
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(100),
                Executors.defaultThreadFactory(),
                new ThreadPoolExecutor.AbortPolicy()
        );
```

它的配置含义是：

- 核心线程数 8；
- 最大线程数 20；
- 队列最多缓存 100 个等待任务；
- 当线程池线程达到 20 个且队列已满时，拒绝新任务；
- 非核心线程空闲 60 秒后回收。

### 1. 核心执行规则
ThreadPoolExecutor 的任务提交逻辑有一个非常重要的顺序：

![线程池提交任务后的核心决策流程](/images/threadpool-flow.png)

一句话记忆：

**先创建核心线程，再尝试入队；队列满了，再创建非核心线程；线程数达到最大值且队列也满了，最后执行拒绝策略。**

这也是线程池七大参数之间最重要的协同关系。

### 2. 用具体例子理解任务提交过程
假设：

```java
corePoolSize = 2;
maximumPoolSize = 4;
workQueue = new ArrayBlockingQueue<>(2);
```

现在连续提交 7 个任务，每个任务执行时间都比较长。

**任务提交过程模拟**

```text
提交任务 1
Worker-1
创建核心线程，执行任务 1
提交任务 2
Worker-2
创建核心线程，执行任务 2
提交任务 3、4
队列
任务 3、4 进入等待队列
提交任务 5
Worker-3
队列已满，创建非核心线程执行任务 5
提交任务 6
Worker-4
创建最后一个非核心线程执行任务 6
提交任务 7
拒绝
队列已满，线程数达到最大值，触发拒绝策略
```

这里可以看到：

- 核心线程数控制常规并发执行能力；
- 队列容量控制等待任务的缓冲能力；
- 最大线程数控制突发扩容上限；
- 拒绝策略控制系统过载时的行为。

### 3. 为什么线程池不是先创建最大线程数？
这是一个很容易被问到的追问。

假设：

```java
corePoolSize = 8;
maximumPoolSize = 100;
workQueue = new LinkedBlockingQueue<>(1000);
```

很多人认为线程池最多可以创建 100 个线程，所以高并发时会自动扩容到 100 个。

其实不一定。

因为线程池会先尝试将任务放入队列。只有队列满了，才会尝试创建非核心线程。

所以如果队列容量很大，线程池可能长期只运行 8 个核心线程。

**线程池的扩容机制实际上由核心线程数、队列容量和最大线程数共同决定。**

## 四、线程数到底怎么设置？CPU 密集型和 I/O 密集型
面试官可能问：

- CPU 密集型任务应该设置多少线程？
- I/O 密集型任务应该设置多少线程？
- 为什么 I/O 密集型可以设置更多线程？
- 核心线程数是不是等于 CPU 核数？
- 项目中你是如何计算的？

先明确一个原则：

**线程池线程数不是凭感觉设置的，而是根据任务类型、CPU 核数、任务执行时间、等待时间、下游容量和目标吞吐量共同决定的。**

### 1. CPU 密集型任务
CPU 密集型任务的特点是：

大部分时间都在进行计算，几乎不需要等待外部资源。

例如：

- 图片压缩、图像处理；
- 大量数学计算；
- 数据加密、解密；
- 大规模排序；
- 复杂算法计算；
- 本地数据处理。

假设机器有 8 个 CPU 核心。

如果创建 100 个线程同时执行纯计算任务，会发生什么？

因为 CPU 核心只有 8 个，大部分线程无法同时运行，只能等待 CPU 调度。

线程过多会导致：

- 上下文切换增加；
- 线程调度成本增加；
- CPU 缓存命中率可能下降；
- 线程栈内存占用增加。

所以 CPU 密集型任务通常建议：

$$[ N \approx CPU核心数 + 1 ]$$

例如 8 核机器：

```java
corePoolSize = 9;
maximumPoolSize = 9;
```

为什么有时会加 1？

因为少量线程可能由于缺页、系统调用等原因短暂阻塞，多一个线程有机会利用这些空闲时间。

但这只是经验起点，不是绝对公式。

对于严格的纯计算任务，8 核机器从 8 个工作线程开始测试也完全合理。

### 2. I/O 密集型任务
I/O 密集型任务的特点是：

任务执行过程中经常需要等待外部资源。

例如：

- HTTP/RPC 调用；
- 数据库查询；
- Redis 操作；
- 文件读写；
- 消息队列消费；
- 调用第三方 API。

假设一个任务总耗时 100ms：

- CPU 真正执行代码 10ms；
- 等待数据库、网络等 I/O 90ms。

那么线程在大部分时间里并没有占用 CPU。

这时候，如果只有 8 个线程，可能大量时间都在等待 I/O，CPU 利用率反而不高。

因此 I/O 密集型任务可以使用比 CPU 核数更多的线程。

常见的经验公式：

$$[ N = CPU核心数 \times \frac{1 + W/C}{} ]$$

其中：

- (W)：平均等待时间；
- (C)：平均 CPU 计算时间。

也就是：

$$[ N = CPU核心数 \times \frac{总耗时}{CPU计算耗时} ]$$

例如：

- CPU 核数：8；
- CPU 计算时间：10ms；
- I/O 等待时间：90ms。

那么：

$$[ N = 8 \times \frac{10+90}{10}=80 ]$$

可以从 80 个线程附近开始测试。

但注意，这个公式只是一个估算起点。它假设任务具有相对稳定的执行和等待比例，并没有考虑数据库连接池、下游限流、内存、任务到达分布等约束。

### 3. CPU 密集型与 I/O 密集型对比
| 维度 | CPU 密集型 | I/O 密集型 |
|-|-|-|
| 主要耗时 | CPU 计算 | 等待外部资源 |
| 线程数起点 | 接近 CPU 核数 | 可以明显大于 CPU 核数 |
| 线程过多的风险 | 上下文切换 | 内存占用、下游过载 |
| 典型场景 | 加密、压缩、计算 | RPC、数据库、文件操作 |
| 调优重点 | CPU 利用率、上下文切换 | 等待时间、吞吐量、下游容量 |

### 4. 一个更准确的线程数估算方式
例如一个订单服务需要调用数据库：

```text
线程池：100 个工作线程
数据库连接池：20 个连接
```

即使线程池允许 100 个任务并发执行，数据库连接池也只有 20 个连接。

那么可能出现：

```text
100 个业务线程
   |
   +-- 20 个线程获得数据库连接
   |
   +-- 80 个线程等待连接
```

这时候继续增加线程池线程数，不一定能提高吞吐量，反而可能加剧线程堆积。

所以线程数需要受这些约束：

- CPU 核数；
- 数据库连接池容量；
- HTTP/RPC 客户端连接池；
- 下游服务最大并发量；
- 单个任务的平均执行时间；
- 系统允许的排队延迟；
- 每个线程的内存成本。

**线程池的并发上限不能脱离下游系统的承载能力单独设置。**

## 五、线程池参数在项目中应该怎么配置？
假设我们开发一个电商后端服务，包含三个任务类型：

1. 订单核心业务任务；
2. 第三方 HTTP 接口调用；
3. 图片处理任务。

这三个任务的资源特征不同，不应该全部共用同一个线程池。

### 1. 为什么要进行线程池隔离？
假设只有一个全局线程池：

```text
Global ThreadPool
    |
    +-- 订单任务
    +-- 支付任务
    +-- 第三方 HTTP 请求
    +-- 图片处理任务
    +-- 日志任务
```

现在第三方服务出现故障，HTTP 请求全部卡住。

线程池中的工作线程都被占用，后续订单、支付任务也无法执行。

这就出现了典型的线程池资源竞争。

因此我们需要按照业务和资源类型进行隔离：

![业务线程池隔离方案：订单 / RPC / 计算 / 异步通知四类专属线程池](/images/threadpool-isolation.png)

这样，即使图片处理任务大量堆积，也不会直接占满订单核心线程池。

但要注意，线程池隔离只能隔离线程资源。如果多个线程池仍然共享同一个数据库连接池、HTTP 连接池或 CPU 资源，依然可能发生下游资源争抢。因此需要配合连接池隔离、限流和超时控制。

### 2. 一个实际配置示例
```java
@Configuration
public class ThreadPoolConfig {

    @Bean("orderExecutor")
    public ThreadPoolExecutor orderExecutor() {

        return new ThreadPoolExecutor(
                8,
                16,
                60,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(200),
                namedThreadFactory("order-worker"),
                new ThreadPoolExecutor.AbortPolicy()
        );
    }

    @Bean("ioExecutor")
    public ThreadPoolExecutor ioExecutor() {

        return new ThreadPoolExecutor(
                16,
                64,
                60,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(500),
                namedThreadFactory("io-worker"),
                new ThreadPoolExecutor.AbortPolicy()
        );
    }

    @Bean("computeExecutor")
    public ThreadPoolExecutor computeExecutor() {

        int cpu = Runtime.getRuntime()
                .availableProcessors();

        return new ThreadPoolExecutor(
                cpu,
                cpu,
                0,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(100),
                namedThreadFactory("compute-worker"),
                new ThreadPoolExecutor.AbortPolicy()
        );
    }

    private ThreadFactory namedThreadFactory(String prefix) {

        AtomicInteger counter = new AtomicInteger(1);

        return task -> new Thread(
                task,
                prefix + "-" + counter.getAndIncrement()
        );
    }
}
```

这里的参数只是示例，不是通用生产配置。

尤其是订单线程池、I/O 线程池的具体数值，必须根据压测和线上监控调整。

### 3. 为什么生产环境通常不建议直接使用 Executors 创建线程池？
JDK 提供了一些快捷工厂方法：

```java
Executors.newFixedThreadPool(10);
Executors.newCachedThreadPool();
Executors.newSingleThreadExecutor();
```

这些方法使用起来很方便，但生产环境需要注意它们的底层队列或线程数设计。

| 方法 | 主要实现 | 潜在风险 |
|-|-|-|
| `newFixedThreadPool` | 固定线程数 + 近似无界队列 | 任务持续积压可能导致 OOM |
| `newSingleThreadExecutor` | 单线程 + 近似无界队列 | 处理速度不足时队列持续增长 |
| `newCachedThreadPool` | 近似无界最大线程数 + SynchronousQueue | 突发流量可能创建大量线程 |
| `newScheduledThreadPool` | 定时线程池 | 定时任务持续堆积也需要治理 |

所以企业项目中通常更推荐显式使用 `ThreadPoolExecutor`，明确指定：

- 核心线程数；
- 最大线程数；
- 有界队列容量；
- 拒绝策略；
- 线程工厂。

## 六、工作队列容量应该怎么设置？
线程数是一个维度，队列容量是另一个非常重要的维度。

很多人只关注核心线程数和最大线程数，却忽略了队列容量。实际上，队列容量直接影响系统的排队时间和内存占用。

### 1. 队列太小有什么问题？
假设：

```java
corePoolSize = 8;
maximumPoolSize = 16;
workQueue = new ArrayBlockingQueue<>(10);
```

当突发流量稍微增加时，队列很快就会满，线程池频繁创建非核心线程。

如果最大线程数也很快达到，就会触发拒绝策略。

这可能导致拒绝率较高。

### 2. 队列太大有什么问题？
假设：

```java
corePoolSize = 8;
maximumPoolSize = 16;
workQueue = new ArrayBlockingQueue<>(100000);
```

任务提交速度大于处理速度时，大量任务进入队列。

虽然线程池没有立即拒绝任务，但任务可能排队几十秒甚至几分钟。

这会造成：

- 请求响应时间增加；
- 任务超时；
- 用户体验变差；
- 大量任务对象占用堆内存；
- 下游服务恢复后仍要处理积压任务；
- 系统出现延迟雪崩。

所以，队列容量不能只看“能容纳多少任务”，还要看“任务最多允许等待多久”。

### 3. 通过任务等待时间估算队列容量
我们可以用一个简单的排队估算思路：

$$[ Q \approx \lambda \times W_q ]$$

其中：

- (Q)：平均排队任务数量；
- $(\lambda)$：任务到达速率，单位是任务/秒；
- $(W_q)$：任务平均排队时间，单位是秒。

例如：

- 每秒到达 200 个任务；
- 允许平均排队 0.5 秒。

那么：

$$[ Q \approx 200 \times 0.5 = 100 ]$$

可以从 100 个左右的排队任务开始评估。

但这是平均排队量的估算，不是队列容量的精确公式。实际还要考虑流量突发、服务时间分布、线程数、任务大小和延迟分位数。

### 4. 更实用的队列容量设计思路
假设某个业务：

- 正常每秒 100 个任务；
- 峰值每秒 300 个任务；
- 线程池有 20 个工作线程；
- 每个任务平均执行 50ms。

理论上，20 个线程的平均处理能力约为：

$$[ \frac{20}{0.05}=400 \text{ 个任务/秒} ]$$

正常情况下处理能力大于任务到达速率。

但是如果下游服务变慢，任务执行时间从 50ms 增加到 200ms：

$$[ \frac{20}{0.2}=100 \text{ 个任务/秒} ]$$

峰值仍然是 300 个任务/秒，这时每秒就会积压约 200 个任务。

如果队列容量是 1000，那么积压任务可能很快达到上限。

因此，线程池队列容量还应该与业务 SLA 结合。

例如，某个任务要求 1 秒内完成，那么排队等待就不能占用掉大部分 1 秒预算。

**企业实践中，我更倾向于使用有界队列，并将排队等待时间、队列长度和拒绝率作为重点监控指标，而不是单纯追求大队列。**

## 七、四种拒绝策略：业务中到底应该怎么选择？
当线程池达到最大处理能力，并且队列也满了，就需要拒绝策略处理新任务。

JDK 提供四种原生策略。

### 1. AbortPolicy：直接抛异常
```java
new ThreadPoolExecutor.AbortPolicy()
```

当任务无法提交时：

```java
throw new RejectedExecutionException();
```

优点：

- 不会静默丢任务；
- 调用方可以感知过载；
- 方便进行异常处理和监控。

缺点：

- 如果调用方没有捕获异常，可能导致业务请求失败；
- 需要做好重试、降级或错误响应。

**适用场景：核心业务任务、不能静默丢失的任务。**

例如订单创建、支付处理等，可以明确拒绝请求并返回系统繁忙，而不是悄悄丢掉任务。

不过，支付等核心操作通常还需要持久化任务、幂等和可靠消息机制，不能仅依赖线程池保证可靠性。

### 2. CallerRunsPolicy：调用者执行
```java
new ThreadPoolExecutor.CallerRunsPolicy()
```

当线程池无法接收任务时，不再创建新线程，也不直接丢弃，而是让提交任务的线程自己执行任务。

例如：

```java
executor.execute(() -> {
    doBusiness();
});
```

如果触发 CallerRunsPolicy，那么当前调用 `execute()` 的线程就会执行 `doBusiness()`。

它的核心作用是形成反压。

例如：

```text
请求线程
   |
   | 提交任务
   v
线程池已满
   |
   v
请求线程自己执行任务
   |
   v
请求线程暂时无法继续提交任务
```

这样可以自然降低任务提交速度。

优点：

- 不会立即丢弃任务；
- 形成一定的反压；
- 实现简单。

缺点：

- 提交线程会被阻塞在任务执行上；
- 可能拖慢 HTTP 请求线程；
- 如果任务执行时间很长，可能导致请求超时；
- 某些任务可能在不合适的线程中执行。

尤其要注意：如果线程池已经关闭，JDK 的 CallerRunsPolicy 不会执行被拒绝的任务。

**适用场景：允许调用线程承担一部分执行压力，并且任务执行不会破坏调用方线程职责的场景。**

### 3. DiscardPolicy：直接丢弃新任务
```java
new ThreadPoolExecutor.DiscardPolicy()
```

当任务无法提交时，直接丢弃，不抛异常。

优点：

- 不会因为拒绝任务抛异常；
- 不需要额外处理逻辑。

缺点：

- 任务可能静默丢失；
- 调用方不知道任务没有执行；
- 很难保证业务完整性。

适用场景：

- 可以容忍丢失的非关键任务；
- 某些过期后没有执行价值的任务。

例如某些实时刷新、低优先级的非关键统计任务。

但如果使用，一定要增加丢弃计数和监控，否则线上任务丢失可能很难排查。

### 4. DiscardOldestPolicy：丢弃队列最早的任务
```java
new ThreadPoolExecutor.DiscardOldestPolicy()
```

它的行为是：

1. 丢弃队列头部的任务；
2. 重新尝试提交当前任务。

假设队列中：

```text
队列：

任务 A
任务 B
任务 C
```

此时新任务 D 到来，但队列已经满了。

DiscardOldestPolicy 会尝试丢掉队列最前面的任务 A，再将 D 放入队列。

```text
原队列：

A -> B -> C

提交 D

丢弃 A

新队列：

B -> C -> D
```

优点：

- 新任务有机会进入队列；
- 在某些场景下可以优先保留更新的任务。

缺点：

- 可能丢掉之前已经排队的业务任务；
- 如果没有处理任务丢弃事件，业务可能出现数据不一致。

适用场景：

- 任务具有时效性；
- 新任务明显比旧任务更有价值；
- 可以接受旧任务被丢弃。

### 5. 四种策略如何选择？
| 业务场景 | 建议策略 | 主要原因 |
|-|-|-|
| 订单、支付等核心任务 | AbortPolicy + 上层处理 | 明确感知过载 |
| 允许调用方承担压力的任务 | CallerRunsPolicy | 形成反压 |
| 可丢弃的非关键任务 | DiscardPolicy + 监控 | 保护核心资源 |
| 新数据覆盖旧数据的场景 | DiscardOldestPolicy 或自定义策略 | 优先保留新任务 |

在实际项目中通常不会认为某一种拒绝策略适用于所有业务。

更重要的是明确三个问题：

1. 任务能不能丢？
2. 任务能不能由调用线程执行？
3. 任务被拒绝后，业务应该重试、降级还是返回失败？

### 6. 自定义拒绝策略
例如我们希望：

- 记录拒绝任务；
- 记录线程池名称；
- 记录当前线程数和队列长度；
- 抛出业务可识别的异常。

可以自定义：

```java
public class CustomRejectHandler
        implements RejectedExecutionHandler {

    @Override
    public void rejectedExecution(
            Runnable task,
            ThreadPoolExecutor executor) {

        // 记录拒绝次数
        // 记录线程池状态
        // 记录队列长度
        // 记录任务类型

        if (executor.isShutdown()) {
            throw new RejectedExecutionException(
                    "线程池已经关闭"
            );
        }

        throw new RejectedExecutionException(
                "线程池任务已达到处理上限"
        );
    }
}
```

如果是需要可靠执行的任务，还可以在自定义拒绝逻辑中将任务转交到持久化队列、消息队列或其他可靠调度系统。

但是这里必须考虑：

- 转存是否成功；
- 如何避免重复执行；
- 如何保证幂等；
- 如何处理转存失败；
- 是否会形成新的过载点。

不能简单地把任务丢到另一个无界队列中，就认为解决了拒绝问题。

## 八、ThreadPoolExecutor 的底层执行流程：源码层面怎么理解？
前面讲的是逻辑流程，现在进一步看源码。

核心入口是：

```java
executor.execute(command);
```

### 1. execute() 的核心逻辑
下面是简化后的源码逻辑：

```java
public void execute(Runnable command) {

    if (command == null) {
        throw new NullPointerException();
    }

    int c = ctl.get();

    // 1. 当前线程数小于核心线程数
    if (workerCountOf(c) < corePoolSize) {

        if (addWorker(command, true)) {
            return;
        }

        c = ctl.get();
    }

    // 2. 核心线程数已满，尝试入队
    if (isRunning(c) && workQueue.offer(command)) {

        int recheck = ctl.get();

        // 3. 再次检查线程池状态
        if (!isRunning(recheck) &&
                remove(command)) {

            reject(command);

        } else if (workerCountOf(recheck) == 0) {

            addWorker(null, false);
        }

    }

    // 4. 队列满了，尝试创建非核心线程
    else if (!addWorker(command, false)) {

        // 5. 创建失败，执行拒绝策略
        reject(command);
    }
}
```

这里重点关注四个方法：

- `addWorker()`：创建 Worker 和工作线程；
- `workQueue.offer()`：尝试向任务队列添加任务；
- `remove()`：线程池状态发生变化时，尝试移除刚入队的任务；
- `reject()`：触发拒绝策略。

### 2. 为什么入队之后还要重新检查线程池状态？
假设线程池正在运行：

```text
任务提交
   |
   v
任务成功进入队列
```

但是刚刚入队后，线程池可能被其他线程调用：

```java
executor.shutdown();
```

那么就可能出现：

- 任务已经入队；
- 线程池已经不再接受新任务。

所以线程池需要重新检查状态。

如果线程池已经关闭，并且能够从队列中移除刚刚提交的任务，就执行拒绝策略。

这也是为什么线程池的提交逻辑不能简单理解成“核心线程满了就入队”。

### 3. ctl 是什么？
ThreadPoolExecutor 源码中有一个比较重要的字段：

```java
private final AtomicInteger ctl =
        new AtomicInteger(ctlOf(RUNNING, 0));
```

它将两个信息合并存储在一个整数中：

- 线程池运行状态；
- 当前工作线程数量。

通过位运算提取：

```text

workerCountOf(c)
runStateOf(c)
```

线程池主要有五种运行状态：

| 状态 | 含义 |
|-|-|
| RUNNING | 接收新任务，处理队列中的任务 |
| SHUTDOWN | 不再接收新任务，但继续处理队列中的任务 |
| STOP | 不接收新任务，也不继续正常处理队列任务，并尝试中断正在执行的任务 |
| TIDYING | 工作线程数量为 0，正在执行终止钩子 |
| TERMINATED | 线程池彻底终止 |

状态转换大致为：

```text
RUNNING
   |
   | shutdown()
   v
SHUTDOWN
   |
   v
TIDYING
   |
   v
TERMINATED
```

如果调用：

```java
shutdownNow();
```

则会进入 STOP 状态。

### 4. Worker 是什么？
ThreadPoolExecutor 内部有一个 Worker 类。

可以简单理解为：

**Worker 代表线程池中的一个工作执行单元，它持有实际的 Thread，并负责不断获取任务、执行任务。**

简化理解：

```java
final void runWorker(Worker w) {

    Thread wt = Thread.currentThread();

    Runnable task = w.firstTask;

    w.firstTask = null;

    while (task != null ||
            (task = getTask()) != null) {

        try {
            task.run();
        } finally {
            task = null;
        }
    }
}
```

Worker 执行完当前任务后，不会立即销毁线程，而是继续从队列中获取下一个任务。

这就是线程池复用线程的底层原因。

### 5. 工作线程什么时候退出？
当线程池中的线程没有任务可执行时，会调用类似 `getTask()` 的逻辑获取任务。

如果任务队列为空：

- 核心线程默认可以一直等待；
- 非核心线程等待超过 keepAliveTime 后，可以退出；
- 如果允许核心线程超时，核心线程也可以退出；
- 线程池进入关闭状态时，还会根据运行状态决定是否退出。

所以 keepAliveTime 主要控制的是空闲线程的回收机制。

## 九、execute() 和 submit() 有什么区别？
### 1. execute()：提交 Runnable
```java
executor.execute(() -> {
    doBusiness();
});
```

特点：

- 参数是 Runnable；
- 没有返回值；
- 不会返回 Future；
- 任务异常通常会交由工作线程的异常处理机制处理。

如果任务抛出未捕获异常，工作线程可能结束，线程池通常会根据需要创建新的 Worker 补充线程。

### 2. submit()：提交 Callable 或 Runnable
```java
Future<String> future = executor.submit(() -> {
    return "success";
});
```

submit 可以提交：

- Runnable；
- Callable。

它会返回 Future，可以获取任务执行结果。

例如：

```java
Future<Integer> future = executor.submit(() -> {
    return 100;
});

Integer result = future.get();
```

### 3. 两者核心区别
| 维度 | execute | submit |
|-|-|-|
| 参数 | Runnable | Runnable / Callable |
| 返回值 | void | Future |
| 获取任务结果 | 不直接支持 | 支持 |
| 异常处理 | 异常可到达工作线程的异常处理机制 | 异常通常保存在 Future 中 |
| 适用场景 | 不关心结果的任务 | 需要结果、状态、取消或异常的任务 |

## 十、Future 中的任务报错了会怎样？调用线程怎么拿到异常？
假设：

```java
Future<Integer> future = executor.submit(() -> {

    int result = 10 / 0;

    return result;
});
```

任务执行时会抛出：

```text
ArithmeticException: / by zero
```

这时会发生什么？

### 1. submit 为什么不会直接把异常抛给提交线程？
因为 `submit()` 提交任务后，通常会把任务包装成 FutureTask。

FutureTask 内部会捕获任务执行过程中的异常，并把它保存为任务的完成结果状态。

简化理解：

```text
提交线程
   |
   | submit()
   v
FutureTask
   |
   v
线程池 Worker
   |
   v
执行 Callable
   |
   v
抛出 ArithmeticException
   |
   v
FutureTask 捕获并保存异常
```

所以异常不会像 execute 那样直接作为工作线程未捕获异常向外传播。

### 2. 调用线程如何获取异常？
通过：

```text
try {

    Integer result = future.get();

} catch (ExecutionException e) {

    Throwable cause = e.getCause();

    // 获取任务真实异常
    cause.printStackTrace();

} catch (InterruptedException e) {

    Thread.currentThread().interrupt();

}
```

这里需要掌握两个异常：

- `ExecutionException`：任务执行失败时，get() 将其包装后抛出。
- `InterruptedException`：调用 get() 的线程在等待期间被中断。

真正的业务异常通常可以通过：

```text
e.getCause()
```

获取。

### 3. 如果不调用 Future.get() 会怎样？
```java
executor.submit(() -> {
    throw new RuntimeException("业务执行失败");
});
```

如果没有保存 Future，也没有调用 get，那么异常可能一直被封装在 FutureTask 内部。

不会像直接执行 Runnable 并抛出未捕获异常那样，明显地打印到工作线程的异常日志中。

因此，**submit 并不意味着任务异常会自动被日志系统记录。**

企业项目中通常会选择：

- 保存 Future，并统一收集执行结果；
- 使用 `CompletableFuture.whenComplete()`、`handle()` 等回调处理异常；
- 对不需要返回结果的任务，在任务内部统一捕获并记录异常；
- 封装统一的任务监控和异常上报机制。

### 4. execute 中抛异常，工作线程会怎样？
例如：

```java
executor.execute(() -> {
    throw new RuntimeException("execute error");
});
```

如果任务抛出未捕获异常：

1. 当前任务执行失败；
2. 异常会从工作线程的任务执行路径向外传播；
3. 当前 Worker 可能退出；
4. ThreadPoolExecutor 会根据运行状态和工作线程数量，尝试补充新的 Worker；
5. 异常可以通过线程的 UncaughtExceptionHandler 等机制处理。

所以要记住：

**submit 通常将异常封装在 Future 中；execute 的未捕获任务异常通常会暴露到工作线程的异常处理机制。**

## 十一、线程池参数可以动态调整吗？怎么调整？
可以。

ThreadPoolExecutor 提供了一些运行时调整参数的方法。

| 参数 | 调整方法 |
|-|-|
| 核心线程数 | `setCorePoolSize()` |
| 最大线程数 | `setMaximumPoolSize()` |
| 空闲存活时间 | `setKeepAliveTime()` |
| 核心线程超时回收 | `allowCoreThreadTimeOut()` |

例如：

```java
ThreadPoolExecutor executor = ...;

// 动态调整核心线程数
executor.setCorePoolSize(16);

// 动态调整最大线程数
executor.setMaximumPoolSize(32);

// 动态调整空闲线程存活时间
executor.setKeepAliveTime(
        120,
        TimeUnit.SECONDS
);
```

### 1. 动态调整需要注意什么？
第一，调整最大线程数和核心线程数时，要注意参数约束。

例如：

```java
executor.setMaximumPoolSize(10);
executor.setCorePoolSize(20);
```

这种设置是不合法的，因为最大线程数不能小于核心线程数。

第二，动态调整线程数不代表立即创建所有线程。

例如把核心线程数从 8 调整到 16，并不意味着立即创建 8 个新线程。线程池通常会在后续任务提交时逐步创建核心线程，也可以主动调用：

```java
executor.prestartAllCoreThreads();
```

第三，队列容量不是所有队列都能动态修改。

例如：

```java
new ArrayBlockingQueue<>(100);
```

它的容量是固定的，不能通过 ThreadPoolExecutor 的标准 setter 动态修改。

如果确实需要动态调整队列容量，通常需要重新设计队列或替换线程池，并处理好任务迁移和生命周期。

### 2. 企业项目如何实现动态线程池？
在实际项目中，可以设计一个线程池配置中心：

```text
配置中心
   |
   v
线程池配置管理服务
   |
   v
监听配置变化
   |
   v
更新 ThreadPoolExecutor
   |
   v
监控调整效果
```

例如：

```text
{
  "poolName": "orderExecutor",
  "corePoolSize": 8,
  "maximumPoolSize": 16,
  "keepAliveTime": 60,
  "queueCapacity": 200
}
```

当配置中心的核心线程数发生变化时，应用监听配置更新：

```java
executor.setCorePoolSize(newCoreSize);
executor.setMaximumPoolSize(newMaxSize);
```

需要注意：上面是配置表达形式，实际生产代码还要处理参数合法性、并发更新、队列容量变化和配置回滚。

### 3. 动态线程池应该监控哪些指标？
至少应该有：

| 指标 | 作用 |
|-|-|
| `poolSize` | 当前线程池线程数量 |
| `activeCount` | 当前活跃线程数量 |
| `corePoolSize` | 核心线程数 |
| `maximumPoolSize` | 最大线程数 |
| `largestPoolSize` | 历史最大线程数 |
| `queue.size()` | 当前排队任务数量 |
| `queue.remainingCapacity()` | 队列剩余容量 |
| `taskCount` | 累计提交任务数量的估计值 |
| `completedTaskCount` | 已完成任务数量 |
| 拒绝次数 | 判断线程池是否过载 |
| 任务执行耗时 | 判断任务处理是否变慢 |
| 任务等待耗时 | 判断队列是否积压 |

我认为尤其重要的是三个指标：

**活跃线程数、队列积压量、任务执行耗时。**

举个例子：

如果发现：

```text
活跃线程数：16
最大线程数：16
队列长度：200
队列容量：200
拒绝次数：持续增长
```

那么说明线程池已经接近或达到处理能力上限。

但不能直接得出“线程数不够”的结论。

还需要进一步分析：

- 是 CPU 使用率过高，还是线程大量等待 I/O？
- 是任务执行变慢，还是请求突然暴增？
- 是下游数据库变慢，还是 HTTP 接口超时？
- 是线程池容量不足，还是下游资源已经达到上限？

否则盲目增加线程数，可能让下游服务进一步过载。

## 十二、如何验证线程池参数是否合理？线上怎么调优？
如果面试官问：

> 你项目中线程池参数是怎么配置的？怎么证明这些参数合理？

我不建议回答“CPU 密集型设置 CPU 核数 + 1，I/O 密集型设置 CPU 核数 \* 2”。

因为这只是经验公式，并不能证明配置合理。

更好的回答是：**先确定业务目标，再通过压测、监控和线上灰度验证参数。**

### 1. 第一步：确定业务目标
例如某个异步任务服务：

- 正常任务量：100 TPS；
- 峰值任务量：300 TPS；
- 任务平均执行耗时：100ms；
- 任务 P99 执行耗时：300ms；
- 业务要求任务尽量在 1 秒内完成。

这些指标决定了线程池需要提供的吞吐能力和排队延迟。

### 2. 第二步：分析任务类型
先确认任务是：

- CPU 密集型；
- I/O 密集型；
- 混合型。

同时测量：

- CPU 计算耗时；
- I/O 等待耗时；
- 数据库连接等待时间；
- HTTP 连接等待时间；
- 任务整体执行耗时。

不要只使用一个总耗时来估算线程数。

### 3. 第三步：确定初始参数
假设：

- 8 核 CPU；
- I/O 密集型任务；
- 数据库连接池 30；
- 下游服务最大允许并发 50；
- 单任务平均执行时间 100ms。

可以先设置：

```java
corePoolSize = 16;
maximumPoolSize = 32;
queueCapacity = 200;
```

这只是一个初始实验配置。

为什么没有直接设置 80 个线程？

因为数据库连接池和下游服务的并发承载能力也需要考虑。

如果业务任务主要在等待数据库，那么线程池设置 80 也不一定能让数据库处理能力提高。

### 4. 第四步：进行压测
压测时至少关注以下指标：

| 指标 | 观察重点 |
|-|-|
| TPS/QPS | 吞吐量是否达到目标 |
| 平均响应时间 | 平均处理效率 |
| P95/P99 | 长尾延迟 |
| CPU 利用率 | 是否 CPU 饱和 |
| GC 情况 | 是否产生内存压力 |
| 活跃线程数 | 工作线程是否充分利用 |
| 队列长度 | 是否持续积压 |
| 拒绝次数 | 是否发生过载 |
| 下游响应时间 | 是否被数据库或 RPC 限制 |

建议逐步改变参数，而不是一次同时修改所有参数。

例如：

```text
实验 A：核心线程 8，最大线程 16，队列 100
实验 B：核心线程 16，最大线程 32，队列 100
实验 C：核心线程 16，最大线程 32，队列 200
实验 D：核心线程 24，最大线程 48，队列 200
```

对比每组配置的吞吐量、P99、拒绝率、CPU 和内存使用情况。

最终选择满足业务 SLA、资源消耗合理、在过载时行为可控的配置。

### 5. 第五步：线上灰度与持续调优
压测通过后，不建议直接全量修改。

更稳妥的做法是：

1. 先在测试环境验证；
2. 线上小流量灰度；
3. 观察活跃线程数、队列长度、拒绝次数；
4. 对比调整前后的 P95/P99 和吞吐量；
5. 确认下游服务没有被压垮；
6. 再逐步扩大流量；
7. 保留回滚配置。

**线程池调优最终不是追求线程数最大，而是追求系统在目标流量下稳定运行，并且在超出处理能力时能够有序降级。**

## 十三、线程池为什么会导致 OOM？如何避免？
这个问题经常和线程池参数、队列容量、拒绝策略一起考察。

主要有三类风险。

### 1. 无界队列导致堆内存 OOM
例如：

```java
ExecutorService executor =
        Executors.newFixedThreadPool(8);
```

这个线程池使用固定数量的工作线程，并使用近似无界的 LinkedBlockingQueue。

假设：

- 每秒提交 1000 个任务；
- 线程池每秒只能执行 500 个任务。

那么每秒净积压：

[ 1000 - 500 = 500 ]

如果这种情况持续 100 秒，就可能积压 50000 个任务。

每个任务对象如果平均持有 10KB 数据：

$$[ 50000 \times 10KB \approx 500MB ]$$

这还不包括队列节点、对象引用以及任务引用的其他业务对象。

所以可能导致：

```text
java.lang.OutOfMemoryError: Java heap space
```

解决方案：

- 使用有界队列；
- 设置合理的拒绝策略；
- 控制任务提交速率；
- 对任务进行限流；
- 避免任务对象持有大量不必要的数据。

### 2. 无界线程数导致 Native Thread OOM
例如：

```java
Executors.newCachedThreadPool();
```

它使用 `SynchronousQueue`，并允许创建大量线程。

当任务持续到达，而且现有线程无法及时处理时，线程池可能不断创建新线程。

每个线程都需要操作系统线程资源和线程栈空间。

最终可能出现：

```text
java.lang.OutOfMemoryError:
unable to create native thread
```

解决方案：

- 设置合理的 maximumPoolSize；
- 使用有界队列；
- 设置拒绝策略；
- 控制提交速率；
- 监控进程线程数和操作系统资源。

### 3. 任务本身持有大量对象
即使线程数和队列容量有限，也可能发生内存压力。

例如：

```java
executor.submit(() -> {
    byte[] data = new byte[50 * 1024 * 1024];

    process(data);
});
```

如果大量任务同时执行，每个任务都持有 50MB 数据，那么内存占用可能非常大。

解决方案：

- 避免在任务中长期持有大对象；
- 大文件采用流式处理；
- 控制并发任务数量；
- 限制单任务内存使用；
- 必要时使用独立的资源隔离和限流机制。

### 4. 三种风险总结
| 风险 | 根本原因 | 典型异常 |
|-|-|-|
| 无界队列 | 任务积压，堆内存持续增长 | Java heap space |
| 无界线程 | 创建过多操作系统线程 | unable to create native thread |
| 大对象并发 | 多个任务同时占用大量内存 | Java heap space |

## 十四、Agent 并发调用工具时，线程池应该怎么设计？
这是一个值得重点展开的场景，因为 Agent 平台和普通 CRUD 服务的并发模型有明显区别。

假设一个 Agent 收到用户任务：

```text
用户：帮我分析竞品并生成一份报告
```

Agent 经过规划后，需要同时调用：

- 搜索工具；
- 网页抓取工具；
- 数据库查询工具；
- 文档解析工具；
- 图片生成工具。

如果这些工具完全串行调用：

```text
搜索 -> 网页抓取 -> 数据库查询 -> 文档解析 -> 图片生成
```

整体延迟会比较高。

如果这些任务之间没有依赖，就可以并发执行：

![Agent Planner 拆解无依赖任务后的并发执行流程](/images/agent-parallel.png)

### 1. 不同类型的工具应该使用不同线程池
例如：

| 工具类型 | 推荐执行资源 | 原因 |
|-|-|-|
| 搜索、网页请求 | I/O 线程池 | 大量时间在等待网络 |
| 数据库查询 | 数据库专用执行资源 | 受连接池和数据库并发能力限制 |
| 图片处理、文档解析 | CPU 线程池 | 消耗 CPU 和内存 |
| 第三方模型 API | 模型调用线程池或异步客户端 | 受模型服务限流和超时约束 |
| 非关键日志 | 独立低优先级线程池 | 避免影响核心任务 |

这里的重点不是一定要创建五个线程池，而是根据实际资源瓶颈划分执行边界。

例如 HTTP 请求可能使用异步 HTTP Client，而不需要每个请求长期占用一个阻塞线程。

### 2. Agent 并发调用工具，为什么需要上下文隔离？
假设两个 Agent 请求同时运行：

```text
Agent A：
userId = 1001
conversationId = A
traceId = trace-A

Agent B：
userId = 2002
conversationId = B
traceId = trace-B
```

如果我们使用 ThreadLocal 保存当前上下文：

```java
ThreadLocal<AgentContext> CONTEXT =
        new ThreadLocal<>();
```

那么线程 A 和线程 B 可以拥有独立上下文。

但是，Agent 执行过程中经常会出现：

```text
Agent 主线程
    |
    +-- 工具调用任务 1
    |
    +-- 工具调用任务 2
    |
    +-- 工具调用任务 3
```

这些工具调用可能被线程池分配到不同的工作线程。

普通 ThreadLocal 不会自动把 Agent 主线程的上下文传递到这些工具线程。

如果不处理，就可能出现：

- 工具线程获取不到 conversationId；
- traceId 丢失；
- 租户信息丢失；
- 用户权限上下文丢失；
- 工具调用日志无法关联到原始 Agent 请求。

### 3. 推荐的设计方式：显式上下文 + 必要时 TTL
我更推荐将 Agent 的执行上下文设计成一个明确的数据结构：

```java
public class AgentContext {

    private String userId;

    private String conversationId;

    private String traceId;

    private String tenantId;

    private Map<String, Object> metadata;

}
```

在任务提交时显式传递：

```java
AgentContext context = currentContext;

executor.submit(() -> {
    toolService.execute(context);
});
```

这样做的好处是：

- 上下文来源明确；
- 不依赖隐式线程状态；
- 容易进行测试；
- 容易追踪任务执行过程；
- 适合跨线程和异步任务传递。

如果历史代码大量使用 ThreadLocal，也可以使用 TTL 传递上下文，但不能把 TTL 当成所有上下文传递问题的唯一解决方案。

### 4. Agent 工具调用还需要哪些保护机制？
除了线程池隔离，还要考虑：

**第一，单个 Agent 的最大并发工具数。**

不能因为线程池最大线程数是 100，就允许一个 Agent 一次提交 100 个工具任务。

可以设置：

```java
Semaphore semaphore = new Semaphore(5);
```

控制单个 Agent 同时最多执行 5 个工具调用。

**第二，工具级超时。**

例如搜索工具超时 3 秒，数据库查询超时 1 秒，图片生成超时 30 秒。

不能让一个卡住的工具一直占用线程。

**第三，工具级限流。**

例如第三方搜索服务只允许 20 个并发请求，那么需要在工具层控制并发量，而不是只依赖全局线程池。

**第四，任务取消和超时传播。**

如果 Agent 主流程已经超时或用户取消任务，就应该尽可能取消尚未执行或仍在运行的工具任务。

不过，`Future.cancel(true)` 只是尝试中断执行线程，并不保证底层网络请求、第三方 SDK 或正在执行的代码一定立即停止。工具本身也需要支持超时和取消。

**第五，结果汇总和异常隔离。**

一个工具失败，不一定意味着整个 Agent 任务失败。

例如：

```text
搜索成功
网页抓取失败
数据库查询成功
文档解析成功
```

Agent 可以根据任务重要性选择：

- 失败即终止；
- 部分成功继续执行；
- 重试失败工具；
- 返回降级结果。

这需要由 Agent 的任务编排逻辑决定，而不是交给线程池决定。

### 5. 一个更完整的 Agent 并发架构
```text
用户请求
   |
   v
Agent Planner
   |
   v
任务拆解 / 依赖分析
   |
   v
并发调度器
   |
   +----> 工具级限流
   |
   +----> 上下文传递
   |
   +----> 超时控制
   |
   v
分类执行资源
   |
   +----> I/O Executor
   |
   +----> CPU Executor
   |
   +----> Model Executor
   |
   v
结果收集 / 异常处理
   |
   v
Agent State 更新
   |
   v
下一轮推理
```

这里最重要的架构原则是：

**线程池负责线程资源管理，调度器负责任务编排，限流器负责控制并发量，上下文机制负责跨线程传递数据，超时机制负责限制任务生命周期。**

不要把这些职责全部堆到 ThreadPoolExecutor 中。

## 十五、信审链路中的线程池隔离、状态缓存和分布式锁分别解决什么问题？
假设一个信审系统需要处理用户贷款申请：

```text
用户提交申请
   |
   v
信审流程
   |
   +----> 查询用户信息
   |
   +----> 查询征信信息
   |
   +----> 风控规则计算
   |
   +----> 更新审核状态
```

### 1. 线程池隔离：解决资源竞争问题
例如征信服务响应很慢，如果它和核心信审计算共用线程池，那么大量征信请求就可能占满所有线程。

导致核心风控计算也无法执行。

所以将征信调用和核心计算放到不同的执行资源中：

```text
征信调用线程池
核心审核线程池
```

它解决的是不同业务任务之间的线程资源隔离。

### 2. 状态缓存：解决重复查询和状态读取效率问题
假设同一个申请在信审流程中会多次查询审核状态：

```text
申请状态：
PENDING
PROCESSING
APPROVED
REJECTED
```

如果每次都查询数据库，可能增加数据库压力。

可以通过 Redis 或本地缓存保存部分状态，减少重复读取。

但状态缓存需要考虑：

- 缓存过期；
- 缓存与数据库一致性；
- 状态更新顺序；
- 并发覆盖；
- 缓存失效策略。

它解决的是读取效率和状态访问成本问题，不负责保证并发互斥。

### 3. 分布式锁：解决跨实例并发操作冲突
假设用户连续提交两次申请，两个请求可能落到不同服务器：

```text
请求 A -> 服务实例 1
请求 B -> 服务实例 2
```

两个实例都需要处理同一份申请。

如果只使用 Java synchronized 或本地 Lock，它们只能约束当前 JVM 内的线程，无法约束其他实例。

这时候可以使用 Redis 等分布式协调机制控制同一个业务对象的并发操作。

例如：

```text
lock:credit:application:10001
```

它解决的是跨进程、跨实例的并发互斥问题。

但分布式锁还需要正确处理：

- 锁过期时间；
- 自动续期；
- 业务执行超时；
- 锁释放时的所有权校验；
- 网络分区和故障；
- 重试和幂等。

**这三个技术解决的是三个不同层次的问题：**

| 技术 | 解决的问题 | 作用范围 |
|-|-|-|
| 线程池隔离 | 不同任务争抢线程资源 | JVM 内 |
| 状态缓存 | 减少重复读取、提高访问效率 | 缓存系统及业务 |
| 分布式锁 | 多实例并发修改同一业务资源 | 分布式系统 |

它们不能相互替代。

## 十六、线程池关闭与优雅停机
还有一个面试官可能继续追问的点：

> 服务下线时，线程池里面还没执行完的任务怎么办？

ThreadPoolExecutor 提供两个主要方法。

### 1. shutdown()
```java
executor.shutdown();
```

含义：

- 不再接受新任务；
- 已经提交的任务继续执行；
- 队列中的任务继续执行；
- 等所有任务执行完成后，线程池终止。

### 2. shutdownNow()
```java
List<Runnable> tasks = executor.shutdownNow();
```

含义：

- 尝试停止正在执行的任务；
- 不再处理正常排队等待的任务；
- 返回尚未开始执行的任务列表；
- 尝试通过 interrupt 中断工作线程。

注意：Java 中的 interrupt 是协作式中断，不保证正在执行的任务一定会立即停止。

例如任务如果忽略中断，或者阻塞在不响应中断的操作中，就可能无法及时退出。

### 3. 推荐的优雅关闭方式
```java
public static void shutdown(
        ExecutorService executor) {

    executor.shutdown();

    try {

        if (!executor.awaitTermination(
                30,
                TimeUnit.SECONDS)) {

            executor.shutdownNow();

            if (!executor.awaitTermination(
                    10,
                    TimeUnit.SECONDS)) {

                System.err.println(
                        "线程池未能正常终止"
                );
            }
        }

    } catch (InterruptedException e) {

        executor.shutdownNow();

        Thread.currentThread().interrupt();
    }
}
```

生产环境中还需要结合任务是否可丢、是否需要持久化、服务下线窗口和上游流量摘除策略来设计。
