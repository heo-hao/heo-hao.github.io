---
title: HashMap、Hashtable、ConcurrentHashMap 全面解析：从数组链表红黑树到分段锁与 CAS
date: 2026-12-19
series: Java 并发与集合
tags: [Java, HashMap, ConcurrentHashMap, Hashtable, 面试, 并发]
summary: HashMap 用数组定位桶、链表和红黑树解决冲突，但并发 put 会丢数据、size 不准；Hashtable 全表一把锁太粗；ConcurrentHashMap 在 1.8 用 CAS 写空桶、synchronized 只锁桶头节点，把锁粒度降到了单个桶。
titleVariants:
  csdn: HashMap 底层为什么是数组+链表+红黑树？put、扩容、树化一次讲清
  juejin: 面试官问 HashMap 为什么线程不安全，我从 putVal 源码讲到 ConcurrentHashMap 分段锁
  zhihu: HashMap 扩容为什么不用重新计算哈希？ConcurrentHashMap 1.8 又为什么取消 Segment？
  cnblogs: HashMap、Hashtable、ConcurrentHashMap 全面解析：底层结构、put 流程、扩容、树化与线程安全
  cto: HashMap 与 ConcurrentHashMap 实战：put 源码、扩容迁移、分段锁与 CAS 选型
  oschina: HashMap 为什么线程不安全？ConcurrentHashMap 又是怎么救场的？
  xhs: HashMap 面试连环问，5 张图讲透
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, xhs]
slug: java-hashmap-concurrenthashmap
repo: heo-hao/heo-hao.github.io
host: heo-hao.github.io
---

## 一、整体知识框架

HashMap：数组 + 链表 + 红黑树；哈希散列；支持 null；非线程安全。

ConcurrentHashMap：数组 + 链表 + 红黑树；CAS + synchronized；线程安全；不允许 null。

Hashtable：数组 + 链表；方法级 synchronized；线程安全；不允许 null。

TreeMap：红黑树；按照 key 排序；查询、插入、删除 O(log n)。

LinkedHashMap：HashMap + 双向链表；维护插入顺序或访问顺序；常用于 LRU。

## 二、HashMap 的底层数据结构

### 1. HashMap 到底是什么？

HashMap 底层是哈希表，JDK 1.8 采用数组 + 链表 + 红黑树的数据结构。

它的核心结构可以理解为：

![HashMap 底层结构：数组 + 链表 + 红黑树](/images/hashmap-structure.png)

底层核心节点：

```java
static class Node<K,V> implements Map.Entry<K,V> {
    final int hash;
    final K key;
    V value;
    Node<K,V> next;
}
```

每个 Node 保存：

- hash：经过扰动处理后的哈希值。
- key：键。
- value：值。
- next：指向下一个节点，形成链表。

JDK 1.8 中，当链表过长时，会将链表转换为红黑树，使用 TreeNode 作为节点。

### 2. 为什么需要数组？

数组最大的优势是可以通过下标快速定位元素。

假设数组长度为 16：

```java
int index = (16 - 1) & hash;
```

通过哈希值计算数组下标，理论上可以直接定位桶的位置。

数组随机访问时间复杂度为 O(1)，因此 HashMap 可以实现非常高效的查找。

### 3. 为什么需要链表？

因为不同的 Key 可能得到相同的数组下标。

例如：

```text
key1 -> hash -> index = 3
key2 -> hash -> index = 3
key3 -> hash -> index = 3
```

这就出现了哈希冲突。

HashMap 使用链地址法解决冲突：

```text
table[3] -> Node1 -> Node2 -> Node3
```

也就是一个数组下标下面挂载多个节点。

### 4. 为什么又引入红黑树？

如果某个桶下面的链表特别长，查询时就需要不断遍历链表。

链表查询的最坏时间复杂度为 O(n)。

因此 JDK 1.8 引入红黑树：

- 链表：查询最坏 O(n)。
- 红黑树：查询 O(log n)。
- 普通情况下：哈希分布良好，查询平均 O(1)。

红黑树通过节点旋转、变色等操作维持近似平衡，避免极端情况下链表过长导致性能退化。

### 5. HashMap 的哈希函数是怎么设计的？

HashMap 并不是直接使用 `key.hashCode()` 作为数组下标，而是先进行一次扰动运算，再计算数组下标。

JDK 1.8 源码：

```java
static final int hash(Object key) {
    int h;
    return (key == null) ? 0 : (h = key.hashCode()) ^ (h >>> 16);
}
```

这里主要做了两件事：

第一步：调用 hashCode()。

获取 Key 的原始哈希值。

第二步：高低位异或扰动。

```java
h ^ (h >>> 16)
```

将高 16 位与低 16 位进行异或，让高位的信息也参与低位运算。

为什么这么做？

因为 HashMap 的数组长度通常比较小，计算下标时：

```java
(n - 1) & hash
```

当数组长度为 16 时，`n - 1` 是：

```text
00000000 00000000 00000000 00001111
```

只有哈希值的低 4 位参与计算。

如果只使用原始 hashCode 的低位，高位不同、低位相同的 Key 就很容易发生冲突。

通过高低位异或，可以让高位的信息影响低位，降低部分哈希冲突。

第三步：计算数组下标。

```java
int index = (n - 1) & hash;
```

这里有一个面试重点：

为什么不用 `%`，而使用位运算 `&`？

因为 HashMap 的数组长度始终保持为 2 的幂次方：

```text
16、32、64、128、256……
```

当 n 是 2 的幂次方时：

```java
hash % n == (n - 1) & hash
```

位运算通常比取模更高效。

### 6. 为什么 HashMap 的数组长度必须是 2 的幂次方？

主要有三个原因：

- 可以使用 `(n - 1) & hash` 快速计算下标。
- 扩容时可以通过一位运算判断节点的新位置，不需要重新取模。
- 能够保证哈希值的低位参与下标计算，配合扰动函数改善分布。

这里要注意：HashMap 的默认初始容量是 16，但这不意味着每次创建对象就立即分配长度为 16 的数组。

JDK 1.8 中，默认构造方法通常采用延迟初始化，第一次 put 时才真正创建数组。

### 7. HashMap 为什么需要同时重写 equals 和 hashCode？

HashMap 判断两个 Key 是否相同，主要分两步：

- 比较 hash 值是否相同。
- 如果 hash 值相同，再比较对象引用或 `equals()` 是否相等。

源码判断逻辑可以简化为：

```java
if (p.hash == hash &&
    (p.key == key || (key != null && key.equals(p.key)))) {
    // 找到了相同的 Key
}
```

Java 对 `hashCode()` 和 `equals()` 有一个约定：

