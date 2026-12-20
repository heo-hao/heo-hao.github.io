---
title: AQS 到底是什么？从 state + CLH 双向队列讲到 ReentrantLock 和读写锁
date: 2026-12-20
series: Java 并发与集合
tags: [Java, AQS, ReentrantLock, 读写锁, 并发, 面试]
summary: AQS 用一个 volatile int state 表示同步状态，用 CAS 改状态，用双向同步队列排队，用 park/unpark 阻塞唤醒；ReentrantLock 的公平与非公平只差一次 hasQueuedPredecessors，读写锁则把 32 位 state 拆成高 16 位读、低 16 位写。
titleVariants:
  csdn: AQS 底层原理全解：state、CLH 双向队列、park/unpark 与 ReentrantLock 加锁流程
  juejin: 面试官问 AQS 是什么，我从 state 和 CLH 队列讲到 ReentrantLock 公平锁
  zhihu: AQS 的 CLH 队列为什么必须是双向的？ReentrantLock 又是怎么用 state 实现可重入的？
  cnblogs: AQS 原理详解：state、同步队列、ReentrantLock、读写锁与 volatile 内存语义
  cto: AQS 实战解析：state 状态位、CLH 队列、ReentrantLock 与读写锁源码
  oschina: 一张图讲清 AQS：state、CLH 队列和 ReentrantLock
  xhs: AQS 面试连环问，5 张图讲透
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, xhs]
slug: java-aqs-reentrantlock
repo: heo-hao/heo-hao.github.io
host: heo-hao.github.io
---

## 一、先把结论说清楚

面试里问 AQS，绝大多数人只能背出一句"它是 JUC 的基石，用了一个 volatile 的 state 加一个 FIFO 队列"。这句话没错，但它解释不了任何一个追问。

AQS（AbstractQueuedSynchronizer）真正做的事情只有三件：

1. **用一个 `volatile int state` 表示"资源还剩多少 / 锁被重入了几次"**，所有修改都走 CAS。
2. **抢不到资源的线程，被包装成 Node 挂到一条双向链表上排队**，这条链表就是所谓的 CLH 变体队列。
3. **排队的线程用 `LockSupport.park()` 挂起，前驱释放资源后用 `unpark()` 唤醒它重新竞争**。

AQS 自己不知道"资源"是什么。它把"能不能拿到"这一步留给子类，通过 `tryAcquire` / `tryRelease` / `tryAcquireShared` / `tryReleaseShared` 四个钩子暴露出去，这就是模板方法模式。所以同一套排队逻辑，能同时支撑起：

| 同步组件 | state 的含义 | 模式 |
| --- | --- | --- |
| ReentrantLock | 锁的重入次数，0 表示空闲 | 独占 |
| ReentrantReadWriteLock | 高 16 位读锁计数 + 低 16 位写锁重入次数 | 独占 + 共享 |
| Semaphore | 剩余可用许可证数量 | 共享 |
| CountDownLatch | 还没倒数的计数 | 共享 |
| ThreadPoolExecutor.Worker | 这里用的是 AQS 的简化版，state 表示线程中断/运行状态 | 独占 |

一句话概括：**AQS = 一个 state + 一条双向队列 + 一套 park/unpark 的排队协议，具体"什么算拿到资源"由子类定义。**

![AQS 三个核心零件：volatile state、双向同步队列、park/unpark](/images/aqs-structure.png)

## 二、state：为什么是一个 int，而不是一个 boolean

`state` 的声明只有一行，但信息量很大：

```java
private volatile int state;

protected final int getState() {
    return state;
}

protected final void setState(int newState) {
    state = newState;
}

protected final boolean compareAndSetState(int expect, int update) {
    return unsafe.compareAndSwapInt(this, stateOffset, expect, update);
}
```

三个关键词，对应三个设计决策：

**第一，为什么是 `volatile`。** 因为 state 会被多个线程读写，必须保证可见性。一个线程 `unlock()` 把 state 改回 0，另一个线程在 `lock()` 里必须立刻看到这个 0，否则会一直以为锁还被占着。

