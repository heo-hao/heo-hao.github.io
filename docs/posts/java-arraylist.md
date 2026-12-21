---
title: ArrayList 面试连环问：默认容量、1.5 倍扩容、fail-fast、subList 与 CopyOnWriteArrayList
date: 2026-12-21
series: Java 并发与集合
tags: [Java, ArrayList, 集合源码, fail-fast, CopyOnWriteArrayList, 面试]
summary: ArrayList 底层是 Object[] elementData 加一个 size；无参构造共享空数组懒初始化，第一次 add 才分配容量 10；扩容按 oldCapacity + (oldCapacity >> 1) 约 1.5 倍并复制引用；迭代器用 modCount 做 fail-fast 校验；subList 与 Arrays.asList 都是视图而非快照；并发写会丢数据，读多写少可换 CopyOnWriteArrayList。
titleVariants:
  csdn: ArrayList 底层原理全解：懒初始化、1.5 倍扩容、modCount、fail-fast 与 subList 视图
  juejin: 面试官问 ArrayList 怎么扩容，我从 grow 源码讲到 fail-fast 和 CopyOnWriteArrayList
  zhihu: ArrayList 的默认容量到底是 10 还是 0？为什么扩容是 1.5 倍，遍历时删元素又为什么会抛异常？
  cnblogs: ArrayList 源码详解：数组容量、扩容机制、fail-fast、subList、Arrays.asList 与线程安全
  cto: ArrayList 实战解析：elementData、grow、modCount、迭代器与并发容器选型
  oschina: 一张图讲清 ArrayList：懒初始化、1.5 倍扩容、fail-fast 与 COW
  xhs: ArrayList 面试连环问，5 张图讲透
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, xhs]
slug: java-arraylist
repo: heo-hao/heo-hao.github.io
host: heo-hao.github.io
---

## 一、开场：ArrayList 真的简单吗

ArrayList 大概是 Java 程序员最熟悉的集合类，熟悉到很多人觉得它"没什么可问的"。但面试官真要从这里往下挖，能问出一条很长的连环问：

- `new ArrayList<>()` 之后，底层数组到底分配了没有？默认容量是不是 10？
- 为什么扩容是 1.5 倍，不是 2 倍？扩容的时候复制的是元素还是引用？
- 既然扩容会复制数组，为什么又说尾部 `add` 是 O(1)？
- `add(index, e)` 和 `remove(index)` 到底搬了哪一段？
- 遍历时调用 `list.remove()` 为什么会抛 `ConcurrentModificationException`？`modCount` 是怎么工作的？
- 为什么用迭代器自己的 `remove()` 就不抛？有没有坑？
- `subList` 返回的是新集合还是视图？改它会影响原集合吗？
- `Arrays.asList`、`List.of`、`Collections.unmodifiableList` 有什么区别？
- ArrayList 线程不安全到底不安全在哪里？`CopyOnWriteArrayList` 又是怎么解决读的？

这些问题串起来，其实正好覆盖了 ArrayList 的全部核心设计。这篇文章以 JDK 8 的 OpenJDK 实现为主线，把这条追问链一次讲透；涉及 JDK 17 及以上版本的变化，会单独点出来。

先给一句话版本，方便记忆：

> **ArrayList = 一个 `Object[] elementData` + 一个 `int size`。无参构造只是把数组指向共享空数组，第一次 add 才分配容量 10；容量不够时按约 1.5 倍扩容并复制引用；所有结构性修改都会改 `modCount`，迭代器用它做 fail-fast；`subList` 和 `Arrays.asList` 都只是视图；并发写不安全，读多写少可以换 `CopyOnWriteArrayList`。**

## 二、底层结构：数组 + size

ArrayList 的核心成员变量很少，去掉序列化和继承来的 `modCount`，就三个：

```java
public class ArrayList<E> extends AbstractList<E>
        implements List<E>, RandomAccess, Cloneable, java.io.Serializable {

    // 默认容量 10
    private static final int DEFAULT_CAPACITY = 10;

    // 共享的空数组：用于无参构造，表示"还没有分配容量"
    private static final Object[] DEFAULTCAPACITY_EMPTY_ELEMENTDATA = {};

    // 共享的空数组：用于 new ArrayList<>(0)
    private static final Object[] EMPTY_ELEMENTDATA = {};

    // 真正存数据的地方
    transient Object[] elementData;

    // 当前元素个数
    private int size;
}
```

三个关键点：

**第一，`size` 和 `capacity` 不是一回事。** `size` 是实际存了多少个元素，`capacity` 是底层数组的长度 `elementData.length`，也就是"最多能装多少个而不用扩容"。`size` 永远小于等于 capacity。

**第二，`elementData` 是 `transient` 的。** 序列化时不会把整个数组写出去，而是由 `writeObject` 只写出 `size` 个有效元素，避免把尾部预留的空位也序列化。

**第三，`ArrayList` 实现了 `RandomAccess`。** 这是标记接口，表示支持 O(1) 的随机访问，所以 `for (int i = 0; i < list.size(); i++)` 的下标遍历对它来说比迭代器更直接。

假设执行下面三段代码：

```java
ArrayList<Integer> list = new ArrayList<>(10);
list.add(10);
list.add(20);
list.add(30);
```

逻辑上就是：

