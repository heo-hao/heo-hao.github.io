---
title: Linux I/O 多路复用与 epoll 深度解析：红黑树、就绪链表、LT/ET 与 Redis、Java NIO 一次讲透
date: 2026-12-17
series: 后端网络与并发
tags: [Linux, epoll, IO多路复用, Redis, Java NIO, 高并发]
summary: epoll 快不是因为“一个线程管很多连接”，而是内核用红黑树保存注册的 FD、就绪链表保存已就绪事件，epoll_wait 只取就绪链表，不用每次扫描全部连接；ET 模式还必须配合非阻塞读。
titleVariants:
  csdn: epoll 底层原理是什么？红黑树、就绪链表、LT 和 ET 一次讲清
  juejin: 面试官问 epoll 为什么快，我讲完红黑树和就绪链表，他又追问 LT 和 ET
  zhihu: epoll 为什么用红黑树加就绪链表？epoll_wait 真的是 O(1) 吗？
  cnblogs: Linux I/O 多路复用与 epoll：select/poll/epoll 对比、LT/ET、Redis 与 Java NIO
  cto: epoll 实战：从 select 到 epoll，LT/ET 选型与高并发网络编程
  oschina: epoll 的底层实现：为什么是红黑树 + 就绪链表？
  wechat: 一文吃透 epoll：红黑树、就绪链表、LT/ET、Redis 单线程与 Java NIO
  xhs: epoll 为什么快？5 张图讲透
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, xhs]
slug: linux-epoll-io-multiplexing
repo: heo-hao/heo-hao.github.io
host: heo-hao.github.io
---

知识模块：

- I/O 基础概念：阻塞 I/O、非阻塞 I/O、同步 I/O、异步 I/O。
- I/O 多路复用：解决什么问题，为什么需要它。
- select、poll、epoll：三种机制的底层原理、数据结构和性能差异。
- epoll 深入实现：红黑树、就绪链表、回调机制、`epoll_wait()`。
- LT 和 ET：水平触发、边缘触发，以及 ET 如何保证数据读完。
- Redis 网络模型：Reactor、事件循环、单线程命令执行、I/O 多路复用。
- Java 网络 I/O：BIO、NIO、AIO，以及 Selector 与 epoll 的关系。
- 高性能网络编程：HTTP/2 多路复用、TCP 阻塞、零拷贝、mmap、sendfile、io_uring 等。

I/O 多路复用最核心的价值，是让一个线程能够同时监控大量 Socket 的 I/O 就绪状态，而不需要为每一个连接都创建一个线程。

但它并不是让一个线程同时执行多个网络读写操作，而是让一个线程能够高效地管理多个连接，发现哪些连接已经可以进行 I/O 操作，再处理对应事件。

## 一、先理解 I/O：为什么需要 I/O 多路复用？

### 1. 什么是网络 I/O？

我们以一个服务器接收客户端请求为例。

假设客户端向服务器发送：

```http
GET /user/100 HTTP/1.1
Host: example.com
```

服务器需要完成：

- 从网卡接收网络数据。
- 数据经过网卡、DMA、内核网络协议栈。
- TCP 协议栈将数据放入对应 Socket 的接收缓冲区。
- 应用程序从 Socket 接收缓冲区读取数据。
- 解析 HTTP 请求。
- 处理业务逻辑。
- 将响应数据写入 Socket 发送缓冲区。
- 由内核网络协议栈发送数据。

其中，应用程序与内核之间的数据交换，就是我们通常讨论的 I/O 操作。

网络编程中，Socket 是应用程序与内核网络协议栈交互的重要接口。

### 2. 什么是阻塞 I/O？

阻塞 I/O（Blocking I/O，BIO）是最直观的 I/O 方式。

例如：

```c
int n = read(fd, buffer, sizeof(buffer));
```

假设 Socket 接收缓冲区没有数据。

那么执行 `read()` 时：

- 应用程序调用 `read()`。
- 通过系统调用进入内核。
- 内核发现接收缓冲区没有数据。
- 当前线程进入等待状态。
- 操作系统将线程挂起，调度其他线程执行。
- 当数据到达后，内核唤醒线程。
- 数据从内核缓冲区复制到用户缓冲区。
- `read()` 返回，应用程序继续执行。

阻塞 I/O 执行过程:

1. 应用线程调用 read()
2. 检查 Socket 接收缓冲区
3. 没有数据：线程阻塞，等待数据
4. 数据到达，内核唤醒线程
5. 数据复制到用户缓冲区，read 返回

核心问题：

假设服务器有 10,000 个客户端连接。

如果每个连接都采用阻塞 I/O，并且一个线程负责一个连接，那么：

```text
客户端 1 -> 线程 1 -> read() 阻塞
客户端 2 -> 线程 2 -> read() 阻塞
客户端 3 -> 线程 3 -> read() 阻塞
...
客户端 10000 -> 线程 10000
```

大量线程可能处于阻塞状态。

这会带来几个问题：

- 线程栈占用大量内存。
- 线程创建、销毁存在开销。
- 大量线程竞争 CPU。
- 上下文切换成本较高。
- 大量线程处于等待状态，CPU 利用率并不高。

这就是 I/O 多路复用要解决的核心问题之一。

### 3. 什么是非阻塞 I/O？

非阻塞 I/O（Non-blocking I/O）与阻塞 I/O 的主要区别是：

当 Socket 接收缓冲区没有数据时，非阻塞 I/O 不会让线程一直等待，而是立即返回。

例如：

```c
fcntl(fd, F_SETFL, O_NONBLOCK);
```

将 Socket 设置为非阻塞模式。

然后：

```c
int n = read(fd, buffer, sizeof(buffer));
```

如果当前没有数据，可能返回：

```c
-1
errno = EAGAIN
```

表示当前没有数据可读，稍后可以重试。

执行过程：

```text
调用 read()
    |
    v
检查接收缓冲区
    |
    +---- 有数据 ----> 读取数据并返回
    |
    +---- 没有数据 --> 立即返回 EAGAIN
```

非阻塞 I/O 解决了线程一直等待的问题，但又产生了新的问题：

如果我有 10,000 个 Socket，如何知道哪个 Socket 已经有数据了？

如果不断轮询：

```c
while (1) {
    for (int i = 0; i < 10000; i++) {
        read(fd[i], buffer, sizeof(buffer));
    }
}
```

这就是忙轮询的典型思路。

即使没有数据，也要不断遍历所有 Socket，浪费 CPU。

于是就引出了 I/O 多路复用。

### 4. 什么是 I/O 多路复用？

I/O 多路复用（I/O Multiplexing）的核心思想是：

通过一个系统调用，同时监控多个文件描述符（File Descriptor，FD）的 I/O 状态，当其中某些 FD 就绪时，再通知应用程序处理。

例如，服务器有 10,000 个 Socket：

```text
Socket 1
Socket 2
Socket 3
...
Socket 10000
```

如果使用 epoll：

```text
应用程序
    |
    | epoll_wait()
    v
Linux 内核 epoll
    |
    +---- 监控 Socket 1
    +---- 监控 Socket 2
    +---- 监控 Socket 3
    ...
    +---- 监控 Socket 10000
```

假设只有 Socket 3、Socket 500、Socket 9000 有数据。

内核就可以只返回这些就绪的 Socket：

```text
Socket 3
Socket 500
Socket 9000
```

应用程序只需要处理这几个连接，而不是不断扫描全部 10,000 个连接。

![epoll 工作模式：内核只返回就绪的 Socket（3、9、18）](/images/epoll-multiplex.png)

这里要特别注意三个概念：

- 多路：多个 Socket。
- 复用：多个 Socket 复用一个或少量线程进行事件监控。
- I/O：网络读写等操作。

### 5. I/O 多路复用解决的到底是什么问题？

面试官经常会问：

> I/O 多路复用是为了解决什么问题？

标准回答：