**第二，为什么是 `int` 而不是 `boolean`。** 因为要表达"次数"和"位"。ReentrantLock 需要记录重入了几次，Semaphore 需要记录还剩几个许可证，读写锁更极端，要把一个 int 当成两个 16 位用。boolean 装不下这些语义。

**第三，为什么改 state 一定要用 CAS。** `volatile` 只保证可见性和有序性，不保证原子性。两个线程同时读到 state 是 0，都执行 `state = 1`，结果两个线程都认为自己拿到了锁。所以 AQS 的入口全是 `compareAndSetState(0, 1)` 这种形式，只有一个线程能成功。

反过来，`setState` 这种不加 CAS 的写法，只在"确定自己是唯一持有者"的场景下使用，比如重入时 `setState(c + 1)`。此时锁已经在当前线程手里，不存在竞争。

## 三、Node 与同步队列：排队到底排的是什么

AQS 的队列节点是静态内部类 `Node`，去掉调试字段后核心就这几个：

```java
static final class Node {
    static final Node SHARED = new Node();
    static final Node EXCLUSIVE = null;

    static final int CANCELLED =  1;   // 线程已取消等待
    static final int SIGNAL    = -1;   // 后继节点需要被唤醒
    static final int CONDITION = -2;   // 节点在条件队列里
    static final int PROPAGATE = -3;   // 共享模式下需要向后传播

    volatile int waitStatus;
    volatile Node prev;
    volatile Node next;
    volatile Thread thread;
    Node nextWaiter;
}
```

几个容易忽略的点：

- `head` 是一个**哑节点（dummy node）**，它不对应任何等待线程。队列里真正排队的第一个节点是 `head.next`。
- `waitStatus` 默认是 0，`SIGNAL(-1)` 表示"我释放的时候记得叫醒后面那个"。
- `prev` / `next` 都是 `volatile`，因为入队、取消、唤醒都可能并发发生。
- `nextWaiter` 只在条件队列（Condition）里用，和同步队列的 `next` 是两套指针。

入队不是一步到位的，而是分两步：先 CAS 抢占 `tail`，再把前驱的 `next` 指过来。

```java
private Node addWaiter(Node mode) {
    Node node = new Node(Thread.currentThread(), mode);
    Node pred = tail;
    if (pred != null) {
        node.prev = pred;
        if (compareAndSetTail(pred, node)) {
            pred.next = node;
            return node;
        }
    }
    enq(node);   // 队列还没初始化，或者 CAS 失败，走完整的自旋入队
    return node;
}

private Node enq(final Node node) {
    for (;;) {
        Node t = tail;
        if (t == null) {
            if (compareAndSetHead(new Node()))   // 懒初始化，head 是哑节点
                tail = head;
        } else {
            node.prev = t;
            if (compareAndSetTail(t, node)) {
                t.next = node;
                return t;
            }
        }
    }
}
```

注意这里一个细节：**`node.prev = pred` 先写，`pred.next = node` 后写**。这意味着在极短的时间窗口里，从 head 往后遍历可能"看不到"刚入队的节点，但从 tail 往前遍历一定看得到。AQS 在唤醒后继节点时就利用了这一点——当 `next` 不可靠时，它从 `tail` 往前找。

## 四、acquire 的完整链路：从抢锁失败到线程挂起

![AQS acquire 链路：CAS 插队、tryAcquire、入队、SIGNAL、park](/images/aqs-acquire.png)

`acquire(int arg)` 是独占模式获取资源的模板方法，非公平 ReentrantLock 抢锁失败后走的就是它：

```java
public final void acquire(int arg) {
    if (!tryAcquire(arg) &&
        acquireQueued(addWaiter(Node.EXCLUSIVE), arg))
        selfInterrupt();
}
```

四个动作串起来看：

1. `tryAcquire(arg)`：子类实现，尝试抢一次。成功就直接返回，根本不会入队。这就是非公平锁"插队"的地方。
2. `addWaiter(Node.EXCLUSIVE)`：抢不到就包装成独占节点入队。
3. `acquireQueued(node, arg)`：在队列里自旋 + 阻塞，直到拿到锁。
4. `selfInterrupt()`：如果等待过程中被中断过，这里补一个中断标记，把中断"还"给调用方。

`acquireQueued` 是整个 AQS 最核心的方法，只有十几行，但每一行都有讲究：