- 如果两个对象 equals 相等，那么 hashCode 必须相等。
- 如果两个对象 hashCode 相等，不代表 equals 一定相等。

例如：

```java
class User {
    private String name;
    private Integer age;

    @Override
    public boolean equals(Object obj) {
        // 根据 name 和 age 判断是否相等
    }

    @Override
    public int hashCode() {
        // 根据 name 和 age 计算哈希值
    }
}
```

假设只重写 equals，不重写 hashCode：

两个逻辑上相同的 User 对象，可能得到不同的哈希值，进而进入不同的数组桶。

HashMap 就可能认为它们是两个不同的 Key，导致重复存储。

重写 equals 时通常必须同时重写 hashCode，否则可能破坏 HashMap、HashSet 等基于哈希的集合的正确性。

## 三、HashMap 的 put 流程

面试官问：

- HashMap 的 put 流程是什么？
- HashMap 如何解决哈希冲突？
- 什么时候链表转红黑树？
- 为什么数组长度不到 64 时先扩容？

可以统一从 JDK 1.8 的 put 方法讲起。

### 1. put 整体流程

![JDK 1.8 HashMap putVal 执行流程](/images/hashmap-put.png)

### 2. 结合源码理解 putVal

JDK 1.8 的核心逻辑可以简化成：

```java
final V putVal(int hash, K key, V value) {
    Node<K,V>[] tab;
    Node<K,V> p;
    int n, i;

    // 1. 初始化数组
    if ((tab = table) == null || (n = tab.length) == 0) {
        n = (tab = resize()).length;
    }

    // 2. 计算数组下标，如果桶为空，直接插入
    if ((p = tab[i = (n - 1) & hash]) == null) {
        tab[i] = newNode(hash, key, value, null);
    } else {
        Node<K,V> e;
        K k;

        // 3. 判断桶中的第一个节点是否就是目标 Key
        if (p.hash == hash &&
            ((k = p.key) == key ||
             (key != null && key.equals(k)))) {
            e = p;
        }

        // 4. 如果是红黑树节点，走红黑树插入逻辑
        else if (p instanceof TreeNode) {
            e = ((TreeNode<K,V>) p)
                    .putTreeVal(this, tab, hash, key, value);
        }

        // 5. 否则遍历链表
        else {
            for (int binCount = 0; ; ++binCount) {
                if ((e = p.next) == null) {
                    p.next = newNode(hash, key, value, null);

                    // 达到树化条件
                    if (binCount >= TREEIFY_THRESHOLD - 1) {
                        treeifyBin(tab, hash);
                    }
                    break;
                }

                // 已存在相同 Key
                if (e.hash == hash &&
                    ((k = e.key) == key ||
                     (key != null && key.equals(k)))) {
                    break;
                }

                p = e;
            }
        }

        // 6. 已存在 Key，覆盖旧 Value
        if (e != null) {
            V oldValue = e.value;
            e.value = value;
            return oldValue;
        }
    }

    // 7. 新增元素，更新 modCount 和 size
    ++modCount;

    // 8. 超过阈值，扩容
    if (++size > threshold) {
        resize();
    }

    return null;
}
```

> 注意：这是为了理解流程而简化的代码，不是完整源码。

### 3. put 时如果 Key 已经存在怎么办？

例如：

```java
map.put("name", "Tom");
map.put("name", "Jerry");
```

第二次 put 不会增加 HashMap 的 size，而是直接覆盖原来的 Value。

```text
原来：name -> Tom
更新：name -> Jerry
```

返回值是旧的 Value：

```java
String old = map.put("name", "Jerry");
// old = "Tom"
```

### 4. HashMap 如何解决哈希冲突？

JDK 1.8 采用的是：

数组 + 链表 + 红黑树，也就是链地址法。

具体过程：

- 通过 hash 函数计算数组下标。
- 如果数组位置为空，直接插入。
- 如果位置不为空，先判断 Key 是否相同。
- 如果 Key 相同，覆盖 Value。
- 如果 Key 不同，则插入链表或红黑树。
- 链表过长且数组容量足够时，将链表转换为红黑树。

举个例子：

```java
map.put("A", 1);
map.put("B", 2);
map.put("C", 3);
```

假设三个 Key 都映射到了数组下标 5：

```text
table[5]
   |
   v
  A -> B -> C
```

如果这个桶树化，则变成红黑树结构。

## 四、HashMap 的扩容机制

### 1. 什么是负载因子？

HashMap 有两个重要属性：

```java
static final int DEFAULT_INITIAL_CAPACITY = 1 << 4; // 16

static final float DEFAULT_LOAD_FACTOR = 0.75f;
```

- 初始容量：16。
- 默认负载因子：0.75。

负载因子表示：

HashMap 当前元素数量与数组容量之间的比例阈值，用来控制什么时候扩容。

扩容阈值：

`threshold = capacity \times loadFactor`

例如：

| 数组容量 | 负载因子 | 扩容阈值 |
|-|-|-|
| 16 | 0.75 | 12 |
| 32 | 0.75 | 24 |
| 64 | 0.75 | 48 |
| 128 | 0.75 | 96 |

当元素数量超过 threshold 时，HashMap 就会触发扩容。

例如：

```java
HashMap<String, String> map = new HashMap<>(16);
```

当插入第 13 个不同的 Key 时，就会触发扩容。

这里有个细节：构造方法传入 16 后，JDK 1.8 会将容量规格化为 2 的幂次方；真正分配数组通常是在首次 put 时。

### 2. 为什么默认负载因子是 0.75？

它是在空间和时间之间做的折中。

负载因子太小：

- 元素相对数组容量较少。
- 哈希冲突通常更少。
- 查询性能可能更好。
- 但数组空间浪费比较大。

负载因子太大：

- 数组空间利用率更高。
- 但哈希冲突可能增加。
- 链表更容易变长。
- 查询性能可能下降。

因此 0.75 是一个经验折中值，并不是数学意义上的最优值，也不是所有业务场景都必须使用它。

如果能够预估数据量，可以提前设置合理容量，减少扩容次数。

### 3. HashMap 为什么扩容为原来的两倍？

JDK 1.8 的扩容逻辑：

```java
newCap = oldCap << 1;
```

也就是：

```text
16 -> 32 -> 64 -> 128 -> 256
```

原因主要有两个：

- 保证数组长度始终为 2 的幂次方。
- 可以通过非常简单的位运算判断旧节点是否需要移动到新位置。

### 4. 扩容后，旧元素的新位置如何确定？

假设旧数组长度为 16，新数组长度为 32。

旧位置：