> 主要是解决一个线程如何高效管理大量 I/O 连接的问题。传统阻塞 I/O 通常需要为每个连接分配一个线程，大量连接会带来线程资源和上下文切换开销；非阻塞 I/O 虽然不会阻塞线程，但如果依靠应用层轮询所有连接，又会浪费 CPU。I/O 多路复用通过 select、poll、epoll 等机制，让一个线程同时监控多个文件描述符，只在有 I/O 事件就绪时通知应用程序处理，从而提高连接管理效率。

## 二、I/O 多路复用的核心机制：select、poll、epoll

Linux 中最经典的三种 I/O 多路复用机制：

- select
- poll
- epoll

它们的目标一样：

监控多个 FD，返回已经就绪的 FD。

但是底层实现和性能差异比较大。

### 1. select 的原理

select 是比较早期的 I/O 多路复用机制。

核心函数：

```c
int select(
    int nfds,
    fd_set *readfds,
    fd_set *writefds,
    fd_set *exceptfds,
    struct timeval *timeout
);
```

它可以同时监控：

- 哪些 FD 可读。
- 哪些 FD 可写。
- 哪些 FD 出现异常。

#### select 如何工作？

假设服务器有 5 个 Socket：

```text
fd = 3
fd = 4
fd = 5
fd = 6
fd = 7
```

应用程序首先创建一个 `fd_set`：

```c
fd_set readfds;

FD_ZERO(&readfds);

FD_SET(3, &readfds);
FD_SET(4, &readfds);
FD_SET(5, &readfds);
FD_SET(6, &readfds);
FD_SET(7, &readfds);
```

然后调用：

```c
select(maxfd + 1, &readfds, NULL, NULL, NULL);
```

内核会检查这些 FD 的状态。

假设：

```text
fd 3：没有数据
fd 4：有数据
fd 5：没有数据
fd 6：有数据
fd 7：没有数据
```

select 返回后，`readfds` 中只保留就绪的 FD。

应用程序再遍历：

```c
for (int i = 0; i <= maxfd; i++) {
    if (FD_ISSET(i, &readfds)) {
        // 处理可读事件
    }
}
```

#### select 的问题在哪里？

主要有三个。

第一：存在 FD 数量限制。

传统 Linux/glibc 环境中，`fd_set` 通常受 `FD_SETSIZE` 限制，常见默认值为 1024。

这意味着它不适合直接管理大量连接。

注意这是用户态接口的数据结构限制，并不等于 Linux 进程最多只能打开 1024 个文件描述符。实际 FD 数量还受进程资源限制等因素影响。

第二：每次调用都需要重新传递 FD 集合。

因为 select 会修改传入的 `fd_set`，所以每次调用前通常需要重新设置监控集合。

而且每次调用都涉及用户态与内核态之间的数据传递。

第三：内核需要遍历 FD 集合。

select 需要扫描被监控的 FD，检查哪些 FD 已经就绪。

应用程序拿到结果后，通常也需要遍历 FD 集合，判断哪些 FD 已经就绪。

因此，FD 数量越多，扫描成本越明显。

时间复杂度通常描述为：O(n)

其中 是被监控的 FD 数量。

### 2. poll 的原理

poll 是对 select 的改进。

核心函数：

```c
int poll(
    struct pollfd *fds,
    nfds_t nfds,
    int timeout
);
```

其中：

```c
struct pollfd {
    int fd;
    short events;
    short revents;
};
```

相比 select，poll 使用数组保存 FD 和事件，而不是固定大小的位图。

例如：

```c
struct pollfd fds[5];

fds[0].fd = 3;
fds[0].events = POLLIN;

fds[1].fd = 4;
fds[1].events = POLLIN;
```

然后：

```c
poll(fds, 5, -1);
```

当有 FD 就绪时，内核会在对应的 `revents` 中设置实际发生的事件。

#### poll 相比 select 有什么改进？

第一，不再受传统 fd_set 的 1024 位限制。

poll 使用数组传递 FD，具体可监控数量受内存、系统资源和进程 FD 限制影响。

第二，使用 events 和 revents 分离关注事件与返回事件。

select 的输入输出集合是同一份结构，poll 将两者分开，使用上更清晰。

第三，不需要位图重新设置。

poll 的事件关注字段 `events` 不会因为返回结果而被覆盖。

但是 poll 仍然存在一个核心问题：

每次调用仍然需要把 FD 数组交给内核，并且内核仍然需要遍历这些 FD。

所以它并没有从根本上解决大量 FD 扫描的问题。

时间复杂度通常也是：O(n)

### 3. epoll 的原理

epoll 是 Linux 提供的高效 I/O 多路复用机制。

它的核心思想与 select、poll 有明显区别：

select 和 poll 更像是每次调用时把需要监控的 FD 集合交给内核；epoll 则允许应用程序提前注册需要监控的 FD，由内核维护监控结构，并在 FD 就绪时将事件放入就绪队列。

epoll 有三个核心 API：

```c
int epoll_create1(int flags);

int epoll_ctl(
    int epfd,
    int op,
    int fd,
    struct epoll_event *event
);

int epoll_wait(
    int epfd,
    struct epoll_event *events,
    int maxevents,
    int timeout
);
```

分别负责：

| API | 作用 |
|-|-|
| epoll_create1() | 创建 epoll 实例 |
| epoll_ctl() | 添加、修改、删除需要监控的 FD |
| epoll_wait() | 等待并获取已经就绪的事件 |

#### 第一步：创建 epoll 实例

```c
int epfd = epoll_create1(0);
```

内核会创建一个 epoll 实例，应用程序拿到一个 epoll FD。

这个 epoll FD 代表一个内核维护的事件监控对象。

#### 第二步：注册需要监控的 FD

```c
struct epoll_event ev;

ev.events = EPOLLIN;
ev.data.fd = client_fd;

epoll_ctl(
    epfd,
    EPOLL_CTL_ADD,
    client_fd,
    &ev
);
```

含义：

监控 `client_fd`，当它发生可读事件时通知应用程序。

常见事件：

| 事件 | 含义 |
|-|-|
| EPOLLIN | 可读 |
| EPOLLOUT | 可写 |
| EPOLLERR | 错误 |
| EPOLLHUP | 挂断 |
| EPOLLRDHUP | 对端关闭连接或半关闭 |
| EPOLLET | 使用边缘触发模式 |
| EPOLLONESHOT | 事件触发一次后，需要重新设置才能继续触发 |

#### 第三步：等待事件

```c
struct epoll_event events[1024];

int n = epoll_wait(
    epfd,
    events,
    1024,
    -1
);
```

如果当前没有 FD 就绪，线程就会等待。

当有 Socket 可读或可写时，内核会唤醒等待的线程，并返回就绪事件。

例如：

```text
监控了 10000 个 Socket

实际就绪：
fd 3
fd 100
fd 5000

epoll_wait() 返回 3 个事件
```

应用程序只需要处理返回的三个事件。

这就是 epoll 高效的一个重要原因。

## 三、epoll 底层到底是怎么实现的？

常见问题有：

- epoll 内部使用什么数据结构？
- 为什么使用红黑树？
- 为什么还需要就绪链表？
- FD 注册到 epoll 后，内核做了什么？
- Socket 有数据到达时，epoll 如何知道？
- epoll_wait 为什么常说是 O(1)？
- 红黑树和链表分别承担什么职责？

### 1. epoll 的核心数据结构

在 Linux 经典 epoll 实现中，一个 epoll 实例主要涉及两类核心结构：

- 红黑树：保存需要监控的 FD。
- 就绪链表：保存已经发生事件、需要通知应用程序的 FD。

可以把它理解为：

![epoll 内部结构：红黑树保存监控 FD，就绪链表保存就绪事件](/images/epoll-structure.png)

### 2. 为什么使用红黑树？

假设一个服务器需要监控 10 万个 Socket：