```text
elementData： [ 10, 20, 30, null, null, null, null, null, null, null ]
index：         0   1   2    3     4     5     6     7     8     9
size = 3，capacity = 10
```

数组长度是 10，不代表里面存了 10 个元素，只有前 3 个是有效的，后面的 `null` 只是预留空间。

![ArrayList 底层结构：elementData、size 与 capacity](/images/arraylist-structure.png)

## 三、默认容量：是 10，但也不是 10

这是最经典的一个坑。

```java
ArrayList<Integer> list = new ArrayList<>();
```

很多人会回答：默认容量是 10。这个回答只说对了一半，更准确的说法是：

> **无参构造创建 ArrayList 时，并没有分配长度为 10 的数组，而是让 `elementData` 指向一个共享的空数组 `DEFAULTCAPACITY_EMPTY_ELEMENTDATA`，此时 capacity 实际是 0；只有在第一次 add 时，才会真正分配容量为 10 的数组。**

源码很短：

```java
public ArrayList() {
    this.elementData = DEFAULTCAPACITY_EMPTY_ELEMENTDATA;
}
```

第一次 `add` 时，调用链是这样的：

```java
public boolean add(E e) {
    ensureCapacityInternal(size + 1);   // size 是 0，传入 minCapacity = 1
    elementData[size++] = e;
    return true;
}

private void ensureCapacityInternal(int minCapacity) {
    // 如果当前还是"无参构造的共享空数组"，最小容量至少按 10 来
    if (elementData == DEFAULTCAPACITY_EMPTY_ELEMENTDATA) {
        minCapacity = Math.max(DEFAULT_CAPACITY, minCapacity);
    }
    ensureExplicitCapacity(minCapacity);
}

private void ensureExplicitCapacity(int minCapacity) {
    modCount++;
    if (minCapacity - elementData.length > 0)
        grow(minCapacity);
}
```

所以第一次 add 时：

1. `size + 1 = 1`；
2. 发现 `elementData == DEFAULTCAPACITY_EMPTY_ELEMENTDATA`，把 `minCapacity` 提升为 `max(10, 1) = 10`；
3. `10 - 0 > 0`，调用 `grow(10)`，分配 `new Object[10]`；
4. 把元素写到下标 0，`size` 变成 1。

这样设计的原因就是**懒初始化**：如果业务里创建了很多 ArrayList，其中一部分全程都没有添加元素，那么无参构造时立刻分配 10 个长度的数组就是纯浪费。共享空数组既省内存，又能在第一次添加时通过"是不是同一个引用"来区分不同的构造路径。

### 3.1 不同构造方法的行为

| 构造方式 | 构造后 elementData | 第一次 add 时容量 | 说明 |
| --- | --- | --- | --- |
| `new ArrayList<>()` | `DEFAULTCAPACITY_EMPTY_ELEMENTDATA` | 10 | 懒初始化，第一次添加按默认容量 10 |
| `new ArrayList<>(0)` | `EMPTY_ELEMENTDATA` | 1 | 显式要求 0，第一次添加按最小需要 1 扩容 |
| `new ArrayList<>(n)`（n>0） | `new Object[n]` | n（不够再扩） | 立即分配指定容量 |
| `new ArrayList<>(collection)` | 复制集合元素 | `size` | 先 `toArray`，再处理是否正好是 Object[] |
| `new ArrayList<>(负数)` | 抛异常 | — | `IllegalArgumentException` |

这里顺便解释一个常见疑惑：为什么 `new ArrayList<>(0)` 第一次 add 只扩到 1，而不是 10？

因为 `ensureCapacityInternal` 里只对 `DEFAULTCAPACITY_EMPTY_ELEMENTDATA` 做"至少 10"的提升；`EMPTY_ELEMENTDATA` 走的是普通扩容路径，最小需要容量是 1，于是 `grow(1)` 得到容量 1。换句话说：

- **无参构造**：Java 认为你只是"还没指定容量"，所以第一次添加按"默认容量 10"来；
- **显式传 0**：Java 认为你明确知道要省内存，所以按"实际需要多少给多少"来。

### 3.2 JDK 17 有什么变化

JDK 17 里 `grow` 的实现换成了 `ArraysSupport.newLength`，但懒初始化的整体语义没变：

```java
// JDK 17 简化版
private Object[] grow(int minCapacity) {
    int oldCapacity = elementData.length;
    if (oldCapacity > 0 || elementData != DEFAULTCAPACITY_EMPTY_ELEMENTDATA) {
        int newCapacity = ArraysSupport.newLength(
                oldCapacity,
                minCapacity - oldCapacity,  // 最少要增长多少
                oldCapacity >> 1);          // 优先增长多少：一半
        return elementData = Arrays.copyOf(elementData, newCapacity);
    } else {
        return elementData = new Object[Math.max(DEFAULT_CAPACITY, minCapacity)];
    }
}
```

其中 `ArraysSupport.newLength(oldLength, minGrowth, prefGrowth)` 的核心逻辑就是：优先用 `oldLength + prefGrowth`；如果还不够下限就用 `oldLength + minGrowth`；再对结果做溢出检查。对常见情况来说，结果依然是约 1.5 倍。所以面试里说"1.5 倍"时，最好补一句"这是 OpenJDK 常见实现的扩容策略，不是 Java 规范对所有实现者的强制要求"。