```java
oldIndex = hash & (oldCap - 1);
```

新位置：

```java
newIndex = hash & (newCap - 1);
```

因为：

```text
oldCap = 16
newCap = 32

oldCap - 1 = 15
newCap - 1 = 31
```

区别在于，新容量的掩码比旧容量多了一个高位：

```text
旧掩码：0000 1111
新掩码：0001 1111
```

因此，旧节点扩容后只有两种情况：

- 新位置还是原来的位置。
- 新位置等于原位置 + oldCap。

源码判断：

```java
if ((e.hash & oldCap) == 0) {
    // 位置不变
} else {
    // 新位置 = 原位置 + oldCap
}
```

为什么？

因为新增的那个二进制位只有 0 和 1 两种情况：

![HashMap 扩容 16→32 时旧节点的两种新位置](/images/hashmap-resize.png)

所以 JDK 1.8 不需要重新计算完整的哈希下标，只需要判断：

```java
(e.hash & oldCap) == 0
```

就能决定节点的位置。

### 5. 扩容时链表怎么迁移？

JDK 1.8 的 resize 会对每个桶进行处理：

- 如果桶为空，跳过。
- 如果桶只有一个节点，直接计算新位置。
- 如果桶是红黑树，调用树节点的拆分逻辑。
- 如果桶是链表，将链表拆成低位链表和高位链表。

这里的低位和高位链表，就是上面说的两种情况。

```java
if ((e.hash & oldCap) == 0) {
    // 放到原下标
} else {
    // 放到原下标 + oldCap
}
```

迁移后：

```text
旧数组 table[5]：

A -> B -> C

扩容后：

新数组 table[5]：
A -> C

新数组 table[21]：
B
```

这是示意结构，实际取决于每个节点的 hash。

JDK 1.8 使用 loHead/loTail 和 hiHead/hiTail 分别构建两条链表，保持拆分后的链表相对顺序。

### 6. 为什么数组长度不到 64 时，链表达到树化条件也不一定树化？

JDK 1.8 的几个重要常量：

```java
static final int TREEIFY_THRESHOLD = 8;
static final int UNTREEIFY_THRESHOLD = 6;
static final int MIN_TREEIFY_CAPACITY = 64;
```

含义：

| 常量 | 含义 |
|-|-|
| TREEIFY_THRESHOLD = 8 | 树化阈值 |
| UNTREEIFY_THRESHOLD = 6 | 退化阈值 |
| MIN_TREEIFY_CAPACITY = 64 | 允许树化的最小数组容量 |

当链表达到树化条件时：

- 如果数组容量小于 64，优先扩容。
- 如果数组容量大于等于 64，才考虑将链表转换为红黑树。

为什么？

因为数组容量太小时，哈希冲突可能只是数组太小导致的。

此时扩大数组容量，能够让元素分散到更多桶中，降低冲突概率。

而红黑树需要额外的节点指针、颜色字段以及旋转维护成本。

所以先尝试扩容，只有数组足够大、链表仍然很长时，才使用红黑树。

一个源码细节： `putVal` 在链表插入后通过 `treeifyBin` 触发树化判断，计数条件是基于已有节点遍历次数的，因此面试中说“链表长度达到 8 就树化”是常见简化说法。严格来说，树化触发与本次插入后的链表长度、源码计数边界有关，通常可以理解为达到 8 个节点附近触发。

### 7. 为什么树化阈值是 8，退化阈值是 6？

这是为了避免链表和红黑树频繁转换。

如果树化阈值和退化阈值都设置成 8：

```text
链表长度 8 -> 红黑树
链表长度 7 -> 链表
```

在元素不断增删的场景下，就可能频繁进行结构转换。

设置成 8 和 6，中间留出缓冲区：

- 链表达到树化条件时，考虑树化。
- 红黑树节点减少到较少数量时，才考虑退化。

注意，红黑树拆分时的退化判断还有具体源码条件，并不是任何情况下只要节点数小于等于 6 就立刻退化。

### 8. 扩容的代价是什么？

HashMap 扩容需要：

- 创建新的数组。
- 遍历旧数组。
- 将旧桶中的节点重新分配到新数组。
- 更新 table 和 threshold。

因此一次扩容的时间复杂度通常是 O(n)。

但 HashMap 并不是每次 put 都扩容，而是达到阈值后才扩容。

从均摊分析的角度看，正常哈希分布下，插入操作仍然可以保持较低的平均时间成本。

## 五、JDK 1.7 和 JDK 1.8 的 HashMap 有什么区别？

### 1. 核心区别对比

| 对比维度 | JDK 1.7 | JDK 1.8 |
|-|-|-|
| 底层结构 | 数组 + 链表 | 数组 + 链表 + 红黑树 |
| 链表插入 | 头插法 | 尾插法 |
| 哈希冲突 | 链地址法 | 链地址法，长链表树化 |
| 扩容迁移 | 重新计算下标，头插迁移 | 高低位拆分 |
| 树化机制 | 无 | 链表长度达到条件后树化 |
| 并发安全 | 不安全 | 不安全 |
| 查询性能 | 链表最坏 O(n) | 红黑树最坏 O(log n) |

### 2. JDK 1.7 为什么使用头插法？

JDK 1.7 的链表插入方式是头插法：

```java
newEntry.next = table[i];
table[i] = newEntry;
```

例如：

```text
原链表：
A -> B -> C

插入 D：

D -> A -> B -> C
```

头插法实现简单，不需要遍历到链表尾部。

但是，在多线程同时扩容的情况下，JDK 1.7 的迁移逻辑可能导致链表形成环。

### 3. JDK 1.7 为什么会出现并发环链？

这是一个经典的 HashMap 并发问题。

JDK 1.7 的扩容迁移采用头插法，两个线程同时进行 resize 时，可能交错修改节点的 next 指针，最终造成链表形成环。

简化理解：

```text
原链表：

A -> B -> null
```

线程 T1 和 T2 同时迁移，可能发生：

```text
A -> B
```

在交错操作下，节点指针被重新指向，可能形成：

```text
A -> B -> A -> B ...
```

此时线程在遍历链表时就可能陷入死循环。

注意：这属于 JDK 1.7 HashMap 在并发 resize 下的一种经典风险，并不是说每次并发 put 都一定会出现死循环。

### 4. JDK 1.8 为什么改成尾插法？

JDK 1.8 插入链表时采用尾插法：

```java
p.next = newNode(hash, key, value, null);
```

扩容时也会通过低位链表和高位链表保留拆分后的节点顺序。

这样做可以避免 JDK 1.7 中头插迁移造成的典型链表反转问题。

但是一定要注意：