```java
final boolean acquireQueued(final Node node, int arg) {
    boolean failed = true;
    try {
        boolean interrupted = false;
        for (;;) {
            final Node p = node.predecessor();
            if (p == head && tryAcquire(arg)) {   // 只有前驱是 head 才有资格再抢一次
                setHead(node);
                p.next = null;                   // 帮助 GC
                failed = false;
                return interrupted;
            }
            if (shouldParkAfterFailedAcquire(p, node) &&
                parkAndCheckInterrupt())
                interrupted = true;
        }
    } finally {
        if (failed)
            cancelAcquire(node);
    }
}
```

这里有两个关键设计：

**第一，只有前驱是 head 的节点才会去 `tryAcquire`。** 这保证了队列的基本有序，不会出现所有节点一起抢锁、把 CPU 打满的情况。非公平锁的"不公平"发生在入队之前和刚入队的那一瞬间，而不是队列内部乱序。

**第二，抢占失败后不立刻 `park`，而是先把前驱的 `waitStatus` 置成 SIGNAL。** 这是一个"先挂牌，再睡觉"的顺序，防止出现"我刚决定要睡，前驱正好释放并唤醒了我"的丢失唤醒：

```java
private static boolean shouldParkAfterFailedAcquire(Node pred, Node node) {
    int ws = pred.waitStatus;
    if (ws == Node.SIGNAL)
        return true;                       // 前驱已经承诺唤醒我，可以安心睡
    if (ws > 0) {
        do {                               // 跳过所有已取消的节点
            node.prev = pred = pred.prev;
        } while (pred.waitStatus > 0);
        pred.next = node;
    } else {
        compareAndSetWaitStatus(pred, ws, Node.SIGNAL);  // 挂牌
    }
    return false;                          // 返回 false，外层再抢一次
}
```

释放端的逻辑就简单得多：

```java
public final boolean release(int arg) {
    if (tryRelease(arg)) {
        Node h = head;
        if (h != null && h.waitStatus != 0)
            unparkSuccessor(h);
        return true;
    }
    return false;
}
```

`unparkSuccessor` 里有一个兜底：如果 `h.next` 为 null 或者已经取消，就从 `tail` 往前遍历，找到离 head 最近的、`waitStatus <= 0` 的节点唤醒。这也是双向链表存在的直接原因之一。

## 五、CLH 队列为什么必须是双向的

AQS 的队列常被说成"CLH 队列的变体"。真正的 CLH 锁队列是单向的，每个线程只关心自己的前驱。AQS 把它改成了双向，原因有三个，每一个都能在源码里找到对应代码：

**1. 判断自己有没有资格抢锁，需要看前驱。** `acquireQueued` 里的 `p == head`，必须能 O(1) 拿到前驱。

**2. 取消等待需要摘链。** 线程可能被中断、超时，也可能在 `tryAcquire` 里抛异常，此时要执行 `cancelAcquire` 把自己从队列里摘掉。摘一个双向链表节点，需要同时改前驱的 `next` 和后继的 `prev`；单向链表根本做不到。

```java
private void cancelAcquire(Node node) {
    if (node == null) return;
    node.thread = null;
    Node pred = node.prev;
    while (pred.waitStatus > 0)
        node.prev = pred = pred.prev;
    Node predNext = pred.next;
    node.waitStatus = Node.CANCELLED;

    if (node == tail && compareAndSetTail(node, pred)) {
        compareAndSetNext(pred, predNext, null);
    } else {
        int ws;
        if (pred != head &&
            ((ws = pred.waitStatus) == Node.SIGNAL ||
             (ws <= 0 && compareAndSetWaitStatus(pred, ws, Node.SIGNAL))) &&
            pred.thread != null) {
            Node next = node.next;
            if (next != null && next.waitStatus <= 0)
                compareAndSetNext(pred, pred.next, next);
        } else {
            unparkSuccessor(node);
        }
        node.next = node;   // 自引用，帮助 GC
    }
}
```

**3. 唤醒后继需要能兜底往前找。** 前面说过，入队时 `pred.next` 是后写的，中间存在一个短暂的不一致窗口；节点被取消时 `next` 也可能断掉。所以 `unparkSuccessor` 在 `next` 不可用时会从 `tail` 反向遍历。