## 四、扩容机制：为什么是 1.5 倍

当容量足够时，`add(E e)` 只是执行：

```java
elementData[size++] = e;
```

只是一次数组写和一次 size 自增，不涉及任何数组复制。

只有 `minCapacity > elementData.length`，也就是 `size + 1 > capacity` 时，才会真正扩容。JDK 8 的 `grow` 源码如下：

```java
private void grow(int minCapacity) {
    // 旧容量
    int oldCapacity = elementData.length;

    // 新容量 = 旧容量 + 旧容量的一半，也就是约 1.5 倍
    int newCapacity = oldCapacity + (oldCapacity >> 1);

    // 如果 1.5 倍还不够本次的最小需求，就直接用 minCapacity
    if (newCapacity - minCapacity < 0)
        newCapacity = minCapacity;

    // 处理超大容量的边界
    if (newCapacity - MAX_ARRAY_SIZE > 0)
        newCapacity = hugeCapacity(minCapacity);

    // 复制到新数组
    elementData = Arrays.copyOf(elementData, newCapacity);
}

private static int hugeCapacity(int minCapacity) {
    if (minCapacity < 0) // 已溢出
        throw new OutOfMemoryError();
    return (minCapacity > MAX_ARRAY_SIZE) ?
            Integer.MAX_VALUE : MAX_ARRAY_SIZE;
}
```

其中 `MAX_ARRAY_SIZE = Integer.MAX_VALUE - 8`，预留 8 个字长给数组对象头，避免直接顶到 `Integer.MAX_VALUE` 之后在某些虚拟机实现上出问题。

### 4.1 容量增长序列

以默认容量为例，容量变化是：

| 添加元素数 | 需要的容量 | 扩容前 | 扩容后 |
| --- | --- | --- | --- |
| 第 1 个 | 1 | 0（共享空数组） | 10 |
| 第 11 个 | 11 | 10 | 15 |
| 第 16 个 | 16 | 15 | 22 |
| 第 23 个 | 23 | 22 | 33 |
| 第 34 个 | 34 | 33 | 49 |
| 第 50 个 | 50 | 49 | 73 |

注意 15 变成 22 而不是 22.5，是因为 `15 >> 1 = 7`，整数右移向下取整，`15 + 7 = 22`。

![ArrayList 扩容序列：10 → 15 → 22 → 33 → 49](/images/arraylist-grow.png)

### 4.2 为什么是 1.5 倍而不是 2 倍

扩容倍数是"空间利用率"和"扩容频率"之间的折中：

- 倍数太小（比如 1.1 倍）：扩容频繁，数组复制次数多；
- 倍数太大（比如 2 倍、4 倍）：闲置空间多，内存浪费明显；
- 1.5 倍：在两者之间取个平衡，既不会太频繁复制，也不会浪费太多空间。

对比一下 `HashMap`：它的扩容是 2 倍，因为容量为 2 的幂可以用位运算 `(n - 1) & hash` 定位桶，2 倍扩容还能把节点分成"原地不动"和"原位置 + oldCapacity"两段，收益很大。而 ArrayList 是连续数组，不需要 2 的幂约束，1.5 倍更侧重省空间，这是两种数据结构不同目标导致的差异。

### 4.3 复制的是元素还是引用

`Arrays.copyOf(elementData, newCapacity)` 底层是 `System.arraycopy`，它复制的是数组槽位里的值：

```java
ArrayList<User> list = new ArrayList<>(1);
User u1 = new User("张三");
User u2 = new User("李四");

list.add(u1);
list.add(u2);   // 触发扩容
```

扩容时复制的是 `u1`、`u2` 这两个**对象引用**，不是把 `User` 对象本身复制一份。扩容前后，新旧数组里对应槽位指向的是同一个堆上的 `User` 实例。所以：

- 扩容的成本主要是"复制 `size` 个引用"和"分配新数组"，与对象本身多大无关；
- 不会因为扩容产生新的对象副本；
- 旧数组不再被引用后，由 GC 回收，旧数组和新数组的引用指向的是同一批对象。

### 4.4 扩容复杂度为什么是均摊 O(1)

一次扩容要复制 O(n) 个引用，看起来 `add` 最坏是 O(n)，但为什么我们通常说尾部添加是 O(1)？

因为扩容不是每次都发生。容量按 1.5 倍增长，复制次数是稀疏的：连续添加 n 个元素，总复制代价可以均摊到每次添加上是常数级。这就是**均摊时间复杂度（Amortized Time Complexity）**。Oracle 官方文档也把 `add` 的复杂度描述为 "constant amortized time"。

但要注意两个前提：

1. **添加在尾部**才是均摊 O(1)；`add(index, e)` 在中间插入时，每插入一次都要移动后面所有元素，是实打实的 O(n)。
2. **均摊不等于单次最坏**：如果某次添加正好触发扩容，这一次仍然可能有明显停顿（复制大数组）。

### 4.5 ensureCapacity 与 trimToSize

既然扩容有成本，如果事先知道大概会有多少元素，可以一次性预留：

```java
ArrayList<Integer> list = new ArrayList<>();
list.ensureCapacity(10000);   // 提前把容量扩到至少 10000
```