```text
FD 1
FD 2
FD 3
...
FD 100000
```

这些 FD 需要被注册到 epoll 中。

内核必须能够快速完成：

- 添加 FD。
- 删除 FD。
- 查找 FD 是否已经注册。
- 修改 FD 关注的事件。

如果使用普通数组，查找可能需要遍历，时间复杂度为：O(n)

红黑树是一种自平衡二叉搜索树。

它能够保证：$O(\log n)$

因此，epoll 使用红黑树维护监控集合，可以高效地处理 FD 的注册、删除和查找。

例如：

```text
              FD 50
             /     \
          FD 20    FD 80
          /  \      /  \
       FD10 FD30  FD70 FD90
```

这里的 FD 只是示意，实际内核中的红黑树节点是 epoll 对应的监控项，而不是直接把一个整数 FD 简单地放进树里。

### 3. 为什么还需要就绪链表？

红黑树解决的是：

如何高效管理所有需要监控的 FD。

但它不能直接解决另一个问题：

如何快速获取已经发生事件的 FD？

假设监控了 10 万个 Socket，但只有 10 个 Socket 有数据。

如果每次 `epoll_wait()` 都遍历红黑树，检查所有 Socket 是否就绪，那么仍然需要扫描 10 万个节点。

这显然不够高效。

因此，epoll 还维护了一个就绪链表（ready list）。

当某个 Socket 发生就绪事件时，内核通过回调机制将对应的 epoll 监控项加入就绪链表。

例如：

```text
监控集合：100000 个 FD

实际就绪：
FD 10
FD 100
FD 500
```

就绪链表：

```text
FD 10 -> FD 100 -> FD 500
```

调用 `epoll_wait()` 时，就可以从就绪链表中获取事件，而不必每次扫描所有被监控的 FD。

因此两种数据结构的分工是：

| 数据结构 | 解决的问题 | 主要操作 |
|-|-|-|
| 红黑树 | 管理监控集合 | 添加、查找、删除 |
| 就绪链表 | 管理已经就绪的事件 | 加入、获取、移除 |

### 4. epoll 的事件回调机制是什么？

假设服务器注册了一个 Socket：

```c
epoll_ctl(epfd, EPOLL_CTL_ADD, client_fd, &ev);
```

内核会为这个 FD 创建相应的监控项，并建立与 Socket 等待队列相关的事件回调关系。

当客户端发送数据时，大致发生以下过程：

- 网卡接收到网络数据。
- 数据进入 Linux 网络协议栈。
- TCP 协议栈处理数据。
- 数据进入对应 Socket 的接收缓冲区。
- Socket 的等待队列被唤醒。
- epoll 注册的回调函数得到执行。
- 回调函数检查对应事件是否满足关注条件。
- 将对应监控项加入 epoll 的就绪链表。
- 如果有线程正在 `epoll_wait()` 中等待，内核会根据条件唤醒它。
- 应用程序获得就绪事件并处理数据。

epoll 事件产生与通知过程：

1. 客户端发送数据
2. 网卡 / DMA / Linux 网络协议栈
3. 数据进入 Socket 接收缓冲区
4. 事件回调：唤醒等待队列，执行 epoll 回调
5. 将监控项加入就绪链表
6. 唤醒 epoll_wait() 等待线程
7. 返回就绪事件，应用程序读取数据

这里的关键在于：

epoll 不是等到 epoll_wait() 执行时才去遍历所有 Socket 检查数据，而是通过 Socket 就绪时的回调机制，提前维护就绪事件集合。

这就是它区别于 select、poll 的重要实现特点。

> 注意：具体内核实现中还涉及等待队列、epitem、epoll_callback、就绪链表的并发保护、事件重新检查等机制。上面的流程是核心逻辑的抽象，不代表每次网络事件都严格只执行一次回调或只发生一次唤醒。

### 5. epoll_wait() 为什么说是 O(1)？

这是一个非常容易被问错的问题。

很多面试答案会说：

> epoll 使用红黑树和链表，所以 epoll_wait() 的时间复杂度是 O(1)。

这个说法不够严谨。

正确理解应该是：

- 红黑树用于管理监控集合，不需要每次 `epoll_wait()` 都遍历整棵树。
- 就绪链表让 epoll 可以直接获取已经就绪的事件。
- 如果只有少量 FD 就绪，获取这些事件的成本主要与就绪事件数量有关，而不是与全部注册 FD 数量有关。

假设：

```text
总共监控 100000 个 FD

只有 10 个 FD 就绪
```

`epoll_wait()` 不需要把 10 万个 FD 全部检查一遍。

可以近似理解为：O(k)

其中 k 是本次返回的就绪事件数量。

如果一次只返回一个事件，那么获取该事件的工作可以近似看作常数级。

但严格来说：

epoll_wait() 并不能在所有场景下保证 O(1)。

它的实际成本还受到以下因素影响：

- 本次返回多少个事件。
- 就绪链表中的事件数量。
- 事件复制到用户态的成本。
- 锁竞争和线程唤醒。
- 是否需要重新检查事件状态。
- 内核版本和具体实现细节。

因此，面试中更准确的说法是：

> epoll 的核心优势不是简单地让所有操作都变成 O(1)，而是通过红黑树维护监控集合，通过回调机制维护就绪链表，使事件获取不再需要每次遍历全部 FD。它的等待和事件获取成本主要与就绪事件数量相关，而不是与监控的全部连接数量线性相关。

## 四、select、poll、epoll 的区别：面试必答对比

### 1. 三者底层区别

| 对比维度 | select | poll | epoll |
|-|-|-|-|
| FD 存储结构 | fd_set 位图 | pollfd 数组 | 内核维护的监控结构 |
| 典型内核实现 | 遍历 FD | 遍历 FD | 红黑树 + 就绪链表 |
| FD 数量限制 | 传统 fd_set 有固定上限 | 无固定 1024 位限制 | 受系统资源限制 |
| 每次调用传递监控集合 | 是 | 是 | 不需要每次重新传递全部集合 |
| 内核检查方式 | 遍历 | 遍历 | 就绪事件回调维护 |
| 应用获取结果 | 遍历集合 | 遍历数组 | 获取返回的就绪事件 |
| 时间复杂度特征 |  |  | 主要与就绪事件数相关 |
| 触发方式 | 水平触发语义 | 水平触发语义 | LT / ET |

### 2. 为什么 epoll 更适合高并发场景？

假设有两种场景：

场景 A：连接很多，但只有少数连接活跃

监控连接数：100,000

就绪连接数：100

- select / poll：每轮通常需要扫描监控集合。
- epoll：通过就绪链表获取活跃事件，避免每轮扫描全部连接。
- epoll 优势明显

场景 B：连接数量少，而且大部分连接都活跃

监控连接数：100

就绪连接数：90

- select / poll：扫描成本很小。
- epoll：也有注册、维护、回调、事件复制等成本。
- 不一定 epoll 在所有情况下都更快

所以面试官问：

> 为什么 epoll 更适合高并发？

应该回答：

> 因为高并发场景中，通常存在大量连接，但某一时刻真正就绪的连接只是其中一部分。select 和 poll 每次调用都需要遍历监控集合，成本与 FD 总数相关；epoll 则通过内核维护的监控集合和就绪链表，在事件发生时通过回调机制加入就绪队列，应用程序主要处理已经就绪的 FD。因此，在大量连接、少量活跃连接的场景下，epoll 更有优势。

还要补充一句：

epoll 解决的是 I/O 事件管理效率问题，不是无限制提高服务器吞吐量。

服务器最终仍然受 CPU、内存、网络带宽、连接状态、业务处理耗时等因素限制。

### 3. select、poll、epoll 如何选择？

- 少量连接、兼容性要求高：select 或 poll 仍然可以使用。
- 需要避免 select 的 fd_set 固定大小限制：可以使用 poll。
- Linux 大量并发连接：通常优先考虑 epoll。
- 跨平台网络库：通常会封装统一的事件循环接口，在 Linux 使用 epoll，在其他平台使用对应的事件通知机制。