JDK 1.8 改成尾插法，不代表 HashMap 变成线程安全了。

并发 put 仍然可能造成数据覆盖、丢失更新、size 不准确、结构状态不一致等问题。

### 5. JDK 1.8 做了哪些优化？

- 引入红黑树，降低极端哈希冲突下的查询复杂度。
- 链表由头插法改为尾插法，改善扩容迁移时的链表处理。
- 扩容时采用高低位拆分，减少重新计算下标的成本。
- 优化哈希扰动函数，让高位信息参与低位运算。
- 对链表树化设置容量门槛，避免数组太小时过早引入红黑树成本。

## 六、HashMap 为什么不是线程安全的？

### 1. HashMap 为什么线程不安全？

因为 HashMap 的 put、resize、remove 等操作没有提供并发同步机制。

多个线程同时操作时，可能同时修改：

- 数组中的桶节点。
- 链表中的 next 指针。
- 红黑树的节点关系。
- size、modCount 等状态。

这些操作不是天然原子操作。

### 2. 并发环境下可能出现哪些问题？

问题一：数据覆盖，丢失更新。

假设两个线程同时向一个空桶插入不同的 Key：

```java
map.put("A", 1);
map.put("B", 2);
```

两个线程可能同时读取到：

```text
table[i] == null
```

随后各自创建节点，并写入同一个数组位置。

最终可能只有一个节点被保留，另一个节点丢失。

问题二：size 不准确。

假设两个线程同时执行新增操作：

```java
++size;
```

这个操作并不是原子操作，本质上涉及读取、加一、写回。

可能出现：

```text
线程 A 读取 size = 10
线程 B 读取 size = 10

线程 A 写入 11
线程 B 写入 11
```

实际新增了两个元素，但 size 只增加了 1。

问题三：扩容期间数据结构状态不一致。

多个线程同时扩容或一边扩容、一边 put，可能发生节点覆盖、数据丢失或结构异常。

问题四：读取可能观察到不一致状态。

HashMap 不保证并发修改与读取之间的可见性和一致性。即使没有结构破坏，也不能把它当成线程安全的共享容器。

### 3. JDK 1.7 和 JDK 1.8 并发问题有什么区别？

- JDK 1.7：头插法迁移，在并发 resize 下存在经典的链表成环风险。
- JDK 1.8：尾插法和高低位拆分改善了迁移逻辑，但仍然没有并发控制，依旧可能数据丢失、覆盖、状态不一致。

面试不要说“JDK 1.8 已经解决 HashMap 的线程安全问题”，这是错误的。

## 七、如何实现线程安全的 HashMap？

### 1. 方案一：Hashtable

```java
Map<String, String> map = new Hashtable<>();
```

Hashtable 的 get、put、remove 等方法使用 synchronized 修饰。

```java
public synchronized V put(K key, V value) {
    // 插入逻辑
}
```

优点：

- 实现简单。
- 基本的单方法操作具有线程安全保证。

缺点：

- 粗粒度锁。
- 同一时刻只有一个线程能够进入对应的同步方法。
- 并发竞争较激烈时性能较差。

### 2. 方案二：Collections.synchronizedMap()

```java
Map<String, String> map =
    Collections.synchronizedMap(new HashMap<>());
```

它通过包装器对 Map 的访问进行同步。

核心思想是：

```java
synchronized (mutex) {
    return m.get(key);
}
```

优点：

- 可以直接将普通 Map 包装成同步 Map。
- 不需要自己实现同步逻辑。

缺点：

- 仍然是共享的一把锁。
- 复合操作需要额外同步。
- 遍历时需要调用方对整个遍历过程加锁。

例如：

```java
Map<String, Integer> map =
    Collections.synchronizedMap(new HashMap<>());

synchronized (map) {
    for (Map.Entry<String, Integer> entry : map.entrySet()) {
        // 遍历
    }
}
```

### 3. 方案三：ConcurrentHashMap

```java
Map<String, String> map = new ConcurrentHashMap<>();
```

这是并发场景下更常见的选择。

JDK 1.8 采用 CAS + synchronized + volatile 等机制实现线程安全。

它不是所有操作都使用一把全局锁，而是尽可能缩小锁的竞争范围。

后面会重点展开。

### 4. 方案四：ReentrantReadWriteLock + HashMap

如果读多写少，也可以自己使用读写锁：

```java
class SafeMap<K, V> {

    private final Map<K, V> map = new HashMap<>();

    private final ReentrantReadWriteLock lock =
        new ReentrantReadWriteLock();

    public V get(K key) {
        lock.readLock().lock();
        try {
            return map.get(key);
        } finally {
            lock.readLock().unlock();
        }
    }

    public V put(K key, V value) {
        lock.writeLock().lock();
        try {
            return map.put(key, value);
        } finally {
            lock.writeLock().unlock();
        }
    }
}
```

特点：

- 多个读线程可以同时访问。
- 写操作需要独占锁。
- 适合读多写少的场景。

但是它并不是 ConcurrentHashMap 的替代品。锁粒度、扩容、迭代器、复合操作等都需要自己正确设计。

### 5. 方案怎么选择？

| 方案 | 并发控制方式 | 适用情况 |
|-|-|-|
| Hashtable | synchronized 方法锁 | 旧代码兼容 |
| synchronizedMap | 统一互斥锁 | 简单同步 Map |
| ConcurrentHashMap | 细粒度并发控制 | 通用并发 Map |
| ReadWriteLock + HashMap | 读写锁 | 自定义读写策略 |
| HashMap + 外部锁 | 自定义同步 | 需要控制整个复合操作 |

## 八、Hashtable 和 HashMap 的区别

### 1. 核心区别

| 维度 | HashMap | Hashtable |
|-|-|-|
| 线程安全 | 不安全 | 线程安全 |
| 底层结构 | 数组 + 链表 + 红黑树（JDK 8） | 数组 + 链表 |
| 锁机制 | 无内置同步 | synchronized 方法级同步 |
| null Key | 允许一个 | 不允许 |
| null Value | 允许多个 | 不允许 |
| 默认容量 | 16 | 11 |
| 扩容 | 原容量的 2 倍 | 原容量的 2 倍 + 1 |
| 迭代器 | fail-fast | Enumeration 不保证 fail-fast；迭代器也有 fail-fast 行为 |
| 性能 | 单线程通常更好 | 并发竞争下容易受到粗粒度锁影响 |

### 2. Hashtable 为什么线程安全？

因为其主要公开操作通过 synchronized 方法进行同步。

例如：

```java
public synchronized V get(Object key) {
    // 查找元素
}
```