`ensureCapacity(minCapacity)` 内部走 `ensureExplicitCapacity`，容量不够时一次扩到位，避免多次复制。它会把 `modCount` 加一，所以不要在迭代过程中调用。

反过来，如果已删除大量元素，想回收多余的数组空间，可以用：

```java
list.trimToSize();
```

它会把 `elementData` 收缩到正好 `size` 的长度，并 `modCount++`。但注意：`trimToSize` 之后再添加元素又会重新扩容，频繁调用没有必要。

## 五、add(index) 与 remove(index)：数组搬移

尾部添加很简单，真正在数组中间操作时会涉及元素搬移。

### 5.1 add(int index, E element)

```java
public void add(int index, E element) {
    rangeCheckForAdd(index);
    ensureCapacityInternal(size + 1);
    // 把 index 及其后面的元素整体向右移动一格
    System.arraycopy(elementData, index, elementData, index + 1,
                     size - index);
    elementData[index] = element;
    size++;
}
```

假设数组是 `[A, B, C, D, null]`，`size = 4`，现在执行 `list.add(2, "X")`：

```text
移动前： A  B  C  D  null
              ←  ←  ←
移动后： A  B  C  D  null        （先搬成 A B C C D，size 还是 4）
写入后： A  B  X  C  D            （再写 index=2，size=5）
```

`System.arraycopy` 虽然底层做的是 native 内存移动，效率比 Java 循环高很多，但移动的个数是 `size - index`，所以时间复杂度还是 O(n)。

### 5.2 remove(int index)

```java
public E remove(int index) {
    rangeCheck(index);
    modCount++;
    E oldValue = elementData(index);

    int numMoved = size - index - 1;
    if (numMoved > 0)
        // 把 index 后面的元素整体向左移动一格
        System.arraycopy(elementData, index + 1, elementData, index,
                         numMoved);
    // 最后一个位置置空，帮助 GC
    elementData[--size] = null;

    return oldValue;
}
```

细节有两个：

- 删除后 `elementData[--size] = null`：这一句不能省。数组槽位仍然持有对象引用，如果不置空，这个对象就无法被 GC 回收，相当于数组尾部一直挂着一个"隐形引用"。
- `remove(Object o)` 没有返回值，内部走 `fastRemove`，逻辑和 `remove(int)` 类似，只是不需要返回被删元素，也不做下标检查。它需要遍历找到第一个 `equals` 匹配的元素，所以是 O(n) 查找加 O(n) 移动。

```java
public boolean remove(Object o) {
    if (o == null) {
        for (int index = 0; index < size; index++)
            if (elementData[index] == null) {
                fastRemove(index);
                return true;
            }
    } else {
        for (int index = 0; index < size; index++)
            if (o.equals(elementData[index])) {
                fastRemove(index);
                return true;
            }
    }
    return false;
}
```

注意 `remove(int index)` 和 `remove(Object o)` 的重载歧义：`List<Integer> list` 里执行 `list.remove(1)` 删的是下标 1 的元素，不是值为 1 的元素；想按值删要写 `list.remove(Integer.valueOf(1))`。

![ArrayList 的插入与删除：System.arraycopy 搬移元素，尾部槽位置空](/images/arraylist-shift.png)

### 5.3 各操作复杂度

| 操作 | 时间复杂度 | 说明 |
| --- | --- | --- |
| `get(index)` / `set(index, e)` | O(1) | 数组下标直接访问 |
| `add(e)` 尾部添加 | 均摊 O(1) | 偶尔扩容复制 n 个引用 |
| `add(index, e)` | O(n) | 移动 `size - index` 个元素 |
| `remove(index)` | O(n) | 移动 `size - index - 1` 个元素 |
| `remove(Object o)` | O(n) | 先遍历查找，再搬移 |
| `contains(o)` / `indexOf(o)` | O(n) | 线性扫描 |
| `clear()` | O(n) | 遍历置 null，防止内存泄漏 |

所以 ArrayList 适合**查多、改尾部多、中间插入删除少**的场景。如果业务需要频繁在头部或中间插入删除，`ArrayDeque`（两端操作）或 `LinkedList`（已知节点时改指针 O(1)，但按下标访问是 O(n)）可能更合适；实际开发里由于 CPU 缓存对连续内存更友好，ArrayList 在多数场景下反而比 LinkedList 更快，不要只背复杂度表。

## 六、fail-fast：modCount 与迭代器

现在来看最容易被追问的部分：为什么遍历时删元素会抛异常。

### 6.1 modCount 是什么

`modCount` 定义在 `AbstractList` 里：

```java
protected transient int modCount = 0;
```

它记录的是**结构性修改（structural modification）的次数**，比如 `add`、`remove`、`clear` 等会改变 `size` 或数组结构的操作。`ArrayList` 的 `add`、`remove`、`clear`、`ensureExplicitCapacity` 等都会执行 `modCount++`。而 `set(index, e)` 只是替换元素、不改变结构，不会修改 `modCount`。

### 6.2 迭代器的 expectedModCount

ArrayList 的迭代器 `Itr` 是内部类，关键字段有三个：