## 五、epoll 的 LT 和 ET 模式

epoll 支持两种触发模式：

- LT：Level Triggered，水平触发。
- ET：Edge Triggered，边缘触发。

### 1. 什么是 LT 水平触发？

水平触发是 epoll 的默认模式。

核心思想：

只要文件描述符仍然处于就绪状态，epoll 就会持续通知应用程序。

假设 Socket 接收缓冲区有 100 字节数据。

第一次读取：

```c
read(fd, buffer, 20);
```

读取 20 字节后，还剩下 80 字节。

此时接收缓冲区仍然有数据，所以 Socket 仍然是可读状态。

下一次调用：

```c
epoll_wait(epfd, events, 1024, -1);
```

仍然可能收到这个 FD 的可读事件。

过程：

```text
缓冲区：100 字节
    |
    v
触发可读事件
    |
    v
读取 20 字节
    |
    v
剩余 80 字节
    |
    v
仍然可读
    |
    v
再次通知
```

LT 的特点：

- 只要条件满足，就可以持续通知。
- 应用程序不必一次性读完全部数据。
- 编程相对简单。
- 如果没有及时处理，可能反复收到同一个就绪事件。

### 2. 什么是 ET 边缘触发？

边缘触发关注的是状态变化。

可以理解为：

只有当文件描述符从未就绪变成就绪等状态变化发生时，才通知应用程序。

例如：

```text
初始：缓冲区没有数据

客户端发送 100 字节
    |
    v
缓冲区从空变为非空
    |
    v
触发一次 EPOLLIN
    |
    v
应用程序读取 20 字节
    |
    v
还剩 80 字节
```

此时，虽然缓冲区中还剩 80 字节，但没有发生新的状态变化，ET 不保证再次通知。

如果应用程序错误地认为下一次一定还会收到通知，那么剩余的 80 字节就可能一直得不到处理。

因此，ET 通常需要配合非阻塞 Socket 使用，并且在收到事件后持续读取，直到返回 `EAGAIN` 或 `EWOULDBLOCK`。

### 3. LT 和 ET 对比

| 对比项 | LT 水平触发 | ET 边缘触发 |
|-|-|-|
| 触发依据 | 当前是否处于就绪状态 | 就绪状态是否发生变化 |
| 默认模式 | 是 | 否 |
| 是否需要一次读完 | 不需要 | 通常需要 |
| 是否适合非阻塞 I/O | 适合 | 强烈建议配合 |
| 编程复杂度 | 较低 | 较高 |
| 可能的重复通知 | 数据未处理完时可能持续通知 | 不会因为数据仍在就绪就保证重复通知 |

### 4. ET 模式如何保证读完所有数据？

首先设置 Socket 为非阻塞：

```c
fcntl(fd, F_SETFL, O_NONBLOCK);
```

然后收到 `EPOLLIN` 事件时：

```c
char buffer[4096];

while (1) {
    int n = read(fd, buffer, sizeof(buffer));

    if (n > 0) {
        // 处理读取到的数据
        continue;
    }

    if (n == 0) {
        // 对端正常关闭连接
        close(fd);
        break;
    }

    if (errno == EINTR) {
        // 被信号中断，继续读取
        continue;
    }

    if (errno == EAGAIN || errno == EWOULDBLOCK) {
        // 当前接收缓冲区已经读空
        break;
    }

    // 其他错误
    close(fd);
    break;
}
```

这里有几个关键点：

第一，为什么使用非阻塞 I/O？

因为 ET 模式需要持续读取数据，直到缓冲区读空。

如果使用阻塞 Socket，最后一次 `read()` 在数据读完之后可能一直阻塞，导致线程无法处理其他连接。

第二，为什么一直读取到 EAGAIN？

因为 EAGAIN 表示当前已经没有数据可读。

此时可以安全地结束本轮读取，等待下一次事件通知。

第三，为什么要处理 EINTR？

因为系统调用可能被信号中断，出现 `EINTR` 时需要根据具体操作继续重试。

第四，如果数据非常大怎么办？

这就涉及工程中的公平性问题。

如果一个连接持续有大量数据到达，永远读不到 EAGAIN，那么一个线程可能长期处理这个连接，影响其他连接。

工程中可以采用：

- 每次处理限制最大字节数。
- 设置每个连接的读取预算。
- 读取后将尚未处理完的连接放入应用层任务队列。
- 使用事件循环继续调度其他连接。

但这里需要格外注意：

如果 ET 模式下主动停止读取，却又不保证后续继续处理剩余数据，就可能丢失处理机会。

因此，要么持续读到 EAGAIN，要么应用程序自己维护待处理状态，确保后续能够继续读取。

### 5. LT 和 ET 应该怎么选择？

- LT：更简单，适合普通网络服务，出错概率较低。
- ET：减少重复通知，在特定高性能网络程序中有优势，但对非阻塞 I/O、缓冲区管理和事件调度要求更高。

不要认为 ET 一定比 LT 快。

实际性能取决于连接活跃程度、事件数量、系统调用次数、数据处理方式和调度策略。

## 六、Redis 为什么速度很快？它的 I/O 模型是什么？

Redis 的高性能不是单纯因为使用了 epoll，而是多个设计共同作用的结果。

主要包括：

- 内存数据结构，减少磁盘访问。
- 高效的数据结构和算法。
- 事件驱动架构。
- I/O 多路复用。
- 命令执行模型相对简单。
- 减少锁竞争和线程切换。
- 网络协议和批量处理优化。

### 1. Redis 的网络模型

以 Linux 上的 Redis 为例，Redis 使用事件驱动的 Reactor 思想，并通过 I/O 多路复用机制监控网络事件。

其事件处理框架通常称为 ae（A simple event-driven programming library）。

在 Linux 上，Redis 的事件处理后端可以使用 epoll。

Redis 网络请求处理流程：

1. 客户端发送命令，例如 GET user:100
2. Linux 网络协议栈接收数据
3. Socket 接收缓冲区有数据
4. epoll 检测到可读事件
5. Redis 事件循环读取请求
6. 命令执行，执行 GET / SET 等命令
7. 生成响应并注册可写事件
8. Socket 可写，发送响应
9. 客户端接收结果

### 2. Redis 为什么使用单线程模型？

Redis 传统上采用单线程执行命令的核心思路。

这里说的单线程，主要指命令执行线程，而不是整个 Redis 进程中只有一个线程。

为什么单线程也能处理大量请求？

因为 Redis 使用 I/O 多路复用。

假设：

```text
客户端 A
客户端 B
客户端 C
客户端 D
```

Redis 不需要为每个客户端创建一个线程。

而是：

```text
Redis 主线程
    |
    v
epoll_wait()
    |
    +---- A 有数据
    +---- C 有数据
    +---- D 有数据
    |
    v
读取请求
    |
    v
依次执行命令
    |
    v
返回响应
```

这样有几个好处：

第一，减少线程切换。

不需要为大量客户端连接创建大量线程。

第二，减少锁竞争。

命令执行主要由一个线程完成，避免多个线程同时修改核心数据结构带来的大量锁开销。

第三，事件驱动。

线程不需要一直等待某一个客户端，而是通过事件循环处理就绪连接。

第四，内存操作速度快。

Redis 的核心数据通常存储在内存中，避免了大量磁盘随机访问。

### 3. Redis 单线程是不是完全没有其他线程？

不是。

这是面试常见陷阱。

Redis 6.0 引入了可选的 I/O 线程机制，用于在一定配置下并行处理网络读写任务。

另外，Redis 还有：

- 后台删除线程。
- AOF 后台刷盘相关线程。
- RDB 持久化子进程。
- 其他后台任务线程。

所以更准确的说法：