```java
public synchronized V put(K key, V value) {
    // 插入元素
}
```

因此同一时刻只有一个线程能够执行同一个 Hashtable 实例上的这些同步方法。

但这不意味着多个方法组合起来就是原子操作。

例如：

```java
if (!table.containsKey(key)) {
    table.put(key, value);
}
```

即使 Hashtable 的 containsKey 和 put 各自线程安全，两个方法组合起来仍然可能发生竞态。

### 3. Hashtable 的理想查找效率是多少？

这个问题要区分平均情况和最坏情况：

- 哈希分布均匀时，平均查找复杂度 O(1)。
- 如果大量 Key 发生冲突，链表过长，最坏可能退化为 O(n)。

Hashtable 没有像 JDK 1.8 HashMap 一样引入红黑树来处理长链表。

## 九、ConcurrentHashMap 的底层原理

面试官通常会连续追问：

- ConcurrentHashMap 为什么线程安全？
- JDK 1.7 和 1.8 有什么区别？
- 什么是 Segment 分段锁？
- JDK 1.8 为什么取消 Segment？
- CAS 和 synchronized 怎么配合？
- ConcurrentHashMap 如何平衡性能和安全？

### 1. ConcurrentHashMap 的核心设计思想

ConcurrentHashMap 的目标是：在保证线程安全的前提下，尽可能缩小锁的竞争范围，提高并发性能。

它经历了两个重要版本：

![ConcurrentHashMap JDK 1.7 分段锁 vs JDK 1.8 CAS + synchronized](/images/chm-17-vs-18.png)

### 2. JDK 1.7：Segment 分段锁

JDK 1.7 的 ConcurrentHashMap 结构：

```text
ConcurrentHashMap
       |
       v
  Segment 数组
       |
       +------ Segment 0
       |           |
       |           v
       |       HashEntry 数组
       |
       +------ Segment 1
       |           |
       |           v
       |       HashEntry 数组
       |
       +------ Segment 2
                   |
                   v
               HashEntry 数组
```

Segment 继承了 ReentrantLock。

也就是说，每个 Segment 本身就是一把锁，同时维护自己内部的哈希表。

例如：

```java
Segment[0] -> HashEntry[]
Segment[1] -> HashEntry[]
Segment[2] -> HashEntry[]
```

假设：

- 线程 A 操作 Segment 0。
- 线程 B 操作 Segment 1。

因为它们属于不同 Segment，所以可以同时执行。

但如果：

- 线程 A 操作 Segment 0。
- 线程 B 也操作 Segment 0。

那么就需要竞争同一个 Segment 锁。

优点：

- 比 Hashtable 的全局锁粒度更小。
- 不同 Segment 可以并发写入。
- 实现相对清晰。

缺点：

- 并发度受 Segment 数量限制。
- 同一个 Segment 内的不同桶也会竞争同一把锁。
- 结构相对复杂。

### 3. JDK 1.8：为什么取消 Segment？

因为 Segment 的锁粒度仍然比较粗。

假设一个 Segment 里面有 100 个桶：

```text
Segment 0
  |
  +-- bucket 0
  +-- bucket 1
  +-- bucket 2
  ...
  +-- bucket 99
```

即使两个线程操作不同桶：

```text
线程 A -> bucket 1
线程 B -> bucket 99
```

它们仍然需要竞争同一个 Segment 锁。

这会限制并发性能。

JDK 1.8 改成：

Node 数组 + CAS + synchronized + volatile。

核心思路：

- 如果桶为空，使用 CAS 尝试直接插入。
- 如果桶不为空，则对当前桶的头节点加 synchronized 锁。
- 不同桶之间可以并发操作。
- 同一个桶内的写操作需要协调。

这样就把锁的粒度从 Segment 进一步缩小到桶级别。

### 4. JDK 1.8 ConcurrentHashMap 的底层结构

整体上与 JDK 1.8 HashMap 类似：

```text
Node[] table
    |
    +-- Node -> Node -> Node
    |
    +-- Node
    |
    +-- TreeBin
           |
           +-- 红黑树
```

但是要注意：

ConcurrentHashMap 的节点设计和 HashMap 并不完全一样。

简化的 Node：

```java
static class Node<K,V> {
    final int hash;
    final K key;
    volatile V val;
    volatile Node<K,V> next;
}
```

重点：

- `val` 使用 volatile，保证更新后的 Value 对其他线程的可见性。
- `next` 使用 volatile，保证链表指针变化的可见性。
- 桶头节点的修改通过 CAS 或 synchronized 等方式协调。

此外还有 ForwardingNode、TreeBin 等特殊节点，分别用于扩容转发和红黑树桶管理。

### 5. ConcurrentHashMap 为什么要使用 CAS？

CAS 是 Compare And Swap，即比较并交换。

核心思想：

```text
预期值 = A
当前值 = A

如果当前值仍然等于 A：
    修改为 B
否则：
    失败，重试
```

在 Java 中可以通过 Unsafe 或 VarHandle 等底层机制实现。

ConcurrentHashMap 的典型使用场景是：

当某个桶为空时，直接通过 CAS 将新节点放入数组，而不需要加锁。

源码思想：

```java
if (tabAt(tab, i) == null) {
    if (casTabAt(tab, i, null, new Node<>(...))) {
        // 插入成功
    }
}
```

为什么不用 synchronized？

因为空桶插入只需要原子地完成一次数组槽位更新，CAS 就足够了。

如果使用锁，就会引入不必要的锁竞争。

### 6. ConcurrentHashMap 为什么还需要 synchronized？

因为 CAS 适合简单的单变量原子更新。

但是当桶中已经有节点时，插入链表或红黑树涉及多个节点指针的修改。

例如：

```text
A -> B -> C
```

现在要插入 D：

```text
A -> B -> C -> D
```

这个过程涉及链表节点关系的维护，不能仅靠对一个数组槽位执行 CAS 就完成所有操作。

因此 JDK 1.8 对桶头节点加 synchronized：

```java
synchronized (f) {
    // f 是当前桶的头节点
    // 在这里安全地执行链表或树的更新
}
```

这里的 `f` 是当前桶的头节点。

不同桶的头节点不同，所以不同桶可以同时进行写操作。

注意：这是理解层面的简化。实际源码还会检查桶头节点是否发生变化，并处理特殊节点、树化、扩容等情况。

### 7. ConcurrentHashMap 的 put 流程

![ConcurrentHashMap put 操作流程](/images/chm-put.png)

实际 put 流程还有两个需要掌握的细节：