**双向不是"顺手写成双向"，而是"取消 + 唤醒兜底"这两个需求逼出来的。**

## 六、Lock、AQS、ReentrantLock 三者是什么关系

很多人把这三个概念混在一起背。用一句话说清：**Lock 是接口，AQS 是排队框架，ReentrantLock 是用 AQS 拼出来的具体锁。**

```text
Lock（接口：lock / unlock / tryLock / lockInterruptibly / newCondition）
  └── ReentrantLock（实现类，内部持有 Sync）
        └── Sync extends AbstractQueuedSynchronizer
              ├── NonfairSync（默认，非公平）
              └── FairSync（公平）
```

ReentrantLock 自己没有写一行排队代码，它只做了两件事：

1. 继承 AQS，实现 `tryAcquire` / `tryRelease`，告诉 AQS"state 从 0 变 1 算拿到锁，减回 0 算释放"。
2. 把 `lock()` / `unlock()` 转发给内部 Sync。

所以"ReentrantLock 的底层原理"这个问题，等价于问"NonfairSync 的 `tryAcquire` 写了什么"。

![Lock 接口、ReentrantLock、Sync、AQS 的继承关系](/images/lock-structure.png)

## 七、非公平锁：上来就先抢一次

`NonfairSync.lock()` 只有五行，但信息量很足：

```java
final void lock() {
    if (compareAndSetState(0, 1))                       // 第一步：直接插队
        setExclusiveOwnerThread(Thread.currentThread());
    else
        acquire(1);                                     // 第二步：走标准流程
}
```

第一行就是非公平的来源：线程根本不看队列里有没有人排队，上来就 CAS 把 state 从 0 改成 1。如果此刻锁刚好空着，它就抢到了，插到了所有排队线程前面。

`acquire(1)` 会调用 `tryAcquire`，最终走到 `nonfairTryAcquire`：

```java
final boolean nonfairTryAcquire(int acquires) {
    final Thread current = Thread.currentThread();
    int c = getState();
    if (c == 0) {
        if (compareAndSetState(0, acquires)) {          // 又是一个插队点
            setExclusiveOwnerThread(current);
            return true;
        }
    }
    else if (current == getExclusiveOwnerThread()) {    // 重入
        int nextc = c + acquires;
        if (nextc < 0)
            throw new Error("Maximum lock count exceeded");
        setState(nextc);                                // 已经持锁，直接改，不用 CAS
        return true;
    }
    return false;
}
```

这段代码把"可重入"讲透了：**同一线程再次加锁时，不排队、不 CAS，只是把 state 加一。** 解锁时对应减一，减到 0 才真正释放：

```java
protected final boolean tryRelease(int releases) {
    int c = getState() - releases;
    if (Thread.currentThread() != getExclusiveOwnerThread())
        throw new IllegalMonitorStateException();
    boolean free = false;
    if (c == 0) {
        free = true;
        setExclusiveOwnerThread(null);
    }
    setState(c);
    return free;
}
```

注意 `setState(c)` 在 `setExclusiveOwnerThread(null)` 之后。这个顺序保证了：别的线程看到 state 变成 0 时，持有者线程字段也已经被清空了。如果反过来，就可能出现"state 是 0 但 owner 还是旧线程"的瞬间，虽然判断锁是否空闲主要看 state，但这种写法的严谨性值得注意。

## 八、公平锁：只多了一次 hasQueuedPredecessors

![公平锁与非公平锁对比：两次插队 vs hasQueuedPredecessors](/images/fair-vs-nonfair.png)

公平和非公平的差别，小到只有一行：

```java
static final class FairSync extends Sync {
    final void lock() {
        acquire(1);        // 没有上来就 CAS 那一步
    }

    protected final boolean tryAcquire(int acquires) {
        final Thread current = Thread.currentThread();
        int c = getState();
        if (c == 0) {
            if (!hasQueuedPredecessors() &&                 // 关键：先看有没有人排队
                compareAndSetState(0, acquires)) {
                setExclusiveOwnerThread(current);
                return true;
            }
        }
        else if (current == getExclusiveOwnerThread()) {
            int nextc = c + acquires;
            if (nextc < 0)
                throw new Error("Maximum lock count exceeded");
            setState(nextc);
            return true;
        }
        return false;
    }
}
```