```java
private class Itr implements Iterator<E> {
    int cursor;              // 下一个要返回的元素下标
    int lastRet = -1;        // 上一个返回的元素下标
    int expectedModCount = modCount;  // 创建迭代器时记录 modCount

    public boolean hasNext() {
        return cursor != size;
    }

    public E next() {
        checkForComodification();
        int i = cursor;
        if (i >= size)
            throw new NoSuchElementException();
        Object[] elementData = ArrayList.this.elementData;
        if (i >= elementData.length)
            throw new ConcurrentModificationException();
        cursor = i + 1;
        return (E) elementData[lastRet = i];
    }

    final void checkForComodification() {
        if (modCount != expectedModCount)
            throw new ConcurrentModificationException();
    }
}
```

看这段 `for-each` 代码：

```java
List<String> list = new ArrayList<>(Arrays.asList("A", "B", "C"));
for (String s : list) {
    if ("B".equals(s)) {
        list.remove(s);
    }
}
```

它背后的执行过程是：

1. 创建 `Itr`，此时 `expectedModCount = modCount = 3`；
2. 第一次 `next()` 返回 A，`cursor = 1`，`lastRet = 0`；
3. 第二次 `next()` 返回 B，`cursor = 2`，`lastRet = 1`；
4. 循环体里调用 `list.remove("B")`，`fastRemove` 执行 `modCount++`，此时 `modCount = 4`，`size = 2`；
5. 第三次调用 `hasNext()`：`cursor(2) != size(2)` 为 false，循环**恰好正常结束**，不会抛异常！
   - 如果列表后面还有元素（比如 `[A, B, C, D]`），`cursor(2) != size(3)` 为 true，进入 `next()`，`checkForComodification()` 发现 `modCount(4) != expectedModCount(3)`，抛出 `ConcurrentModificationException`。

这也是为什么很多人说"有时候删了没报错，有时候又报错"：fail-fast 只是**尽最大努力**发现并发/结构性修改，不是保证一定抛异常。删除倒数第二个元素时循环可能恰好结束，异常不会触发；但如果你依赖这种"没报错"来写代码，删除的元素会悄悄错位，行为是不可靠的。

![fail-fast 机制：modCount 与迭代器的 expectedModCount 对不上](/images/arraylist-failfast.png)

### 6.3 为什么迭代器自己的 remove 就可以

`Itr` 也提供了 `remove()`：

```java
public void remove() {
    if (lastRet < 0)
        throw new IllegalStateException();
    checkForComodification();

    try {
        ArrayList.this.remove(lastRet);
        cursor = lastRet;
        lastRet = -1;
        expectedModCount = modCount;   // 关键：同步期望值
    } catch (IndexOutOfBoundsException ex) {
        throw new ConcurrentModificationException();
    }
}
```

它做了三件事：

1. 调用 `ArrayList.this.remove(lastRet)` 删掉刚刚遍历过的元素；
2. `cursor = lastRet`，因为后面的元素整体左移了一格，下一个元素正好补到了 `lastRet` 这个下标；
3. `expectedModCount = modCount`，把期望值同步到新的 `modCount`。

并且它强制要求"先 `next()` 再 `remove()`"：如果刚创建迭代器就直接 `remove()`，或者连续两次 `remove()`，`lastRet` 是 -1，会抛 `IllegalStateException`。

所以正确的边遍历边删写法有两种：

```java
// 写法一：迭代器 remove
Iterator<String> it = list.iterator();
while (it.hasNext()) {
    String s = it.next();
    if ("B".equals(s)) {
        it.remove();   // 用迭代器自己的 remove
    }
}

// 写法二：removeIf（JDK 8+ 推荐）
list.removeIf("B"::equals);
```

`removeIf` 更值得单独提一句：它不是"每删一个就调用一次 `remove`"，而是先遍历一遍标记出要删除的下标（JDK 8 用 `BitSet`），遍历结束后一次性搬移剩余元素并更新 `modCount`。这样既避免了频繁搬移，也只会改一次 `modCount`；如果遍历过程中发现 `modCount` 被别的线程改了，会抛 `ConcurrentModificationException`。

### 6.4 fail-fast 的边界

- **只保证了遍历时的检查，没保证线程安全**：`modCount` 不是 `volatile`，没有内存可见性和原子性保障。多线程同时写 ArrayList 时，`modCount` 的更新都可能丢失，所以 fail-fast 不能当作并发安全机制。
- **不是所有修改都会触发**：`set(index, e)` 不改 `modCount`；删除倒数第二个元素可能因为 `hasNext()` 结束而逃过检查。
- **`forEach` 同样有检查**：JDK 8 的 `forEach` 先保存 `expectedModCount`，遍历中每次循环都判断 `modCount` 是否变化，结束后再检查一次，变化了同样抛 `ConcurrentModificationException`。
- **fail-fast vs fail-safe**：ArrayList 的迭代器是 fail-fast，遇到结构性修改立即抛异常；`CopyOnWriteArrayList` 的迭代器是 fail-safe，它遍历的是一份快照，修改不会影响正在进行的遍历，也不会抛异常。

## 七、视图还是快照：subList、Arrays.asList、List.of

这一组 API 非常容易混淆，核心区别只有一个问题：**返回的新对象，和原来的数据共享底层存储吗？**

### 7.1 subList：原列表的视图

```java
List<String> list = new ArrayList<>(Arrays.asList("A", "B", "C", "D", "E"));
List<String> sub = list.subList(1, 4);   // [B, C, D]
```