> Redis 的核心命令执行模型以单线程为主，利用 I/O 多路复用管理大量连接，减少锁竞争和上下文切换。Redis 6.0 之后还引入了可配置的 I/O 多线程，用于网络读写处理，但命令执行并不是简单地全面改成多线程并行。

### 4. Redis 为什么不使用一个线程处理一个客户端？

假设 Redis 有 10 万个客户端：

```text
客户端 1 -> 线程 1
客户端 2 -> 线程 2
...
客户端 100000 -> 线程 100000
```

会产生大量线程资源消耗和上下文切换。

但客户端并不是一直都在发送命令，大多数时候处于空闲或等待状态。

使用 I/O 多路复用之后：

```text
一个事件循环线程
    |
    v
监控 10 万个连接
    |
    v
有事件就处理
```

资源利用效率更高。

### 5. Redis 的完整高性能原因怎么回答？

> Redis 的高性能主要来自多个方面。首先，它将核心数据存储在内存中，避免了磁盘随机访问的开销；其次，采用高效的数据结构和算法；网络层使用 Reactor 事件驱动模型，通过 epoll 等 I/O 多路复用机制管理大量连接，避免一个连接对应一个线程的资源开销；核心命令执行以单线程为主，减少了锁竞争和线程上下文切换。另外，Redis 还通过协议解析、批量处理、流水线等方式减少通信开销。需要注意，Redis 6.0 之后支持可配置的 I/O 多线程，但核心命令执行仍然以单线程模型为主。

## 七、Java 网络 I/O 模型：BIO、NIO、AIO

Java 网络编程中，通常会讲三种 I/O 模型：

- BIO：Blocking I/O，阻塞 I/O。
- NIO：New I/O，Java 中通常指非阻塞 I/O。
- AIO：Asynchronous I/O，异步 I/O。

这里需要特别注意：

Java 的 NIO 和操作系统层面的 I/O 多路复用不是完全等价的概念。Java NIO 是一套 API 和编程模型，其中 Selector 可以在 Linux 上通过 epoll 等机制实现 I/O 多路复用。

### 1. BIO：一个连接对应一个线程

传统 Java Socket：

```java
ServerSocket serverSocket = new ServerSocket(8080);

while (true) {
    Socket socket = serverSocket.accept();

    new Thread(() -> {
        try {
            InputStream in = socket.getInputStream();

            byte[] buffer = new byte[1024];

            int len = in.read(buffer);

            // 处理请求
        } catch (Exception e) {
            e.printStackTrace();
        }
    }).start();
}
```

特点：

- `accept()` 可以阻塞。
- `read()` 可以阻塞。
- 一个连接通常分配一个线程处理。
- 编程简单。
- 大量连接时线程资源开销明显。

实际企业中通常不会无限制地每个连接创建一个新线程，而是使用线程池控制资源。

### 2. NIO：Channel + Buffer + Selector

Java NIO 的三个核心组件：

| 组件 | 作用 |
|-|-|
| Channel | 通道，负责 I/O 数据传输 |
| Buffer | 缓冲区，存放待读取或写入的数据 |
| Selector | 选择器，监听多个 Channel 的事件 |

例如：

```java
Selector selector = Selector.open();

ServerSocketChannel server =
    ServerSocketChannel.open();

server.configureBlocking(false);

server.bind(new InetSocketAddress(8080));

server.register(selector, SelectionKey.OP_ACCEPT);
```

然后：

```java
while (true) {
    selector.select();

    Iterator<SelectionKey> iterator =
        selector.selectedKeys().iterator();

    while (iterator.hasNext()) {
        SelectionKey key = iterator.next();

        iterator.remove();

        if (key.isAcceptable()) {
            // 接收连接
        }

        if (key.isReadable()) {
            // 读取数据
        }

        if (key.isWritable()) {
            // 写入数据
        }
    }
}
```

这里的 `selector.select()` 就承担了 I/O 事件等待的职责。

在 Linux 平台上，JDK 的 Selector 实现可以使用 epoll。

所以底层关系可以理解为：

```text
Java NIO Selector
       |
       v
JDK Linux Selector 实现
       |
       v
epoll
       |
       v
Linux 内核事件机制
```

Java 程序不需要直接调用 C 语言的 `epoll_create1()`、`epoll_ctl()` 和 `epoll_wait()`，JDK 帮我们封装了这些底层细节。

### 3. AIO：异步 I/O

AIO 的核心思想是：

应用程序发起 I/O 请求后，不需要自己等待 I/O 完成，而是由系统或运行时在操作完成后通知应用程序。

Java 传统 AIO API 的例子：

```java
AsynchronousSocketChannel channel =
    AsynchronousSocketChannel.open();

channel.connect(
    new InetSocketAddress("127.0.0.1", 8080),
    null,
    new CompletionHandler<Void, Object>() {

        @Override
        public void completed(
            Void result,
            Object attachment
        ) {
            // 连接完成
        }

        @Override
        public void failed(
            Throwable exc,
            Object attachment
        ) {
            // 连接失败
        }
    }
);
```

异步 I/O 的重点是：

- 应用程序发起操作。
- I/O 操作由系统或运行时继续执行。
- 操作完成后通过回调、Future 等方式通知应用程序。

不过要注意，Java AIO 的实际底层实现与操作系统、JDK 版本有关，不能简单认为 Linux 上所有 Java AIO 都直接对应一个原生的、真正内核异步的网络 I/O 完成机制。

### 4. BIO、NIO、AIO 对比

| 对比项 | BIO | NIO | AIO |
|-|-|-|-|
| 主要模型 | 阻塞 | 非阻塞 + 多路复用 | 异步完成 |
| 典型组件 | Socket | Channel、Buffer、Selector | AsynchronousChannel |
| 线程管理 | 常见一连接一线程 | 少量线程管理多连接 | 完成通知 |
| 适用场景 | 连接数较少 | 高并发网络服务 | 适合异步 I/O 编程场景 |
| 编程复杂度 | 低 | 中高 | 中高 |

Java NIO 中的非阻塞 Socket，并不意味着每次 `read()` 都一定有数据。

例如：

```java
int n = socketChannel.read(buffer);
```

可能返回：

- 大于 0：读取到了数据。
- 0：当前没有数据可读。
- -1：对端已经关闭输入方向。

Selector 负责帮助程序发现哪些 Channel 已经具备可读、可写等条件。

## 八、同步 I/O、异步 I/O 与阻塞、非阻塞有什么区别？

这两个维度经常被混为一谈。

其实它们描述的是不同问题。

### 1. 阻塞和非阻塞：关注调用线程是否等待

- 阻塞：数据没有准备好时，调用线程可能一直等待。
- 非阻塞：数据没有准备好时，调用立即返回。

### 2. 同步和异步：关注 I/O 操作由谁完成，以及应用何时得到完成通知

- 同步 I/O：应用程序发起 I/O 后，需要通过调用、等待或轮询等方式确认操作结果，数据传输完成后才可以继续使用结果。
- 异步 I/O：应用程序提交操作后，系统或运行时负责推进 I/O 操作，完成后再通知应用程序。

Linux 常见 I/O 模型可以这样理解：

| 模型 | 等待数据就绪 | 数据从内核到用户空间 |
|-|-|-|
| 阻塞 I/O | 阻塞等待 | 同步复制 |
| 非阻塞 I/O | 立即返回，应用轮询 | 同步复制 |
| I/O 多路复用 | 阻塞等待多个 FD 就绪 | 同步复制 |
| 信号驱动 I/O | 通过信号通知就绪 | 通常仍需同步读取 |
| 异步 I/O | 提交后不等待 I/O 完成 | 完成后通知 |

这里有一个特别重要的结论：

I/O 多路复用属于同步 I/O 模型，而不是异步 I/O 模型。

为什么？

因为：

```c
epoll_wait()
```

只负责告诉你哪个 Socket 已经就绪。

后面仍然需要应用程序自己调用：

