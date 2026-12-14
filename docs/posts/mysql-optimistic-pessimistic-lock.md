---
title: 乐观锁、悲观锁、MySQL 并发控制
date: 2026-12-14
series: 后端并发控制
tags: [MySQL, Java, 并发编程, 乐观锁, 面试]
summary: 乐观锁是更新时校验，悲观锁是操作前加锁。一句话记住区别，剩下 7 个高频面试问题全在文里。
titleVariants:
  csdn: 乐观锁和悲观锁到底怎么选？MySQL 并发控制完整拆解
  juejin: 面试被问乐观锁和悲观锁，我把 7 个高频问题整理成一篇
  zhihu: 乐观锁和悲观锁的核心区别是什么？MySQL 里分别怎么实现？
  cnblogs: 乐观锁、悲观锁与 MySQL 并发控制：从原理到任务状态流转
  cto: MySQL 并发控制实战：乐观锁、悲观锁与分布式锁选型
  oschina: 不用数据库行锁也能做并发控制：四种方案对比
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, oschina, wechat, xhs]
---

# 乐观锁、悲观锁、MySQL 并发控制

核心考点：

1. 什么是乐观锁、悲观锁？核心区别是什么？
2. Java 中如何实现乐观锁？具体有哪些手段？
3. MySQL 中如何实现乐观锁和悲观锁？
4. 两种锁分别适合什么业务场景？
5. 项目中如何使用乐观锁控制任务状态流转？
6. 字段级乐观锁和行级乐观锁有什么区别？
7. 不使用数据库行锁，还有哪些并发控制方案？

## 一、什么是乐观锁和悲观锁？核心区别是什么？

### 悲观锁（Pessimistic Lock）

悲观锁认为并发冲突的概率比较高，因此在操作数据之前先加锁，确保同一时刻只有一个线程能够修改数据。

典型实现：

- MySQL `SELECT ... FOR UPDATE`
- Java `synchronized`
- `ReentrantLock`

### 乐观锁（Optimistic Lock）

乐观锁认为并发冲突的概率比较低，因此操作数据时不提前加锁，而是在更新时判断数据是否被其他线程修改过。

如果数据没有发生变化，则更新成功；如果发生变化，则更新失败，进行重试或者返回冲突。

典型实现：

- 数据库 Version 版本号。
- CAS（Compare And Swap）。
- 时间戳比较。

### 区别对比

| 对比 | 乐观锁 | 悲观锁 |
|---|---|---|
| 核心思想 | 先操作，更新时校验 | 先加锁，再操作 |
| 加锁时机 | 通常不提前加排他锁 | 操作前获取锁 |
| 并发冲突 | 允许冲突，失败后处理 | 尽量阻止冲突 |
| 性能特点 | 低冲突时性能好 | 高冲突时更容易控制竞争 |
| 典型实现 | Version、CAS | 行锁、互斥锁 |
| 主要问题 | 冲突重试、ABA | 阻塞、死锁 |

- 乐观锁：读多写少、并发冲突较少，例如商品信息修改、订单状态更新。
- 悲观锁：写冲突较多、必须保证操作互斥，例如账户余额扣减、库存强一致扣减等。

注意：库存扣减不一定必须使用悲观锁，也可以通过原子 SQL 或乐观锁实现，具体取决于冲突程度和业务要求。

乐观锁和悲观锁是并发控制思想，不是特定编程语言提供的两种固定 API。

例如，`UPDATE ... WHERE stock >= ?` 可以通过数据库原子操作完成库存扣减，并发安全，但它并不严格等同于传统 Version 乐观锁。

## 二、Java 如何实现乐观锁？具体有哪些手段？

### CAS 实现

CAS（Compare And Swap）包含三个参数：

- V：内存中的当前值。
- A：预期值。
- B：准备更新的新值。

只有当前值 V 等于预期值 A 时，才将 V 更新为 B，否则更新失败。

Java 示例：

```java
AtomicInteger count = new AtomicInteger(0);

// CAS 原子更新
boolean success = count.compareAndSet(0, 1);
```

底层依赖硬件提供的原子比较交换指令及 JVM 实现。

CAS 可能存在 ABA 问题：

线程 A 读取值为 10，线程 B 将其改为 20，又改回 10。线程 A 执行 CAS 时发现值仍然是 10，就可能误认为数据没有发生变化。

解决方案：

- `AtomicStampedReference`：增加版本戳。
- `AtomicMarkableReference`：增加标记位。

### Atomic 原子类

Java 并发包 `java.util.concurrent.atomic` 提供了很多原子类：