- 如果发现桶头节点是 ForwardingNode，说明当前桶正在迁移，线程可能参与协助扩容。
- 计数并不是简单地通过一个全局 `size++` 完成，而是通过 `baseCount` 和 `CounterCell` 等机制降低热点竞争。

### 8. ConcurrentHashMap 如何保证 size 的线程安全？

如果所有线程都执行：

```java
size++;
```

就会导致计数热点竞争。

ConcurrentHashMap 使用类似 LongAdder 的分散计数思想：

- `baseCount`：基础计数。
- `CounterCell[]`：分散的计数单元。
- 多个线程尽量更新不同的 CounterCell。
- 获取 size 时汇总基础计数和各个计数单元。

这比让所有线程竞争同一个计数变量更有利于高并发场景。

需要区分：

- HashMap 的 `size` 是普通成员变量。
- ConcurrentHashMap 的计数机制是为并发更新设计的。
- ConcurrentHashMap 的 `size()` 返回的是当前计数快照，不代表后续不会立刻变化。

### 9. ConcurrentHashMap 扩容时如何保证线程安全？

ConcurrentHashMap 不仅支持单线程扩容，还允许多个线程协助扩容。

关键机制：

ForwardingNode + transferIndex + 多线程协助迁移。

基本流程：

- 某个线程发现需要扩容。
- 创建新的数组 nextTable。
- 使用 ForwardingNode 标记已经迁移的旧桶。
- 其他线程发现 ForwardingNode 后，可以参与迁移工作。
- 每个线程负责一定范围的桶，减少重复工作。
- 迁移完成后，将新数组设置为当前 table。

其中：

- `transferIndex` 用于协调迁移任务的分配。
- ForwardingNode 的 hash 值是特殊的负值 `MOVED`。
- 其他线程遇到 MOVED，可以判断该桶正在迁移，并参与 transfer。

因此 ConcurrentHashMap 的扩容不是简单地由一个线程独占完成。

### 10. ConcurrentHashMap 如何平衡性能和安全？

可以从四个方面回答：

- CAS： 对空桶插入等简单操作，尽量不加锁。
- synchronized： 对链表或红黑树的结构修改，锁定当前桶。
- volatile： 保证节点关键字段的可见性。
- 协助扩容： 多个线程分担数据迁移任务，减少单线程扩容带来的阻塞。

它的设计核心是：

能用无锁原子操作解决的就尽量不加锁，必须保护复杂结构修改时才使用细粒度锁。

## 十、ConcurrentHashMap 和 HashMap 的核心区别

| 对比项 | HashMap | ConcurrentHashMap |
|-|-|-|
| 线程安全 | 不安全 | 安全 |
| 底层结构 | 数组 + 链表 + 红黑树 | 数组 + 链表 + 红黑树 |
| null Key | 允许 | 不允许 |
| null Value | 允许 | 不允许 |
| 并发控制 | 无 | CAS + synchronized |
| 扩容 | 普通扩容 | 支持多线程协助扩容 |
| 计数 | size | baseCount + CounterCell |
| 迭代器 | Fail-Fast | 弱一致性 |
| 使用场景 | 单线程或线程封闭 | 多线程共享 Map |

### 1. ConcurrentHashMap 为什么不允许 null？

HashMap 允许：

```java
map.put(null, null);
```

但是 ConcurrentHashMap 不允许。

原因是：在并发环境下，`get(key)` 返回 null，可能代表两种情况：

- Key 不存在。
- Key 存在，但是 Value 为 null。

如果允许 Value 为 null，那么在并发修改情况下，调用方很难判断到底是没有对应元素，还是元素的 Value 就是 null。

ConcurrentHashMap 禁止 null，可以让 null 返回值明确表示 Key 不存在，简化并发语义。

### 2. ConcurrentHashMap 的迭代器是什么类型？

HashMap 使用 Fail-Fast 机制。

例如：

```java
for (String key : map.keySet()) {
    map.put("newKey", "newValue");
}
```

如果发生结构性修改，迭代器可能抛出：

```text
ConcurrentModificationException
```

ConcurrentHashMap 使用弱一致性迭代器。

它的特点：

- 遍历过程中允许其他线程修改 Map。
- 不会因为普通并发修改而抛出 ConcurrentModificationException。
- 可能看到遍历开始之后发生的修改，也可能看不到。
- 不保证遍历结果是某一个严格时间点的完整快照。

这也是为什么它适合并发遍历，但不能把遍历结果当作强一致性快照。

### 3. ConcurrentHashMap 单次操作线程安全，为什么仍然可能出现业务并发问题？

例如：

```java
if (!map.containsKey("user")) {
    map.put("user", "Tom");
}
```

虽然 containsKey 和 put 各自都是线程安全的，但整个业务操作不是原子的。

可能发生：

```text
线程 A：containsKey -> false
线程 B：containsKey -> false

线程 A：put("user", "Tom")
线程 B：put("user", "Jerry")
```

最终可能是 Jerry 覆盖 Tom。

解决方案是使用 ConcurrentHashMap 提供的原子复合操作：

```java
map.putIfAbsent("user", "Tom");
```

其他常用方法：

```java
map.computeIfAbsent(key, k -> createValue(k));

map.computeIfPresent(key, (k, v) -> updateValue(v));

map.compute(key, (k, v) -> calculate(v));

map.merge(key, 1, Integer::sum);
```

这些方法能够在 Map 所定义的操作范围内提供原子性。

但是，不能因此认为所有涉及 Map 的外部业务逻辑都自动具备事务性。

## 十一、ConcurrentHashMap 的典型业务场景

### 1. 为什么使用 ConcurrentHashMap 做并发统计？

假设多个线程同时统计用户访问次数：

```java
ConcurrentHashMap<String, Integer> countMap =
    new ConcurrentHashMap<>();
```

直接这样写是不安全的：

```java
countMap.put(
    userId,
    countMap.getOrDefault(userId, 0) + 1
);
```

原因：get 和 put 是两个独立操作，可能发生丢失更新。

应该使用：

```java
countMap.merge(userId, 1, Integer::sum);
```

或者：

```java
countMap.compute(userId, (k, v) ->
    v == null ? 1 : v + 1
);
```

如果统计频率非常高，Integer 不断替换还可能产生额外对象开销和热点 Key 竞争。

可以考虑：

```java
ConcurrentHashMap<String, LongAdder> counters =
    new ConcurrentHashMap<>();

counters.computeIfAbsent(
    userId,
    k -> new LongAdder()
).increment();
```

这里有两个并发层次：

- ConcurrentHashMap 负责安全地创建、存放计数器。
- LongAdder 负责高并发下分散计数竞争。

这也是企业中比较常见的并发计数方案。