```c
read(fd, buffer, sizeof(buffer));
```

将数据从内核缓冲区复制到用户缓冲区。

也就是说：

```text
I/O 多路复用：

内核告诉你：
Socket 已经有数据可读

应用程序：
自己调用 read() 读取数据
```

它没有直接帮你完成整个 I/O 操作。

真正的异步 I/O 则是提交操作后，由系统或运行时完成数据传输，并在完成时通知应用程序。

> 阻塞和非阻塞关注的是系统调用是否会让当前线程等待；同步和异步关注的是 I/O 操作由谁推进，以及应用程序如何获知操作完成。I/O 多路复用虽然能够同时监听多个 FD，但它本质上仍然属于同步 I/O，因为 epoll 只负责通知 FD 就绪，后续还需要应用程序主动调用 read 或 write 完成数据传输。

## 九、HTTP/2 已经多路复用了，为什么还会发生阻塞？

这道题特别适合结合 TCP 和 HTTP/2 一起理解。

### 1. HTTP/1.1 为什么有队头阻塞？

HTTP/1.1 在一个 TCP 连接上可以使用持久连接，但其响应处理通常受到请求顺序约束。

例如：

```text
请求 A
请求 B
请求 C
```

如果请求 A 的响应很慢，后面的 B、C 就可能无法及时得到响应。

这就是 HTTP 层面的队头阻塞（Head-of-Line Blocking）。

为了缓解这个问题，浏览器历史上会对同一个域名建立多个 TCP 连接，让不同请求分散到不同连接上。

但具体连接数限制会随浏览器版本、协议和网络环境变化，不应把某个固定数字当成所有 Chrome 版本的永久规则。

### 2. HTTP/2 是怎么解决的？

HTTP/2 引入了二进制分帧和 Stream（流）。

一个 TCP 连接上可以同时存在多个逻辑 Stream。

例如：

```text
一个 TCP 连接
    |
    +---- Stream 1：请求 A
    |
    +---- Stream 3：请求 B
    |
    +---- Stream 5：请求 C
```

每个 Stream 可以拆成多个 Frame。

这些 Frame 可以交错传输：

```text
Frame A1
Frame B1
Frame C1
Frame A2
Frame C2
Frame B2
```

接收端根据 Stream ID 将 Frame 重新组装成对应的数据流。

因此，HTTP/2 解决了 HTTP/1.1 在应用层请求和响应顺序上的队头阻塞问题。

### 3. 那为什么 HTTP/2 仍然存在阻塞？

因为 HTTP/2 的多个 Stream 最终共享同一个 TCP 连接。

而 TCP 是一个可靠、有序的字节流协议。

假设：

```text
TCP 数据段：

Segment 1
Segment 2
Segment 3
Segment 4
Segment 5
```

其中 Segment 2 丢失了。

即使 Segment 3、4、5 已经到达接收端，TCP 也必须保证按顺序向上层交付数据。

因此，后面的数据可能需要等待丢失的数据段被重传并恢复顺序。

由于 HTTP/2 的多个 Stream 共享一个 TCP 连接，所以一个 TCP 数据包丢失可能影响整个连接上的多个 Stream。

这就是 HTTP/2 仍然存在的 TCP 层队头阻塞。

![HTTP/2 多路复用下的 TCP 队头阻塞：Segment 2 丢包会阻塞同连接的所有 Stream](/images/http2-hol.png)

### 4. HTTP/3 为什么能解决这个问题？

HTTP/3 使用 QUIC 协议，而 QUIC 基于 UDP 构建。

它的关键优势是：

不同 Stream 可以独立进行可靠传输和按序交付。

假设 Stream A 丢包：

```text
Stream A：丢包，需要重传
Stream B：数据正常，可以继续交付
Stream C：数据正常，可以继续交付
```

Stream A 的数据丢失，不再必然阻塞 Stream B 和 Stream C 的数据交付。

但要注意：

- QUIC 仍然有流量控制和拥塞控制。
- 同一个 Stream 内仍然需要按序交付。
- 连接级别的拥塞和网络故障仍然可能影响多个 Stream。

> HTTP/2 通过二进制分帧和 Stream 实现了应用层多路复用，多个请求可以在同一个 TCP 连接中交错传输，解决了 HTTP/1.1 的应用层队头阻塞。但是 HTTP/2 底层仍然使用 TCP，TCP 必须保证字节流按序交付，一旦某个 TCP 数据段丢失，后续数据可能无法及时交付给上层，从而影响同一连接上的多个 Stream。HTTP/3 使用 QUIC，能够让不同 Stream 的可靠传输相对独立，从而缓解 TCP 层队头阻塞。

## 十、Chrome 浏览器如何管理多个 Tab 的 TCP 连接？

这里需要从浏览器进程模型和网络连接池两个角度理解。

### 1. 一个 Tab 就一定对应一个 TCP 连接吗？

不是。

一个浏览器 Tab 可以加载：

- HTML。
- CSS。
- JavaScript。
- 图片。
- 字体。
- 视频。
- 多个第三方接口。

这些资源可能来自不同域名，也可能来自同一个域名。

浏览器通常会维护网络连接池，复用已经建立的连接。

例如：

```text
Tab A
  |
  +---- example.com
  |
  +---- api.example.com

Tab B
  |
  +---- example.com
  |
  +---- cdn.example.com
```

如果多个 Tab 请求同一个源，并且满足协议、连接复用、安全隔离等条件，浏览器可能复用现有连接。

但不能简单认为所有 Tab 都共享一个连接。

浏览器还需要考虑：

- 不同 Origin。
- Cookie 和身份认证上下文。
- HTTP/2 连接合并条件。
- 代理设置。
- TLS 证书。
- 网络隔离键。
- 连接池策略。

### 2. HTTP/1.1 和 HTTP/2 的连接管理区别

HTTP/1.1：

```text
一个域名
    |
    +---- TCP 连接 1
    +---- TCP 连接 2
    +---- TCP 连接 3
```

通常通过多个 TCP 连接提高并发请求能力。

HTTP/2：

```text
一个域名
    |
    +---- 一个 TCP 连接
              |
              +---- Stream 1
              +---- Stream 3
              +---- Stream 5
              +---- Stream 7
```

多个逻辑请求复用同一个 TCP 连接，减少连接建立和资源开销。

不过，HTTP/2 连接的并发 Stream 数量也可能受服务端 `SETTINGS_MAX_CONCURRENT_STREAMS` 等配置约束。

## 十一、除了 epoll，还有哪些提升 I/O 并发和效率的机制？

需要先区分两个目标：

- 提高 I/O 并发能力：让服务器同时管理更多连接、处理更多 I/O 请求。
- 提高数据传输效率：减少数据复制、系统调用、内存访问等开销。

epoll 主要解决第一个问题中的事件监控效率，但它并不能直接解决所有数据传输成本。

### 1. io_uring：新一代 Linux I/O 接口

`io_uring` 是 Linux 提供的异步 I/O 接口。

它的核心思想是：

通过共享的提交队列和完成队列，让应用程序提交 I/O 请求，内核执行操作，完成后再通知应用程序。

主要有两个队列：

- SQ：Submission Queue，提交队列。
- CQ：Completion Queue，完成队列。

io_uring 的基本流程：

1. 应用程序提交 I/O 请求
2. SQ：提交队列，保存待执行的 I/O 请求
3. Linux 内核执行 I/O
4. CQ：完成队列，保存已经完成的 I/O 结果
5. 应用程序获取完成事件

与 epoll 的主要区别：

| 对比项 | epoll | io_uring |
|-|-|-|
| 核心模式 | I/O 就绪通知 | I/O 提交与完成通知 |
| 应用关注点 | 哪些 FD 可以读写 | 哪些 I/O 操作已经完成 |
| 主要接口 | epoll_ctl / epoll_wait | SQ / CQ |
| 系统调用 | 等待和管理事件 | 可批量提交、获取完成事件 |
| 适合场景 | 大量网络连接管理 | 网络、文件等异步 I/O 场景 |