`subList` 返回的不是一个新的 ArrayList，而是 `ArrayList.SubList` 对象，它内部保存的不是元素副本，而是：

```java
private static class SubList<E> extends AbstractList<E> implements RandomAccess {
    private final ArrayList<E> root;      // 指向原 ArrayList
    private final SubList<E> parent;
    private final int offset;             // 起始偏移
    private int size;                     // 子列表长度
    protected int modCount;               // 创建时记录的 root.modCount
}
```

所以 `sub.get(i)` 实际访问的是 `root.elementData[offset + i]`，`sub.set(i, x)` 修改的也是原数组里的元素。例如：

```java
sub.set(0, "X");
System.out.println(list);   // [A, X, C, D, E]

sub.clear();                // 等价于 list.removeRange(1, 4)
System.out.println(list);   // [A, E]
```

它带来两个必须知道的坑：

**第一，原列表结构性修改后，之前的 subList 会失效。** `SubList` 里也会做类似 `modCount` 的检查：`checkForComodification()` 比较 `root.modCount != this.modCount`。如果你先 `subList` 又对原 list 执行 `add`/`remove`，再访问 `sub`，就会抛 `ConcurrentModificationException`。

```java
List<String> sub = list.subList(1, 3);
list.add("F");              // 修改原列表，root.modCount++
System.out.println(sub.size());  // ConcurrentModificationException
```

**第二，嵌套 subList 要小心。** 对 subList 再调 `subList` 得到的是嵌套视图，子视图修改时会沿 `parent` 链更新外层 `SubList` 的 size/modCount；但反过来修改外层 subList，内层视图可能因为 modCount 不一致而失效。业务代码里尽量不要长期持有一个 subList 视图，更不要在拿到 subList 后再去改原 list。

### 7.2 Arrays.asList：固定大小的视图

```java
String[] arr = {"A", "B", "C"};
List<String> list = Arrays.asList(arr);
list.set(0, "X");            // 可以，修改的是原数组 arr[0]
list.add("D");               // UnsupportedOperationException
list.remove(0);              // UnsupportedOperationException
```

`Arrays.asList` 返回的是 `java.util.Arrays$ArrayList`（注意不是 `java.util.ArrayList`），它内部直接持有传入的数组，所以 `set` 会改原数组，但长度固定，`add`/`remove` 等改变结构的方法都会抛 `UnsupportedOperationException`。

还有一个经典坑：

```java
int[] nums = {1, 2, 3};
List<int[]> bad = Arrays.asList(nums);   // 不是 List<Integer>，是 List<int[]>，size = 1
List<Integer> good = Arrays.stream(nums).boxed().collect(Collectors.toList());
```

`Arrays.asList` 的签名是泛型可变参数 `<T> List<T> asList(T... a)`，`int[]` 会被整体当成一个 `T`，所以结果是"只有一个元素的 `List<int[]>`"，不是三个整数。基本类型数组要用包装类型数组，或通过 stream 装箱。

### 7.3 List.of 与 Collections.unmodifiableList

`List.of` 是 Java 9 引入的不可变集合工厂：

```java
List<String> immutable = List.of("A", "B", "C");
immutable.add("D");    // UnsupportedOperationException
immutable.set(0, "X"); // UnsupportedOperationException
immutable.contains(null); // NullPointerException
List.of("A", null);    // NullPointerException
```

`List.of` 返回的是**真正不可变的集合**：不能增删改，不允许 null。它和 `Arrays.asList` 的区别是：`Arrays.asList` 的 `set` 可以改，`List.of` 的 `set` 不行。

`Collections.unmodifiableList(list)` 则是**只读视图**：

```java
List<String> list = new ArrayList<>(Arrays.asList("A", "B"));
List<String> view = Collections.unmodifiableList(list);
list.set(0, "X");        // 原 list 仍可修改
System.out.println(view); // [X, B] —— 只读视图也变了
view.add("C");           // UnsupportedOperationException
```

它只是包了一层代理，禁止通过视图修改，但原 list 引用还在别人手里，对方一改视图也会变。如果需要一个真正独立的不可变副本，用 `List.copyOf(list)` 或 `Collections.unmodifiableList(new ArrayList<>(list))`。

### 7.4 一张表分清

| API | 和原数据的关系 | 能否增删 | 能否 set | null 支持 | 原数据修改后 |
| --- | --- | --- | --- | --- | --- |
| `list.subList(from, to)` | 视图，共享 elementData | 能（修改原 list） | 能 | 取决于原 list | 需重新获取，否则可能 CME |
| `Arrays.asList(arr)` | 视图，直接持有数组 | 不能 | 能 | 支持 | 跟随原数组变化 |
| `List.of(...)` | 独立不可变集合 | 不能 | 不能 | 不支持 | 不变 |
| `Collections.unmodifiableList(list)` | 只读视图，持有原 list | 不能 | 不能 | 取决于原 list | 跟随原 list 变化 |
| `new ArrayList<>(list)` | 独立副本，浅拷贝 | 能 | 能 | 支持 | 互不影响 |
| `new ArrayList<>(list.subList(...))` | 独立副本 | 能 | 能 | 支持 | 互不影响 |

![视图还是快照：subList、Arrays.asList、List.of、unmodifiableList](/images/arraylist-views.png)

### 7.5 Collections.synchronizedList 也不是视图