`hasQueuedPredecessors()` 的含义是"队列里除了我以外，还有没有更早的等待者"：

```java
public final boolean hasQueuedPredecessors() {
    Node t = tail;
    Node h = head;
    Node s;
    return h != t &&
        ((s = h.next) == null || s.thread != Thread.currentThread());
}
```

这段代码有两个细节经常被问：

- 为什么判断 `h != t` 而不是 `head.next != null`？因为队列初始化时 head 和 tail 指向同一个哑节点，此时队列是空的，`h == t` 直接返回 false，避免误判。
- 为什么 `s == null` 也算"有前驱"？因为 `h.next` 为 null 意味着有节点正在入队（`node.prev` 已设置但 `pred.next` 还没写），这种情况下应该让排队者先走。

**公平锁为什么慢？** 因为它少了一次"捡漏"的机会。锁释放的瞬间，如果正好有一个新线程调用 `lock()`，非公平锁可以让它立刻拿到锁，而被唤醒的排队线程还在 `unpark` 到真正运行的路上，这中间的上下文切换和调度延迟就被省掉了。代价是排队线程可能被反复插队，产生饥饿。

**公平锁就绝对公平吗？** 不是。它只保证"没有排队者时才允许抢"，不保证先调用 `lock()` 的线程先拿到锁，也不保证不会饥饿（比如 `tryLock()` 带超时的场景）。公平性是一种竞争策略，不是时序承诺。

## 九、Condition：AQS 里还有一条队列

`ReentrantLock.newCondition()` 返回的 `ConditionObject` 也是 AQS 的内部类。它维护了一条**条件队列**（单向，用 `nextWaiter` 串起来），和同步队列是两回事：

- **同步队列**：抢不到锁的线程在这里等锁。
- **条件队列**：调用 `await()` 主动让出锁的线程在这里等条件成立。

```java
public final void await() throws InterruptedException {
    if (Thread.interrupted())
        throw new InterruptedException();
    Node node = addConditionWaiter();          // 进条件队列
    int savedState = fullyRelease(node);      // 完全释放锁（包括重入次数）
    int interruptMode = 0;
    while (!isOnSyncQueue(node)) {
        LockSupport.park(this);               // 挂起
        if ((interruptMode = checkInterruptWhileWaiting(node)) != 0)
            break;
    }
    if (acquireQueued(node, savedState) && interruptMode != THROW_IE)
        interruptMode = REINTERRUPT;
    if (node.nextWaiter != null)
        unlinkCancelledWaiters();
    if (interruptMode != 0)
        reportInterruptAfterWait(interruptMode);
}
```

`signal()` 做的事是把节点从条件队列搬到同步队列，而不是直接唤醒去抢锁：

```java
public final void signal() {
    if (!isHeldExclusively())
        throw new IllegalMonitorStateException();
    Node first = firstWaiter;
    if (first != null)
        doSignal(first);
}
```

`doSignal` → `transferForSignal` 里会 `enqueue` 到同步队列，并把前驱的 `waitStatus` 置为 SIGNAL。这解释了为什么 `await()` 唤醒后还要再走一遍 `acquireQueued`——它只是回到了排队抢锁的起点。

**这也是 `Condition` 比 `Object.wait/notify` 强的地方：一把锁可以挂多个条件队列，`signal` 能精确唤醒某一类等待者，而 `notify` 只能随机唤醒一个。**

## 十、ReentrantReadWriteLock：一个 int 拆成两半

读写锁要同时记录"多少个线程在读"和"写锁重入了几次"，但 AQS 只给了一个 int。JDK 的做法是把 32 位拆开用：

```java
static final int SHARED_SHIFT   = 16;
static final int SHARED_UNIT    = (1 << SHARED_SHIFT);      // 65536
static final int MAX_COUNT      = (1 << SHARED_SHIFT) - 1;  // 65535
static final int EXCLUSIVE_MASK = (1 << SHARED_SHIFT) - 1;  // 65535

static int sharedCount(int c)    { return c >>> SHARED_SHIFT; }   // 高 16 位：读锁数量
static int exclusiveCount(int c) { return c & EXCLUSIVE_MASK; }   // 低 16 位：写锁重入次数
```