### 2. 什么时候不需要 ConcurrentHashMap？

面试官可能会问：

> 这个场景为什么不需要 ConcurrentHashMap？

例如：

```java
public void process() {
    Map<String, Object> map = new HashMap<>();

    map.put("name", "Tom");
    map.put("age", 18);
}
```

如果每次方法调用都会创建自己的 HashMap，且 Map 不会被传递给其他线程，也不会被共享，那么不需要 ConcurrentHashMap。

原因是：

线程安全问题的本质不是某个对象被多个线程创建或使用，而是多个线程是否会并发访问同一个可变共享状态。

例如：

```java
public void process() {
    Map<String, Object> map = new HashMap<>();
    // 当前线程独立使用
}
```

多个线程分别调用 process，每个线程拿到自己的 Map，不存在共享竞争。

但如果：

```java
private final Map<String, Object> map = new HashMap<>();
```

多个线程同时操作这个成员变量，就存在并发安全问题。

### 3. `private final ConcurrentHashMap<String, AtomicBoolean>` 是什么意思？

例如：

```java
private final ConcurrentHashMap<String, AtomicBoolean>
    cancelFlags = new ConcurrentHashMap<>();
```

可以用于 Agent 任务取消标记、异步任务状态控制等场景。

这里有两层并发安全：

- ConcurrentHashMap：保证 Map 本身的并发访问安全。
- AtomicBoolean：保证 Boolean 状态的原子更新。

使用示例：

```java
cancelFlags.putIfAbsent(
    taskId,
    new AtomicBoolean(false)
);

// 取消任务
AtomicBoolean flag = cancelFlags.get(taskId);

if (flag != null) {
    flag.set(true);
}
```

执行任务时：

```java
AtomicBoolean flag = cancelFlags.get(taskId);

if (flag != null && flag.get()) {
    // 检测到任务取消
    return;
}
```

如果还需要确保任务创建、状态切换、资源释放等多个动作整体原子，就需要进一步设计状态机或锁机制，不能仅依靠 ConcurrentHashMap。

## 十二、设计一个线程安全的批量删除 HashMap Value 功能

假设需求：

> 有一个共享 HashMap，需要删除 Value 满足指定条件的所有元素，如何保证线程安全？

### 1. 首先分析问题

例如：

```java
Map<String, Integer> map = new HashMap<>();

map.put("A", 10);
map.put("B", 20);
map.put("C", 10);
map.put("D", 30);
```

现在要删除所有 Value 等于 10 的元素。

预期结果：

```text
B -> 20
D -> 30
```

问题在于：

- HashMap 本身不是线程安全的。
- 多线程可能同时 put、remove。
- 遍历时其他线程可能修改结构。
- 可能发生 ConcurrentModificationException。
- 即使没有异常，也可能漏删。

### 2. 方案一：HashMap + synchronized

最简单、最可靠的方案之一：

```java
class SafeMap<K, V> {

    private final Map<K, V> map = new HashMap<>();

    public synchronized void put(K key, V value) {
        map.put(key, value);
    }

    public synchronized void removeByValue(V target) {
        Iterator<Map.Entry<K, V>> iterator =
            map.entrySet().iterator();

        while (iterator.hasNext()) {
            Map.Entry<K, V> entry = iterator.next();

            if (Objects.equals(entry.getValue(), target)) {
                iterator.remove();
            }
        }
    }
}
```

这里需要注意：

所有读写入口都必须使用同一把锁。

如果只有 removeByValue 加锁，而 put 不加锁，那么其他线程依然可能在删除过程中修改 Map。

### 3. 方案二：ConcurrentHashMap + removeIf

如果业务本身就是高并发 Map，可以直接使用：

```java
ConcurrentHashMap<String, Integer> map =
    new ConcurrentHashMap<>();

map.entrySet().removeIf(
    entry -> Objects.equals(entry.getValue(), 10)
);
```

它不需要使用外部全局锁来保护普通并发访问。

但这里要区分两个语义：

- 如果只要求线程安全地删除符合条件的元素，可以采用这种方式。
- 如果要求删除操作与其他线程的 put、update 形成一个整体的原子快照，则需要额外的同步协议。

ConcurrentHashMap 的批量操作不是整个 Map 的全局事务。 遍历和删除过程中，其他线程仍可能进行并发修改。

### 4. 方案三：读写锁

如果业务要求：

- 平时允许并发读。
- 普通写操作独占。
- 批量删除期间不允许其他读写操作介入。

那么可以使用 ReentrantReadWriteLock，批量删除获取写锁。

这时批量删除操作可以相对于所有遵守同一把锁的读写操作形成一个互斥区间。

### 5. 面试中应该怎么选？

| 业务要求 | 推荐方案 |
|-|-|
| 简单并发访问 | ConcurrentHashMap |
| 批量删除要求全局原子性 | 统一外部锁 / 读写锁 |
| 读多写少 | 读写锁 + HashMap |
| 只需要并发删除，不要求全局快照 | ConcurrentHashMap 批量操作 |

## 十三、TreeMap、TreeSet、HashSet 和 LinkedHashMap

### 1. TreeMap 和 HashMap 区别

| 维度 | HashMap | TreeMap |
|-|-|-|
| 底层结构 | 哈希表 | 红黑树 |
| 是否有序 | 无序 | 按 Key 排序 |
| 查询复杂度 | 平均 O(1) | O(log n) |
| 插入复杂度 | 平均 O(1) | O(log n) |
| 删除复杂度 | 平均 O(1) | O(log n) |
| Key 要求 | 需要正确实现 hashCode/equals | 通常需要实现 Comparable 或提供 Comparator |
| null Key | 允许一个 | 自然排序下不允许；自定义比较器可能支持 |

例如：

```java
Map<Integer, String> map = new TreeMap<>();

map.put(3, "C");
map.put(1, "A");
map.put(2, "B");
```

遍历时会按照 Key 排序：

```text
1 -> A
2 -> B
3 -> C
```

TreeMap 适合需要排序、范围查询、最小值、最大值等场景。

例如：

```java
map.firstKey();
map.lastKey();

map.headMap(3);
map.tailMap(2);
map.subMap(1, 3);
```

### 2. TreeSet 和 HashSet 区别

| 维度 | HashSet | TreeSet |
|-|-|-|
| 底层结构 | HashMap | TreeMap |
| 是否有序 | 无序 | 排序 |
| 查询 | 平均 O(1) | O(log n) |
| 是否允许重复 | 不允许 | 不允许 |
| null | 允许一个 | 自然排序下不允许 |

HashSet 的底层实际上就是 HashMap：