但要注意：

io_uring 并不意味着任何场景都一定比 epoll 快。实际效果与内核版本、操作类型、缓冲区管理、是否使用轮询模式等因素有关。

### 2. 零拷贝（Zero-copy）

普通文件通过网络发送时，可能经历：

```text
磁盘
  ↓
内核 Page Cache
  ↓
用户态缓冲区
  ↓
Socket 发送缓冲区
  ↓
网卡
```

其中可能发生多次数据复制和上下文切换。

零拷贝的核心思想：

尽可能减少 CPU 参与的数据复制和用户态、内核态之间的数据搬运。

常见技术：

- mmap。
- sendfile。
- splice。
- 带有硬件或驱动支持的零拷贝机制。

注意，零拷贝并不是所有情况下数据完全不发生复制，而是尽量减少不必要的复制。

### 2.1 mmap

`mmap` 可以将文件映射到进程的虚拟地址空间。

普通 read：

```text
文件 Page Cache
      |
      v
复制到用户缓冲区
      |
      v
应用程序处理
```

使用 mmap：

```text
文件 Page Cache
      |
      v
映射到进程虚拟地址空间
      |
      v
应用程序直接访问映射区域
```

这样可以避免传统 `read()` 将文件内容复制到另一个用户态缓冲区的过程。

例如：

```c
void *addr = mmap(
    NULL,
    file_size,
    PROT_READ,
    MAP_PRIVATE,
    fd,
    0
);
```

然后就可以访问：

```c
char *data = (char *)addr;
```

使用完后：

```c
munmap(addr, file_size);
```

mmap 适合：

- 大文件访问。
- 文件随机读取。
- 进程间共享内存。
- 减少用户态与内核态之间的数据复制。

但也需要注意：

- 文件映射不等于数据已经全部加载到内存。
- 首次访问可能触发缺页异常。
- 大文件映射需要合理管理地址空间和映射生命周期。

### 2.2 sendfile

`sendfile()` 适合文件直接发送到 Socket 的场景。

例如：

```c
sendfile(out_fd, in_fd, &offset, count);
```

其中：

- `in_fd`：通常是文件 FD。
- `out_fd`：通常是 Socket FD。
- `count`：希望传输的字节数。

传统方式：

```text
文件
  ↓
内核 Page Cache
  ↓
用户态缓冲区
  ↓
内核 Socket 缓冲区
  ↓
网卡
```

sendfile 可以让数据在内核中完成传输，避免数据经过用户态缓冲区。

在适合的内核、设备和文件系统条件下，还可能进一步利用 DMA、页引用等机制减少数据复制。

典型应用：

- Nginx 静态文件传输。
- 文件下载服务器。
- 大文件网络分发。

### 2.3 mmap 和 sendfile 的区别

| 对比项 | mmap | sendfile |
|-|-|-|
| 核心思想 | 文件映射到用户虚拟地址空间 | 内核中完成文件到 Socket 的传输 |
| 用户态是否能访问文件内容 | 可以 | 不需要应用程序直接访问 |
| 适合场景 | 文件读取、随机访问、共享内存 | 文件直接通过网络发送 |
| 是否适合复杂内容处理 | 适合 | 不适合需要应用程序逐字节处理的场景 |
| 主要收益 | 减少一次传统 read 的数据复制 | 避免文件数据经过用户态缓冲区 |

面试中可以这样回答：

> 如果只是把磁盘文件发送到网络，我会优先考虑 sendfile，因为它可以在内核态完成文件到 Socket 的传输，避免数据反复经过用户态缓冲区。如果应用程序需要直接访问文件内容，或者需要进行随机访问，可以考虑 mmap。

### 3. Direct I/O（直接 I/O）

Direct I/O 通常通过 `O_DIRECT` 实现：

```c
int fd = open(
    "data.bin",
    O_RDONLY | O_DIRECT
);
```

它的主要特点：

尽可能绕过传统 Page Cache，直接在用户缓冲区和存储设备之间进行 I/O。

普通 Buffered I/O：

```text
磁盘
  ↓
Page Cache
  ↓
用户缓冲区
```

Direct I/O：

```text
磁盘
  ↓
用户缓冲区
```

注意，这不代表所有情况下都完全不经过内核，I/O 仍然需要经过内核驱动和存储子系统。

另外，Direct I/O 通常对以下条件有要求：

- 缓冲区地址对齐。
- I/O 长度对齐。
- 文件偏移量对齐。

具体对齐要求取决于设备和文件系统。

适合：

- 数据库存储引擎。
- 自己管理缓存的应用。
- 特定高性能存储场景。

不适合：

- 所有普通文件读取场景。
- 没有必要绕过 Page Cache 的普通业务。

### 4. 其他提升网络 I/O 并发的机制

| 技术 | 主要解决的问题 |
|-|-|
| SO_REUSEPORT | 多个监听 Socket 分担连接接入压力 |
| 多 Reactor | 将连接接入、I/O 处理分配到不同事件循环 |
| 连接池 | 复用已经建立的连接 |
| 批量 I/O | 减少系统调用次数 |
| recvmmsg/sendmmsg | 批量收发 UDP 消息 |
| TCP Fast Open | 在满足条件时减少连接建立阶段的等待 |
| RSS | 网卡接收队列与 CPU 核心分配 |
| RPS/RFS | 优化网络包处理的 CPU 分配 |
| XDP/eBPF | 在网络数据路径上进行高效处理 |
| io_uring | 提交式、完成式异步 I/O |

这里面可以重点理解 `SO_REUSEPORT` 和多 Reactor。

### 4.1 SO_REUSEPORT

传统服务器通常是一个监听 Socket：

```text
                 listen Socket
                       |
                       v
                   accept()
                       |
             分配给工作线程
```

使用 `SO_REUSEPORT`，可以让多个 Socket 监听同一个 IP 和端口：

```text
           同一个 IP:PORT
                 |
       +---------+---------+
       |         |         |
     Socket1   Socket2   Socket3
       |         |         |
    Reactor1  Reactor2  Reactor3
```

内核可以在多个监听 Socket 之间分配新连接，帮助多个工作线程或进程分担连接接入压力。

它适合多核服务器上的高并发网络服务。

### 4.2 多 Reactor 模型

经典 Reactor 架构可以有不同组织方式：

单 Reactor 单线程：

```text
客户端连接
    |
    v
Reactor
    |
    v
事件处理 + 业务处理
```

单 Reactor 多线程：

```text
客户端连接
    |
    v
Reactor
    |
    v
Worker Thread Pool
    |
    v
业务处理
```

主从 Reactor：

```text
客户端连接
    |
    v
Main Reactor
    |
    v
接收连接
    |
    +------> Sub Reactor 1
    |
    +------> Sub Reactor 2
    |
    +------> Sub Reactor 3
                 |
                 v
            Worker Pool
```

主 Reactor 负责接收连接，从 Reactor 负责连接上的 I/O 事件，业务线程池负责耗时业务。

Netty、Nginx 等网络服务框架都可以从 Reactor 思想中找到对应设计。

## 十二、TCP 三次握手之前，服务器需要做什么？

### 1. 服务端启动监听流程

Linux TCP 服务端典型代码：

```c
int listen_fd = socket(
    AF_INET,
    SOCK_STREAM,
    0
);
```

第一步：创建 Socket。

```c
bind(listen_fd, ...);
```

第二步：绑定 IP 和端口。

```c
listen(listen_fd, backlog);
```

第三步：进入监听状态。

之后：

```c
accept(listen_fd, ...);
```

第四步：等待客户端连接。

TCP 服务端启动过程：

1. 启动服务进程
2. 调用 socket() 创建监听 Socket
3. 调用 bind() 绑定 IP 和端口
4. 调用 listen() 进入监听状态
5. 调用 accept() 等待客户端连接