顺带提一个容易混淆的：`Collections.synchronizedList(list)` 返回的是**同步包装器**，和原 list 共享数据，所有方法在同一个 mutex 上加锁。它的 `subList` 返回的也是同步包装过的子视图，但**遍历时仍然需要手动同步**：

```java
List<String> syncList = Collections.synchronizedList(new ArrayList<>());
synchronized (syncList) {
    for (String s : syncList) {
        System.out.println(s);
    }
}
```

因为迭代器本身没有对每个 `next()` 加锁，遍历期间其他线程仍然可以修改。

## 八、线程安全：size++ 到底哪里不安全

ArrayList 不是线程安全的。我们用一个最简单的例子看它怎么坏：

```java
List<Integer> list = new ArrayList<>();
// 两个线程同时执行：
list.add(1);
list.add(2);
```

`add` 的内部简化成两步：

```java
elementData[size] = e;
size = size + 1;
```

`size++` 不是原子操作，它至少包含"读取 size、加一、写回 size"三个动作。假设初始 `size = 0`：

1. 线程 A 读到 size = 0，把 1 写入 `elementData[0]`；
2. 线程 B 也读到 size = 0，把 2 写入 `elementData[0]`，覆盖了 1；
3. 两个线程各自把 size 写回 1，最终 `size = 1`，元素 1 丢失。

即使把 `size++` 换成 `AtomicInteger`，ArrayList 依然不安全：因为"检查容量是否足够、需要时扩容、写入元素、增加 size"这一整套动作不是原子的。可能出现：

- 两个线程同时判断容量够用，然后一起往同一个位置写；
- 扩容期间，一个线程在旧数组上写，另一个线程复制到新数组，产生丢元素或 null 空洞；
- 一个线程正在扩容换数组引用，另一个线程读到新旧数组不一致的中间状态；
- `modCount++` 的竞态让 fail-fast 检查变得不可靠。

### 8.1 并发场景怎么选

| 方案 | 实现方式 | 适合场景 | 注意点 |
| --- | --- | --- | --- |
| 局部变量 | 每个线程自己的 ArrayList | 绝大多数场景 | 最高效，优先考虑 |
| `Collections.synchronizedList` | 包装器方法级加锁 | 一般并发读写 | 遍历需外部 synchronized |
| `CopyOnWriteArrayList` | 写时复制 + volatile 数组 | 读多写少（配置、监听器） | 写操作 O(n) 复制，内存开销大 |
| `Vector` | 方法级 synchronized | 旧代码兼容 | 遗留类，不推荐新代码使用 |
| `ConcurrentLinkedQueue` / `ArrayBlockingQueue` | 并发队列 | 生产者-消费者 | 不是 List 语义 |

很多时候更好的做法是**避免共享可变集合**：每个线程使用局部变量，最后再合并；或者使用不可变集合 `List.copyOf` 传递快照。

### 8.2 CopyOnWriteArrayList：读不加锁，写时复制

`CopyOnWriteArrayList` 的思路很直接：**读操作永远读一个不变的数组快照，写操作先在锁内复制一份新数组，改完再把数组引用整体替换掉。**

核心字段就一个：

```java
private transient volatile Object[] array;
```

`get` 读、`size` 读、迭代器遍历都不加锁，因为数组引用是 `volatile` 的，读线程要么看到旧数组、要么看到新数组，不会看到"改到一半"的数组。写操作则全部加 `ReentrantLock`：

```java
public boolean add(E e) {
    final ReentrantLock lock = this.lock;
    lock.lock();
    try {
        Object[] es = getArray();
        int len = es.length;
        es = Arrays.copyOf(es, len + 1);   // 复制一份新数组
        es[len] = e;                       // 在新数组上修改
        setArray(es);                      // volatile 写，切换引用
        return true;
    } finally {
        lock.unlock();
    }
}
```

`set(index, e)` 虽然不改变长度，也要在锁内复制一份新数组；`remove` 同样要先复制再压缩。所以任何写操作都是 O(n)，而且每次写都会产生一个新数组，数据量大、写频繁时 GC 压力会很明显。

它的迭代器 `COWIterator` 在创建时把当前数组保存到 `snapshot` 字段：

```java
private static class COWIterator<E> implements ListIterator<E> {
    private final Object[] snapshot;   // 创建迭代器时的数组快照
    private int cursor;

    private COWIterator(Object[] elements, int initialCursor) {
        cursor = initialCursor;
        snapshot = elements;
    }

    public boolean hasNext() {
        return cursor < snapshot.length;
    }

    public E next() {
        if (!hasNext())
            throw new NoSuchElementException();
        return (E) snapshot[cursor++];
    }
}
```

所以：

- 遍历过程中其他线程 `add`/`remove`，迭代器完全不受影响，也不会抛 `ConcurrentModificationException`——这就是 fail-safe；
- 反过来说，迭代器**看不到**创建之后的新修改，它是一个"快照视图"；
- `COWIterator` 的 `remove`/`set`/`add` 都直接抛 `UnsupportedOperationException`，不允许通过迭代器修改。

适合的场景：白名单/黑名单、配置项列表、事件监听器列表、路由表这类**读远多于写、列表元素不多、允许读到的数据短暂滞后**的场景。不适合：购物车、库存、高频写入的消息列表。