所以对读锁加一，等价于 state 加 `65536`；对写锁加一，等价于 state 加 1。

![读写锁把 32 位 state 拆成高 16 位读锁、低 16 位写锁](/images/rwlock-state.png)

**写锁获取**的逻辑是"只要有别人在读或者别人在写，就失败"：

```java
protected final boolean tryAcquire(int acquires) {
    Thread current = Thread.currentThread();
    int c = getState();
    int w = exclusiveCount(c);
    if (c != 0) {
        // 有读锁（w == 0 但 c != 0），或者写锁被别的线程持有
        if (w == 0 || current != getExclusiveOwnerThread())
            return false;
        if (w + exclusiveCount(acquires) > MAX_COUNT)
            throw new Error("Maximum lock count exceeded");
        setState(c + acquires);        // 写锁重入
        return true;
    }
    if (writerShouldBlock() ||
        !compareAndSetState(c, c + acquires))
        return false;
    setExclusiveOwnerThread(current);
    return true;
}
```

**读锁获取**的逻辑是"只要没有别的线程持有写锁，就可以进"：

```java
protected final int tryAcquireShared(int unused) {
    Thread current = Thread.currentThread();
    int c = getState();
    // 有写锁且持有者不是自己，直接失败（自己持写锁时可以降级拿读锁）
    if (exclusiveCount(c) != 0 &&
        getExclusiveOwnerThread() != current)
        return -1;
    int r = sharedCount(c);
    if (!readerShouldBlock() &&
        r < MAX_COUNT &&
        compareAndSetState(c, c + SHARED_UNIT)) {
        // 记录 firstReader / readHolds 等统计信息
        return 1;
    }
    return fullTryAcquireShared(current);   // 自旋重试，处理读锁计数和公平性
}
```

**锁降级**：持有写锁 → 获取读锁 → 释放写锁。这个顺序是安全的，因为写锁还没释放时，读锁一定能拿到；等读锁到手再放写锁，中间数据不会被其他写线程改掉。

```java
lock.writeLock().lock();
try {
    // 修改数据
    lock.readLock().lock();     // 先拿读锁
} finally {
    lock.writeLock().unlock();  // 再放写锁，降级完成
}
try {
    // 此时仍持有读锁，数据不会被写线程改
} finally {
    lock.readLock().unlock();
}
```

**反过来不行**：先放写锁再拿读锁，中间会有一个空窗期，别的写线程可能插进来改数据；而"读锁升级为写锁"在 `tryAcquire` 里会直接失败（`exclusiveCount(c) != 0` 且 owner 不是自己），如果实现成阻塞等待，就会自己等自己，死锁。

**读写锁适合什么场景？** 读多写少、临界区不太短。如果读写比例接近 1:1，或者写操作很频繁，读写锁的记账开销和写锁饥饿风险会让它不如一把普通互斥锁。

## 十一、synchronized 和 ReentrantLock 怎么选

这是面试必问的对比题，但答案不该是背表格，而是搞清楚两者的实现层级：

| 维度 | synchronized | ReentrantLock |
| --- | --- | --- |
| 实现层级 | JVM 内置，字节码 `monitorenter/monitorexit` | JDK 层，基于 AQS |
| 锁释放 | 代码块结束/异常自动释放 | 必须手动 `unlock()`，放 `finally` |
| 公平性 | 非公平 | 可选公平/非公平 |
| 可中断 | 不支持 | `lockInterruptibly()` |
| 超时 | 不支持 | `tryLock(timeout, unit)` |
| 条件队列 | 一个 `wait/notify` 集合 | 多个 `Condition` |
| 锁升级 | 偏向锁 → 轻量级锁 → 重量级锁 | 无（直接排队） |

选择原则很朴素：

- **普通临界区，优先 `synchronized`**。语法简单、不会忘记释放、JVM 有锁消除/锁粗化等优化。
- **需要公平、可中断、超时、多条件队列**，用 `ReentrantLock`。
- **不要默认认为 ReentrantLock 更快**。在低竞争场景下，synchronized 经过偏向锁优化后往往更快；高竞争下两者的差距也没有想象中大，真正的瓶颈通常在临界区里的 IO 或锁的粒度。