### 2. 客户端连接流程

客户端：

```c
int client_fd = socket(
    AF_INET,
    SOCK_STREAM,
    0
);

connect(client_fd, ...);
```

调用 `connect()` 后，TCP 开始三次握手：

```text
客户端                         服务端

SYN ------------------------>

       <---------------- SYN + ACK

ACK ------------------------>
```

三次握手完成后，连接建立。

服务端的监听 Socket 对应的是等待连接的入口；连接建立后，内核会形成对应的已连接 Socket，供 `accept()` 返回一个新的连接 FD。

这里有个细节：

`accept()` 不是在三次握手开始前执行的，而是在监听状态下等待已经建立的连接。

服务端在调用 `accept()` 之前就可以已经完成 `socket()`、`bind()`、`listen()`。

如果结合 epoll，服务端还可以把监听 Socket 注册到 epoll，等待 `EPOLLIN` 事件。监听 Socket 可读，通常意味着有连接可以被 `accept()`。

## 十三、Buffer 有上限，大文件传输还需要多次切换吗？

假设我们要发送一个 100 MB 的文件。

应用程序定义：

```c
char buffer[4096];
```

每次最多读取 4 KB。

那么：

`100MB / 4KB \approx 25600`

大约需要 25,600 次读取操作才能完成文件读取。

如果每次都执行：

```c
read()
write()
```

那么会产生大量系统调用。

但这里需要区分：

- 系统调用次数。
- 用户态和内核态切换次数。
- 线程上下文切换次数。
- 数据复制次数。

这四个概念不是一回事。

### 1. 系统调用不一定导致线程上下文切换

例如：

```c
read(fd, buffer, 4096);
```

系统调用通常会发生用户态到内核态的切换。

但如果数据已经准备好，系统调用可以很快返回，线程不一定会被调度走。

所以：

用户态和内核态切换，不等于线程上下文切换。

### 2. 如何减少大文件传输的系统调用？

可以采用：

- 增大缓冲区。
- 批量读取和写入。
- sendfile。
- mmap。
- splice。
- io_uring。

例如，使用 sendfile 时，应用程序可以一次提交较大范围的数据传输，内核根据实际情况完成传输。

不需要应用程序每次都执行一次 read，再执行一次 write。

### 3. 零拷贝和 I/O 多路复用有什么关系？

它们解决的是不同问题：

| 技术 | 主要解决的问题 |
|-|-|
| epoll | 如何高效监控大量 Socket |
| mmap | 如何减少文件读取中的数据复制 |
| sendfile | 如何高效完成文件到 Socket 的传输 |
| io_uring | 如何高效提交和获取异步 I/O 操作 |
| 大缓冲区、批量 I/O | 如何减少系统调用次数 |

一个高性能文件服务器完全可以同时使用：

```text
epoll + 非阻塞 Socket + sendfile
```

其中：

- epoll 管理连接。
- 非阻塞 Socket 避免线程因为单个连接等待而阻塞。
- sendfile 提高文件传输效率。

这就是高性能网络服务中不同技术配合使用的典型方式。

## 十四、把这些知识串起来：一个高并发服务器是如何工作的？

假设我们要实现一个支持 10 万连接的 Linux 网络服务器。

整体流程：

- 服务端启动，创建监听 Socket。
- 调用 bind、listen。
- 主 Reactor 通过 epoll 监听连接事件。
- 新连接到来后，调用 accept。
- 将连接分配给某个 Sub Reactor。
- Sub Reactor 使用 epoll 监听连接的可读、可写事件。
- 当连接有数据可读时，读取数据。
- 将请求解析和业务处理交给业务线程池。
- 业务线程完成后，将响应交回对应 Reactor。
- Reactor 注册或等待可写事件。
- Socket 可写时，发送响应。
- 连接关闭后，注销 FD 并释放资源。

这里还要注意一个重要工程细节：不要在 Reactor 线程里直接执行长时间阻塞的业务逻辑。

例如：

- 调用耗时的第三方 HTTP 接口。
- 执行慢 SQL。
- 处理大型文件。
- 等待模型推理。
- 进行复杂计算。

如果这些操作直接运行在 Reactor 线程中，就会导致整个事件循环无法及时处理其他连接。

因此，通常要把耗时业务交给线程池或其他异步执行器。

## 十五、快速复习

### 1. 什么是 I/O 多路复用？

> I/O 多路复用是指通过一个系统调用同时监控多个文件描述符的 I/O 状态，当某些 FD 就绪时通知应用程序处理。它主要解决大量连接场景下，一个线程如何高效管理多个 Socket 的问题。Linux 主要提供 select、poll 和 epoll 三种机制。

### 2. epoll 的底层原理是什么？

> epoll 在内核中维护监控集合和就绪事件集合。经典 Linux 实现中，红黑树用于管理注册的 FD，就绪链表用于保存已经发生事件的 FD。当 Socket 有数据到达时，内核通过等待队列相关的回调机制将对应监控项加入就绪链表。应用程序调用 epoll_wait 时，主要获取已经就绪的事件，而不需要每次遍历所有 FD。

### 3. epoll 为什么比 select 和 poll 高效？

> select 和 poll 每次调用都需要传递并遍历监控集合，时间开销与监控 FD 数量相关。epoll 通过 epoll_ctl 提前注册 FD，由内核维护监控集合，通过回调机制维护就绪链表，epoll_wait 主要获取就绪事件。因此，在连接数很多、活跃连接比例较低的场景下，epoll 通常更高效。

### 4. epoll 内部为什么使用红黑树和链表？

> 红黑树负责管理所有注册的 FD，支持高效添加、删除和查找，复杂度通常为 O(log n)；就绪链表负责保存已经发生 I/O 事件的 FD，让 epoll_wait 不需要每次遍历所有监控对象就能获取就绪事件。

### 5. epoll_wait 为什么是 O(1)？

> 严格来说不能笼统地说 epoll_wait 永远是 O(1)。它的关键优势是避免每次扫描全部监控 FD，事件获取成本主要与本次就绪事件数量相关。如果本次只返回少量事件，获取成本就不会随着总连接数线性增长。

### 6. LT 和 ET 有什么区别？

> LT 是水平触发，只要 FD 仍然处于就绪状态，就可能持续通知；ET 是边缘触发，主要关注就绪状态变化，通常需要配合非阻塞 Socket 使用，并在收到事件后持续读取，直到返回 EAGAIN 或 EWOULDBLOCK。

### 7. ET 模式为什么需要非阻塞 I/O？

> 因为 ET 通常要求一次事件处理过程中持续读取数据，直到缓冲区读空。如果使用阻塞 Socket，数据读完后再次调用 read 可能一直阻塞，影响事件循环处理其他连接。非阻塞 I/O 可以在数据读完后返回 EAGAIN，让线程继续处理其他事件。

### 8. Redis 为什么使用 I/O 多路复用？

> Redis 使用 Reactor 事件驱动模型，通过 epoll 等 I/O 多路复用机制监控大量客户端连接，只有连接发生可读或可写事件时才进行处理。这样不需要为每个连接创建一个线程，减少了线程切换和锁竞争。Redis 的核心命令执行以单线程为主，同时依靠内存数据结构和高效算法实现高性能。

### 9. I/O 多路复用属于同步还是异步？

> I/O 多路复用属于同步 I/O。epoll 只负责通知应用程序哪些 FD 已经就绪，应用程序还需要主动调用 read 或 write 完成数据传输，因此它并没有直接完成整个 I/O 操作。

### 10. 除了 epoll，还有哪些高性能 I/O 技术？

> 事件监控方面，可以使用多 Reactor、SO_REUSEPORT、io_uring 等；数据传输方面，可以使用 mmap、sendfile、splice、批量 I/O 等减少数据复制和系统调用。具体选型要根据是连接管理瓶颈，还是数据传输瓶颈决定。