```java
AtomicInteger count = new AtomicInteger(0);

count.incrementAndGet();
count.compareAndSet(0, 10);
```

常见的有：

- `AtomicInteger`
- `AtomicLong`
- `AtomicReference`
- `AtomicBoolean`

### 数据库 Version 版本号

这是业务系统中最常见的乐观锁实现方式。

表结构：

```sql
CREATE TABLE product (
    id BIGINT PRIMARY KEY,
    stock INT,
    version INT
);
```

更新时：

```sql
UPDATE product
SET stock = 90,
    version = version + 1
WHERE id = 1
  AND version = 1;
```

判断影响行数：

- 影响 1 行：更新成功。
- 影响 0 行：版本号不一致，说明数据可能已经被其他事务修改，需要重试或返回冲突。

### 时间戳机制

更新时携带旧的更新时间：

```sql
UPDATE product
SET stock = 90,
    update_time = NOW()
WHERE id = 1
  AND update_time = '2026-12-10 10:00:00';
```

如果更新时间已经变化，更新就会失败。

但时间戳可能存在精度、时钟和相同时间值等问题，因此通常优先使用递增版本号。

## 三、MySQL 如何实现乐观锁和悲观锁？

### MySQL 乐观锁：Version 版本号

例如两个线程同时读取商品库存：

![MySQL 基于 Version 版本号实现乐观锁的流程：线程 A 与线程 B 同时读到 stock=100、version=1；线程 A 先更新为 90 并把版本号升到 2；线程 B 再更新时 WHERE version=1 不成立，更新失败](/images/optimistic-lock-flow.png)

核心 SQL：

```sql
UPDATE product
SET stock = 90,
    version = version + 1
WHERE id = 1
  AND version = 1;
```

### MySQL 悲观锁：SELECT FOR UPDATE

```sql
BEGIN;

SELECT stock
FROM product
WHERE id = 1
FOR UPDATE;

UPDATE product
SET stock = stock - 10
WHERE id = 1;

COMMIT;
```

原理：

- 开启事务。
- `SELECT ... FOR UPDATE` 对符合条件的记录加排他锁。
- 其他事务需要获取冲突锁时等待。
- 当前事务提交或回滚后释放锁。

注意：InnoDB 中具体锁住记录还是范围，取决于索引、查询条件和隔离级别。`FOR UPDATE` 需要在事务中使用。

乐观锁是更新时通过条件判断解决并发冲突；悲观锁是提前通过数据库锁控制并发访问。

实际业务中还经常使用原子 SQL：

```sql
UPDATE product
SET stock = stock - 1
WHERE id = 1
  AND stock > 0;
```

判断影响行数：

- 1：扣减成功。
- 0：库存不足或记录不存在。

这种方式利用数据库单条 UPDATE 的原子性完成并发控制，不需要先查询再更新，也不需要额外维护 Version 字段。

## 四、乐观锁和悲观锁分别适合什么业务场景？

**乐观锁适合：读多写少、并发冲突较少的场景。**

例如：

- 商品基本信息修改。
- 用户资料更新。
- 订单状态修改。
- 配置数据更新。
- 后台管理系统数据维护。

优点：减少锁竞争和等待，吞吐量通常更高。

缺点：并发冲突时需要重试，冲突严重时可能导致大量重试，反而降低性能。

**悲观锁适合：写冲突高、需要互斥访问的场景。**

例如：

- 账户余额转账。
- 高竞争资源修改。
- 复杂的库存业务操作。
- 需要先查询、判断，再执行多步修改的事务。

优点：提前控制并发修改，避免多个事务同时进入临界区。

缺点：锁等待、死锁、并发吞吐量下降。

| 业务特点 | 推荐方案 |
|---|---|
| 读多写少，冲突低 | 乐观锁 |
| 写多读少，冲突高 | 悲观锁 |
| 单条原子更新 | 原子 SQL |
| 多服务竞争共享资源 | 分布式锁或数据库并发控制 |
| 复杂事务，需要互斥 | 悲观锁 |

面试中不要简单回答：

- 库存一定使用悲观锁。
- 订单一定使用乐观锁。

应该根据并发冲突概率、事务复杂度、锁持有时间、失败重试成本来选择。

例如秒杀库存扣减，通常优先考虑 Redis 原子扣减、数据库条件更新、消息队列削峰等组合，而不是简单地对每个请求执行长事务悲观锁。

## 五、项目中如何实现乐观锁？任务状态如何控制流转？

假设项目中有一个任务表：

```sql
CREATE TABLE task (
    id BIGINT PRIMARY KEY,
    status VARCHAR(32),
    version INT
);
```

任务状态：