## 十二、volatile：AQS 的 state 为什么能这么写

AQS 的 state 之所以敢用 `volatile int` + CAS，前提是理解 volatile 到底保证了什么。

**保证可见性。** 写 volatile 变量时，会把写缓冲刷到主内存，并让其他 CPU 核心里对应的缓存行失效；读的时候强制从主内存读最新值。

**禁止重排序。** 编译器会在 volatile 读写前后插入内存屏障：

- 写之前：StoreStore，保证前面的普通写先完成。
- 写之后：StoreLoad，保证写完对其他线程可见。
- 读之后：LoadLoad + LoadStore，保证后面的读写不会跑到读之前。

**但不保证原子性。** 这是最容易翻车的地方：

```java
private volatile int count = 0;

public void increment() {
    count++;   // 读 → 加一 → 写回，三步，并发下依然会丢更新
}
```

`count++` 对应三条字节码，volatile 只能保证每一步看到的是最新值，不能保证三步之间不被打断。要原子递增就用 `AtomicInteger`，它底层是 CAS 自旋。

**双重检查锁（DCL）为什么要加 volatile：**

```java
public class Singleton {
    private static volatile Singleton instance;

    public static Singleton getInstance() {
        if (instance == null) {
            synchronized (Singleton.class) {
                if (instance == null) {
                    instance = new Singleton();
                }
            }
        }
        return instance;
    }
}
```

`new Singleton()` 在三件事上不是原子的：

1. 分配内存。
2. 调用构造器初始化。
3. 把引用赋值给 `instance`。

如果没有 volatile，步骤 2 和 3 可能被重排序。另一个线程在第一个 `if (instance == null)` 处看到引用已经非空，直接返回，就拿到了一个构造器还没执行完的对象。`volatile` 禁止了这个重排序，保证"引用可见时，对象一定初始化完成"。

**典型使用场景**：状态标记位、DCL 单例、配置热更新、"写一次读多次"的发布场景。判断标准是：**变量本身不参与复合运算，只做单次读写。**

![volatile 与双重检查锁：new 对象的三步与指令重排](/images/volatile-dcl.png)

## 十三、CompletableFuture：为什么项目里到处都是它

AQS 讲的是"怎么排队"，CompletableFuture 讲的是"怎么不排队"。一个接口要同时查用户、订单、商品，串行调用是三次 RT 相加，并行调用只取最慢的那个：

```java
CompletableFuture<User> userFuture =
    CompletableFuture.supplyAsync(() -> getUser(userId), executor);
CompletableFuture<Order> orderFuture =
    CompletableFuture.supplyAsync(() -> getOrder(userId), executor);
CompletableFuture<Product> productFuture =
    CompletableFuture.supplyAsync(() -> getProduct(userId), executor);

CompletableFuture.allOf(userFuture, orderFuture, productFuture).join();

User user = userFuture.join();
Order order = orderFuture.join();
Product product = productFuture.join();
```

几个 API 的区别要分清：

- `thenApply`：转换结果，`T -> U`，同步执行。
- `thenCompose`：串联另一个异步任务，`T -> CompletableFuture<U>`，避免嵌套。
- `thenCombine`：合并两个独立任务的结果。
- `allOf`：等全部完成，返回 `CompletableFuture<Void>`，结果要自己 `join` 取。
- `exceptionally` / `handle` / `whenComplete`：异常兜底，`handle` 能同时拿到结果和异常。

两个坑：

1. **一定要传自定义线程池。** 默认用 `ForkJoinPool.commonPool()`，核心数是 CPU-1，跑 IO 任务会拖垮整个 JVM 的公共池。
2. **`join()` 仍然会阻塞。** 并行化只对"互相独立"的任务有效，有依赖关系还硬拆，只会增加复杂度。下游服务能不能扛住并发，也要提前评估。

## 十四、线程池隔离：别让一个慢接口拖垮整个系统

CompletableFuture 解决"并行"，线程池隔离解决"隔离"。核心思想是：**不同业务用不同的线程池，故障不扩散。**