```java
private transient HashMap<E,Object> map;

private static final Object PRESENT = new Object();
```

添加元素时：

```java
map.put(e, PRESENT);
```

也就是说，HashSet 只关心 Key，不关心 Value。

TreeSet 则基于 TreeMap，利用红黑树的排序能力实现有序集合。

### 3. LinkedHashMap 和 HashMap 有什么区别？

LinkedHashMap 在 HashMap 的基础上维护了一条双向链表。

因此它可以维护：

- 插入顺序。
- 访问顺序。

例如：

```java
Map<String, Integer> map =
    new LinkedHashMap<>();

map.put("A", 1);
map.put("B", 2);
map.put("C", 3);
```

遍历时按照插入顺序输出。

如果设置访问顺序：

```java
Map<String, Integer> map =
    new LinkedHashMap<>(16, 0.75f, true);
```

则可以根据最近访问顺序调整节点位置。

它常用于实现 LRU 缓存。

## 十四、为什么 Redis ZSet 使用跳表 + 哈希表？

Redis ZSet 可以理解为同时维护两种结构：

- 哈希表：Member → Score。
- 跳表：按照 Score 排序，同时支持范围查询。

例如：

```text
Member     Score
Tom        80
Jerry      90
Alice      95
```

哈希表适合：

```text
查询 Tom 的分数是多少？
```

平均 O(1)。

跳表适合：

```text
查询分数在 80 到 95 之间的成员。
```

以及：

- 按分数排序。
- 获取排名。
- 范围查询。
- 根据排名查询元素。

跳表的查找、插入、删除平均复杂度是 O(log n)。

为什么不只用哈希表？

因为哈希表不维护顺序，不适合范围查询和排名。

为什么不只用跳表？

因为如果要通过 Member 快速定位对应元素，单纯依赖跳表不如哈希表直接。

两者组合，实现了快速定位和有序查询的平衡。

## 十五、手写一个简化版 HashMap

面试官问：

> 你觉得应该怎么实现 HashMap？自己手写过吗？

这时候不要只说“数组加链表”，应该说清楚设计过程。

一个简化版 HashMap 至少需要实现：

- 数组作为桶。
- 哈希函数。
- 链地址法解决冲突。
- put、get、remove。
- 扩容机制。
- equals/hashCode 判断 Key。

下面给一个可以表达核心思想的实现：

```java

import java.util.Objects;

public class SimpleHashMap<K, V> {

    static class Node<K, V> {
        final int hash;
        final K key;
        V value;
        Node<K, V> next;

        Node(int hash, K key, V value, Node<K, V> next) {
            this.hash = hash;
            this.key = key;
            this.value = value;
            this.next = next;
        }
    }

    private Node<K, V>[] table;
    private int size;
    private int threshold;

    private static final int DEFAULT_CAPACITY = 16;
    private static final float LOAD_FACTOR = 0.75f;

    @SuppressWarnings("unchecked")
    public SimpleHashMap() {
        table = (Node<K, V>[]) new Node[DEFAULT_CAPACITY];
        threshold = (int) (DEFAULT_CAPACITY * LOAD_FACTOR);
    }

    private int hash(Object key) {
        if (key == null) {
            return 0;
        }
        int h = key.hashCode();
        return h ^ (h >>> 16);
    }

    public V put(K key, V value) {
        int hash = hash(key);
        int index = (table.length - 1) & hash;

        Node<K, V> current = table[index];

        // 1. 遍历链表，判断 Key 是否已经存在
        while (current != null) {
            if (current.hash == hash &&
                Objects.equals(current.key, key)) {
                V oldValue = current.value;
                current.value = value;
                return oldValue;
            }
            current = current.next;
        }

        // 2. 新节点插入链表头部
        table[index] = new Node<>(
            hash, key, value, table[index]
        );

        size++;

        // 3. 超过阈值，扩容
        if (size > threshold) {
            resize();
        }

        return null;
    }

    public V get(K key) {
        int hash = hash(key);
        int index = (table.length - 1) & hash;

        Node<K, V> current = table[index];

        while (current != null) {
            if (current.hash == hash &&
                Objects.equals(current.key, key)) {
                return current.value;
            }
            current = current.next;
        }

        return null;
    }

    @SuppressWarnings("unchecked")
    private void resize() {
        Node<K, V>[] oldTable = table;
        int newCapacity = oldTable.length << 1;

        Node<K, V>[] newTable =
            (Node<K, V>[]) new Node[newCapacity];

        for (Node<K, V> head : oldTable) {
            Node<K, V> current = head;

            while (current != null) {
                Node<K, V> next = current.next;

                int index =
                    (newCapacity - 1) & current.hash;

                current.next = newTable[index];
                newTable[index] = current;

                current = next;
            }
        }

        table = newTable;
        threshold = (int) (newCapacity * LOAD_FACTOR);
    }

    public int size() {
        return size;
    }
}
```

还存在一些与 JDK 实现的差距：

| 维度 | 简化版 | JDK HashMap |
|-|-|-|
| 冲突处理 | 链表 | 链表 + 红黑树 |
| 扩容迁移 | 重新计算下标 | 高低位拆分 |
| 并发安全 | 不支持 | 不支持 |
| 迭代器 | 未实现 | Fail-Fast |
| null Key | 支持 | 支持 |
| 性能优化 | 较少 | 有扰动函数、树化等优化 |

## 十六、HashMap 为什么平均查找复杂度是 O(1)？

不能简单地说 HashMap 查找一定是 O(1)。

它的性能依赖于：

- 哈希函数是否均匀。
- 数组容量是否合理。
- 哈希冲突是否严重。
- 链表是否树化。

在哈希分布比较均匀时：

```text
Key -> Hash -> 数组下标 -> 节点
```

可以快速定位桶。

因此平均查询复杂度接近 O(1)。

如果大量 Key 都映射到同一个桶：

- 链表结构下，最坏 O(n)。
- 红黑树结构下，最坏 O(log n)。

所以更准确的回答是：

HashMap 在哈希分布良好、负载因子合理的情况下，put、get、remove 的平均时间复杂度接近 O(1)，但极端哈希冲突会导致性能退化。

### 数据量很大以后会不会访问变慢？

会有可能，主要有三个原因：

- 元素增加导致扩容，扩容本身需要 O(n) 的迁移成本。
- 哈希冲突严重，桶内节点增多。
- 大数组会带来更多内存占用和缓存局部性问题。

可以采取：

- 预估数据量，提前设置初始容量。
- 设计质量良好的 Key 的 hashCode。
- 避免大量不同 Key 产生相同哈希值。
- 根据业务数据规模评估是否需要其他数据结构。