```text
PENDING → RUNNING → SUCCESS
                 → FAILED
```

**如何保证状态只能合法流转？**

例如只有 PENDING 状态才能变成 RUNNING：

```sql
UPDATE task
SET status = 'RUNNING',
    version = version + 1
WHERE id = 1001
  AND status = 'PENDING'
  AND version = 1;
```

通过 `WHERE` 条件同时校验：

- 任务 ID。
- 当前状态。
- 当前版本号。

**如何处理并发？**

假设两个线程同时执行任务：

- 线程 A 将 PENDING 更新为 RUNNING。
- 线程 B 也尝试将 PENDING 更新为 RUNNING。

只有一个线程能够更新成功，另一个线程影响行数为 0。

**如何处理更新失败？**

- 如果状态已经变化，说明任务可能已被其他线程抢占，直接返回状态冲突。
- 如果版本号变化，但业务允许重新读取，则可以读取最新状态后重新判断。
- 如果任务状态不允许当前操作，则不能盲目重试。

**项目中为什么使用乐观锁？**

因为任务状态更新通常是短事务，真正执行的任务可能持续数秒甚至数分钟。

我们不应该在整个任务执行期间持有数据库行锁，而应该通过条件 UPDATE 原子地抢占任务，成功后立即提交事务，再执行耗时业务。

对于分布式任务调度，除了乐观锁，还需要：

- 任务唯一 ID，防止重复创建。
- 原子状态流转，防止重复执行。
- 执行超时和任务租约，处理执行节点宕机。
- 幂等机制，防止任务重复执行产生副作用。

## 六、字段级乐观锁和行级乐观锁有什么区别？

### 行级乐观锁

通过整行的 Version 字段控制更新。

例如：

```sql
UPDATE user
SET name = 'Tom',
    age = 20,
    version = version + 1
WHERE id = 1
  AND version = 1;
```

即使两个线程修改不同字段，只要其中一个更新成功，另一个就可能因为版本号变化而失败。

### 字段级乐观锁

针对具体字段进行条件校验，减少不同字段之间的更新冲突。

例如线程 A 修改用户姓名：

```sql
UPDATE user
SET name = 'Tom'
WHERE id = 1
  AND name = 'Jack';
```

线程 B 修改用户年龄：

```sql
UPDATE user
SET age = 20
WHERE id = 1
  AND age = 18;
```

两个线程修改不同字段，可以在满足各自条件时都更新成功。

| 对比 | 行级乐观锁 | 字段级乐观锁 |
|---|---|---|
| 控制粒度 | 整行 | 指定字段 |
| 冲突范围 | 较大 | 较小 |
| 实现复杂度 | 简单 | 较高 |
| 并发能力 | 不同字段修改也可能冲突 | 不同字段可以独立更新 |
| 适用场景 | 整体数据一致性要求高 | 字段之间相对独立 |

字段级乐观锁不一定需要维护字段版本号，也可以通过 `WHERE` 条件比较旧值实现。

但要注意：

- ABA 问题：字段从 A 改成 B，又改回 A，旧值比较可能无法发现中间变化。
- NULL 比较需要使用正确的 SQL 判断。
- 如果多个字段存在业务约束，不能简单拆分成独立更新，否则可能破坏业务一致性。

## 七、如果不使用数据库行锁，还有哪些并发控制方案？

### CAS 乐观锁

通过比较当前值和预期值，决定是否更新。

```java
AtomicInteger stock = new AtomicInteger(100);

boolean success = stock.compareAndSet(100, 99);
```

适合单进程内的共享变量并发控制。

### Version 版本号

通过数据库版本号实现更新冲突检测。

适合业务数据的并发更新，避免长时间持有数据库锁。

### 分布式锁

多个服务实例需要竞争同一个资源时，可以使用 Redis、ZooKeeper 等实现分布式锁。

例如 Redis：

```text
SET lock_key unique_value NX PX 30000
```

- `NX`：只有锁不存在时才能获取。
- `PX`：设置过期时间。
- `unique_value`：用于标识锁持有者。

释放锁时必须校验持有者身份，避免误删其他客户端的锁。

分布式锁还需要考虑：

- 锁过期导致业务尚未执行完，锁就被释放。
- 网络延迟和客户端暂停导致锁状态判断失效。
- 锁续期机制。
- Fencing Token（栅栏令牌），防止旧持有者在锁失效后继续修改资源。

需要注意：分布式锁不能天然保证业务操作幂等，也不能替代数据库事务和数据一致性约束。

### 消息队列串行化

将对同一业务资源的操作发送到消息队列，通过相同业务 Key 分区或单消费者串行处理，减少并发冲突。