假设全站共用一个线程池：

1. 外部 HTTP 服务突然变慢，RT 从 50ms 涨到 5s。
2. 每个请求都占住一个工作线程等待。
3. 线程池被占满，队列开始堆积。
4. 数据库查询任务拿不到线程，整个系统雪崩。

隔离之后，HTTP 调用慢只会打满它自己的池子，数据库、缓存这些核心链路的线程池不受影响。

参数怎么定：

- **CPU 密集型**：线程数接近核数，`N + 1`。
- **IO 密集型**：可以适当放大，但要结合下游承载能力和内存开销，不是越大越好。
- **队列**：必须有界。无界队列会把 OOM 藏在"任务堆积"里。
- **超时**：任务要有超时，避免线程被永久占住。
- **监控**：活跃线程数、队列长度、任务耗时 P99、拒绝次数。

拒绝策略四种，选哪个取决于业务语义：

| 策略 | 行为 | 适用 |
| --- | --- | --- |
| AbortPolicy | 抛 `RejectedExecutionException` | 核心业务，快速失败、明确告警 |
| CallerRunsPolicy | 调用线程自己执行 | 允许反压、不能丢任务的场景 |
| DiscardPolicy | 静默丢弃 | 日志、埋点等可丢数据 |
| DiscardOldestPolicy | 丢队首最老的任务 | 只关心最新数据的场景 |

我一般默认 `AbortPolicy`：**拒绝要能被看见，降级和重试交给上层决定。** `CallerRunsPolicy` 适合做反压，但要小心它把 Tomcat 的工作线程也拖住。

## 十五、面试速答卡

**Q：AQS 是什么？**
一个用 `volatile int state` + CAS + 双向同步队列 + `LockSupport` 实现的同步器框架，通过模板方法把"资源定义"留给子类。

**Q：AQS 怎么阻塞和唤醒线程？**
抢不到资源的线程包装成 Node 入队，把前驱 `waitStatus` 置为 SIGNAL 后 `park()`；前驱释放时 `unparkSuccessor` 唤醒后继，被唤醒的线程重新 `tryAcquire`。

**Q：为什么队列是双向的？**
要看前驱判断是否有资格抢锁、要支持取消节点摘链、要在 `next` 不可靠时从 tail 反向找后继。

**Q：ReentrantLock 公平和非公平的区别？**
非公平锁在 `lock()` 和 `tryAcquire` 里各有一次直接 CAS 插队；公平锁多了 `hasQueuedPredecessors()` 检查。非公平吞吐更高，公平避免饥饿但切换更多。

**Q：可重入怎么实现？**
state 记录重入次数，同一线程再次加锁时 `setState(c + 1)`，解锁时减一，减到 0 才清空 owner 并唤醒后继。

**Q：读写锁怎么用一个 int 存两个状态？**
高 16 位存读锁数量，低 16 位存写锁重入次数，读锁加一等于 state 加 65536。

**Q：为什么读写锁不支持锁升级？**
读锁可以多个线程同时持有，升级需要等待其他读锁释放，而这些读锁可能也在等升级，互相等待造成死锁。

**Q：volatile 能保证什么？**
可见性和有序性（禁止重排序），不保证原子性；典型用途是状态标记和 DCL 单例。

## 十六、一张图收尾

把整条链路串起来看：

```text
lock()
  ├─ 非公平：CAS(state, 0, 1) 成功 → 拿到锁
  └─ 失败 → acquire(1)
        ├─ tryAcquire 再试一次（非公平还能插队）
        └─ 失败 → addWaiter 入队（CAS tail，双向链接）
              └─ acquireQueued
                    ├─ 前驱是 head → tryAcquire
                    ├─ 失败 → 前驱置 SIGNAL
                    └─ park() 挂起
unlock()
  └─ release(1)
        ├─ tryRelease：state - 1，减到 0 清 owner
        └─ unparkSuccessor：唤醒 head 后面第一个有效节点
```

理解了这张图，AQS 就不再是一句"volatile state + FIFO 队列"的背诵题，而是一条能被追问到底的状态流转链路。面试官继续问 CLH、问取消、问公平、问读写锁，答案都长在这条链路上。