![CopyOnWriteArrayList：读读旧快照，写时复制并切换 volatile 数组引用](/images/arraylist-cow.png)

## 九、ArrayList、LinkedList 与数组怎么选

| 对比项 | ArrayList | LinkedList | 普通数组 |
| --- | --- | --- | --- |
| 底层结构 | 动态 Object[] | 双向链表 | 固定长度数组 |
| 随机访问 | O(1) | O(n) | O(1) |
| 尾部添加 | 均摊 O(1) | O(1) | 不支持动态扩容 |
| 头部/中间插入删除 | O(n) | 头尾 O(1)，中间要先遍历 O(n) | O(n) |
| 内存占用 | 连续空间，可能有预留空位 | 每个节点额外两个指针，对象分散 | 最紧凑 |
| 缓存友好性 | 好 | 差 | 好 |
| 实现接口 | RandomAccess、List、Deque 不支持 | List、Deque、Queue | 语言内置 |

一个常被忽视的事实：虽然 LinkedList 在头部插入是 O(1)，但现实中 ArrayList 往往更快——因为数组是连续内存，CPU 缓存命中率高；而 LinkedList 每个节点都要额外分配对象、跳指针，缓存不友好。除非你的业务确实是在已知节点位置频繁做头部插入删除，或者需要当队列/双端队列用（这时更推荐 `ArrayDeque`），否则优先用 ArrayList。

## 十、面试连环问速答

**Q1：ArrayList 默认容量是多少？**
无参构造时不分配数组，capacity 是 0；第一次 add 时才分配默认容量 10。`new ArrayList<>(0)` 第一次 add 只扩到 1。

**Q2：ArrayList 扩容为什么是 1.5 倍？**
JDK 8 是 `oldCapacity + (oldCapacity >> 1)`，大约 1.5 倍；在扩容频率和空间浪费之间折中。JDK 17 使用 `ArraysSupport.newLength`，效果类似，但都不是规范强制的。

**Q3：扩容时复制的是元素还是引用？**
引用。`Arrays.copyOf` 复制的是数组槽位里的引用值，不会复制对象本身。

**Q4：既然扩容是 O(n)，为什么 add 是 O(1)？**
指的是尾部添加的均摊复杂度。扩容只在容量不足时发生，均摊到每次添加是常数级；`add(index, e)` 在中间插入才是每次 O(n)。

**Q5：ArrayList 的 add 什么时候会复制数组？**
只有 `size + 1 > elementData.length` 时才会调用 `grow`；容量足够时只是 `elementData[size++] = e`，不复制。

**Q6：remove(int) 和 remove(Object) 的区别？**
`remove(int)` 按下标删并返回被删元素；`remove(Object)` 按 equals 找第一个匹配元素删除，返回 boolean。`List<Integer>` 里 `remove(1)` 是按下标删，不是按值删。

**Q7：为什么遍历时 remove 会抛 ConcurrentModificationException？**
迭代器创建时记录 `expectedModCount = modCount`，`remove` 会让 `modCount++`，下一次 `next()` 检查时两者不等就抛异常。注意这是 fail-fast 的"尽力检查"，不是每次都一定抛。

**Q8：为什么迭代器的 remove 不抛？**
`Itr.remove` 在调用 `ArrayList.this.remove` 后执行 `expectedModCount = modCount`，并把 `cursor` 回退到 `lastRet`。但必须先 `next()` 再 `remove()`，且不能连续删两次。

**Q9：modCount 是干什么的？**
记录结构性修改次数，用于迭代器和子列表的 fail-fast 检查；不是 volatile，不能作为线程安全机制。

**Q10：subList 是拷贝吗？**
不是，是视图。它内部持有原 ArrayList 的引用、offset 和 size，修改 subList 会修改原 list；原 list 结构性修改后，旧的 subList 再访问会抛 CME。

**Q11：Arrays.asList 和 List.of 有什么区别？**
`Arrays.asList` 返回固定大小的视图，支持 `set` 改原数组，但不支持 add/remove；`List.of` 返回真正不可变集合，不支持增删改，也不允许 null。

**Q12：ArrayList 线程不安全，怎么替代？**
优先避免共享；必须共享时，一般并发用 `Collections.synchronizedList`（遍历手动同步），读多写少用 `CopyOnWriteArrayList`。Vector 是遗留类，新代码不建议用。

## 十一、总结

把全文压缩成一段话：

ArrayList 的底层就是一个 `Object[] elementData` 加一个 `int size`；无参构造通过共享空数组实现懒初始化，第一次 add 才分配容量 10；容量不足时按约 1.5 倍扩容，用 `System.arraycopy`/`Arrays.copyOf` 复制引用；`add(index)`/`remove(index)` 需要搬移数组；所有结构性修改都会改 `modCount`，迭代器依靠 `expectedModCount` 做 fail-fast 检查，边遍历边删应该用 `Iterator.remove` 或 `removeIf`；`subList`、`Arrays.asList`、`unmodifiableList` 都是视图而非独立副本，`List.of` 才是不可变集合；ArrayList 并发写会丢数据，读多写少的并发场景可以换 `CopyOnWriteArrayList`。

面试里能把这条链路按"结构 → 初始化 → 扩容 → 增删搬移 → fail-fast → 视图 → 并发"讲清楚，ArrayList 这一关基本就稳了。
