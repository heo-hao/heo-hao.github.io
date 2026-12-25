---
title: temperature=0 就稳定了吗？大模型解码方式与采样参数一次讲透
date: 2026-12-25
series: 大模型面试题解
tags: [大模型, 解码, Temperature, Top-p, 投机解码, 面试]
summary: temperature=0 理论上等价贪心搜索，但工程里同一请求仍可能给出不同答案。从 Greedy、Beam、Top-k、Top-p、Temperature 到 Prefill/Decode 与投机解码，一篇讲清大模型「怎么把下一个 token 选出来」。
titleVariants:
  csdn: 大模型解码参数怎么调？Temperature、Top-p、Top-k、Beam Search 与投机解码详解
  juejin: 面了 5 家大模型岗，我把 temperature / top_p / top_k 的坑整理成一篇
  zhihu: 为什么 temperature 设为 0，大模型的回答还是会变？
  cnblogs: 大模型解码全解析：从 Greedy/Beam 到 Top-p、Temperature 与投机解码
  cto: 大模型解码实战：Temperature/Top-p/Top-k 调参、稳定性与投机解码
  oschina: 从 temperature=0 到投机解码：一次讲透大模型的解码方式
  xhs: temperature=0，输出还会变？
  bili: temperature=0 输出还会变？大模型解码参数一次讲懂
targets: [blog, cnblogs, csdn, juejin, zhihu, cto, xhs, bili]
slug: llm-decoding-sampling
repo: heo-hao/heo-hao.github.io
host: heo-hao.github.io
---

## 一、先从一个真实翻车说起

上周同事把接大模型的接口参数改成 `temperature=0`，信誓旦旦地说：「这样每次输出都一样，方便写快照测试。」

结果第二天测试挂了：同一个问题、同样的提示词，两次返回的 JSON 字段顺序都不同，有一次甚至多了一句解释。

他把问题发到群里，收到的回答分成两派：

- 一派说：「temperature=0 就是贪心搜索，理论上是确定的，肯定是你的 prompt 变了。」
- 另一派说：「大模型本来就不保证确定性，别写快照测试。」

这两种回答都不完整。**temperature=0 在数学上确实等价于贪心搜索，但在工程实现里，它并保证不了「逐字节可复现」。**

这道题也几乎是 2026 年大模型应用岗的必问：面试官从「常见的解码方式有哪些」切入，接着追问 `top_p` 和 `top_k` 怎么选、temperature 为什么要设在 0.7、投机解码为什么能提速又不掉效果、Prefill 和 Decode 分别在算什么。

很人多只背了「temperature 越低越稳定」，但面试官真正想知道的是：**下一次 token 是怎么从词表里被选出来的，每一步的选择又怎样影响延迟、成本和稳定性。**

先给结论：

> **Greedy / Beam Search 是确定式解码，Top-k / Top-p 是随机式采样；Temperature 本身不是解码算法，只是给概率分布「调陡或调平」的参数。**
>
> **temperature=0 在数学上等价 Greedy，但工程上还会受到浮点求和、并行归约、动态 batching、量化、MoE 路由、服务端版本的影响，所以「稳定」和「可复现」是两件事。**
>
> **投机解码提速的关键是「小模型先猜、大模型并行验证」，拒绝采样保证最终分布不变，收益看接受率。**

![大模型解码全景：确定式 vs 随机式，Temperature 是旋钮](/images/llm-decoding-overview.png)

这篇文章按「先看全貌 → 逐个拆解 → 参数怎么选 → 为什么不稳定 → 怎么加速 → 面试怎么答」的顺序写。看完你至少能回答三件事：

1. 每个解码方法是什么、优缺点、企业里什么场景用；
2. `temperature / top_p / top_k / beam` 到底怎么配，参数速查表怎么查；
3. temperature=0 为什么不稳，投机解码为什么无损。

---

## 二、先看全貌：大模型每一步在做一次「抽签」

大模型生成文本是自回归的：每一步，模型根据前面所有 token，输出一个**词表上的概率分布**（词表通常 3 万到 15 万），然后从这个分布里「选」下一个 token。

区别只在于「怎么选」：

| 方法 | 类型 | 怎么选 | 是否随机 |
|---|---|---|---|
| Greedy Search | 确定式 | 每一步选概率最高的那个 | 否 |
| Beam Search | 确定式 | 每一步保留 top-B 条路径，最后选整体最优 | 否 |
| Top-k Sampling | 随机式 | 只在概率最高的 k 个词里按概率采样 | 是 |
| Top-p Sampling | 随机式 | 只在累积概率达到 p 的最小集合里采样 | 是 |
| Temperature | 分布参数 | 先把概率分布调陡/调平，再交给上面的方法选 | 取决于配合的方法 |

一句记忆口诀：

- **Greedy / Beam：挑最稳的**；
- **Top-k / Top-p：在候选里抽签**；
- **Temperature：把分布调陡或调平**。

> 很短、很重要的一句话：**Temperature 不决定「选几个候选」，它只改变「每个候选被选中的概率有多悬殊」。**

下面逐个拆。

### 2.1 分布从哪里来：logits → softmax → 概率

模型最后一层输出的是词表长度（比如 151,936）的向量，每个位置一个实数，叫 **logits**。把它过一遍 softmax，就得到概率：

```text
p(token_i) = exp(logit_i) / Σ_j exp(logit_j)
```

如果加 Temperature，就变成 `exp(logit_i / T) / Σ exp(logit_j / T)`。所以：

- **logits 本身不是概率**，可能为负，也可以任意大；
- **softmax 把所有 logits 压成概率**，指数放大差距；
- **Temperature 在 softmax 之前缩放 logits**，所以 `T<1` 相当于把差距放大，`T>1` 等于拉平；
- 有些厂商支持 `logit_bias`，可以在采样前给某些 token 的 logit 加减分（例如禁止某个词），这和温度、top-p 是正交的手段。

理解了「分布从哪里来」，就能明白两件事：一是 **为什么同一个模型、不同的系统提示/上下文会让「温度的效果」看起来不一样**（因为分布形状变了）；二是 **为什么约束解码有效**（在采样前把非法 token 的 logit 设成 −∞，概率直接为 0）。

---

## 三、Greedy Search（贪心搜索）

每一步都选当前概率最高的 token：

```text
next_token = argmax P(token | context)
```

**优点**：快、简单、不用额外显存，每次只维护 1 条序列。

**缺点**：只盯着当前这一步，容易陷入局部最优；一旦选错可能整句被带偏；输出单调、容易复读。

**企业里什么时候用**：

- 写代码、生成 SQL；
- 抽取结构化 JSON / 表单；
- RAG 严格问答，要求有据可查；
- 任何「答案应相对确定、可复现」的场景。

这些场景里，我们通常会把 `temperature` 设为 0（或 0.0~0.2），让它退化成 Greedy。

**面试可以补一句**：Greedy 的问题不只是「没全局观」，还包括「模型对候选 1 的概率只比候选 2 高 1% 时，贪心依然闭眼选候选 1」——在需要多样化时它就直接暴露了。

---

## 四、Beam Search（束搜索）

Greedy 只保留 1 条路径，Beam Search 每一步保留概率最高的前 **B 条**候选路径（B 叫 beam width / 束宽），最后从中选整体概率最高的一条输出。

```text
step 1: 保留 top-B
step 2: 在每个候选后各生成词表分布 → 展开 B×V 个候选 → 再保留 top-B
...
最后：从 B 条完整序列里选得分最高的（通常按长度归一化）
```

**优点**：比 Greedy 更接近全局较优解，生成更流畅。

**缺点**：

- 计算开销约是 Greedy 的 B 倍（需要维护 B 个 KV Cache 副本）；
- 长文本下容易重复、变得保守、缺乏多样性；
- 并不适合开放式创作。

**企业里什么时候用**：

- 机器翻译、摘要、润色这类「有参考答案倾向」的任务；
- 传统 seq2seq / 小模型 / 非生成式大模型（如 T5、BART 这类）。

**什么时候不用**：开放对话、文案、头脑风暴——这时 Beam 只会让答案变得「平滑又无聊」。

**面试加分点**：Beam Search 本质是「多花算力换更优路径」，但在大模型 API 时代，很多厂商默认不暴露 beam 参数，取而代之的是用采样 + 多样性参数（temperature/top_p/presence_penalty）控制质量。

![解码方法对照：Greedy / Beam / Top-k / Top-p 与场景](/images/llm-decoding-methods.png)

---

## 五、Top-k Sampling

思路：每一步只看概率最高的 k 个词，把其余全部丢弃，再在这 k 个词里按概率采样。

```text
候选 = 概率最高的 k 个 token   (k 固定，比如 k=50)
从这 k 个 token 里按概率抽一个
```

**优点**：比 Greedy 多样，又不至于从概率很低的词里「抽风」；实现简单，很多框架的默认就是 `top_k=50`。

**缺点**：k 是写死的，不够自适应：

- 模型很确定时（比如前 1 个词概率 0.98），前 50 个词里会混进大量概率接近 0 的「垃圾词」，偶尔抽到就出怪话；
- 模型很犹豫时（比如 50 个词概率都很平均），k=50 又可能把本来合理的候选截掉。

**企业里怎么用**：作为 Top-p 的补充，或和一些本地模型/老框架一起用；大模型 API 往往只暴露 top_p，或 top_k=0 表示关闭。

---

## 六、Top-p Sampling（核采样 / Nucleus Sampling）

Top-p 不先定「几个候选」，而是把词按概率从高到低排序，**累加概率**，直到累计达到 p 为止，只在这个最小集合里采样：

```text
排序后：0.45, 0.25, 0.12, 0.07, 0.05, 0.03, 0.02, 0.01
p = 0.90 → 累加到 0.45+0.25+0.12+0.07+0.05 = 0.94 ≥ 0.90
候选集合 = 前 5 个词
```

**优点**：候选范围自适应于模型的「确定程度」：

- 模型确定时，集合自动收窄（可能只留 1~2 个词）；
- 模型犹豫时，集合自动扩大（把长尾里的合理候选也纳入）。

**常用值**：通用对话/文案 `top_p=0.9` 左右；要稳定就 `0.7~0.8`；要多样就 `0.95`。

**面试常见追问：top_k 和 top_p 能同时用吗？**

可以，但一般**只调一个**。如果两个都开，实际候选集合会「先按 top_k 截断，再按 top_p 截断」，两个参数互相牵制，反而更难调，也不方便解释线上效果。工程建议：

- 用 Top-p 控制多样性 → 把 top_k 设为 0 或默认；
- 或用 Top-k 做硬上限 → top_p 设为 1.0。

**一个常见误区**：`top_p=0.9` 不是「选 9 个词」，也不是「概率加起来恰好 0.9」，而是「**累积到 0.9 的最小集合**」。所以每次候选词数不一样。

---

## 七、Temperature（温度）：不是解码算法，是分布旋钮

Temperature 的作用，是在采样前把模型输出的 logits 缩放一下，再 softmax：

```text
p_i = exp(z_i / T) / Σ_j exp(z_j / T)
```

其中 `z_i` 是 logits，`T` 是温度：

- `T = 1`：原分布；
- `0 < T < 1`：分布变「陡」，高概率词更高，低概率词更低，输出更稳；
- `T > 1`：分布变「平」，长尾词概率上升，输出更多样；
- `T = 0`：在实现上通常直接做 argmax（贪心），因为除零/数值不稳，一般用极小值或特判处理。

**直观感受**：Temperature 管的是「抽签时，概率差距被放大还是缩小」；Top-k / Top-p 管的是「抽签箱里有几个球」。

**面试常见追问：temperature 和 top_p 都调会怎样？**

它们叠加：先把分布按 T 调平/调陡，再按 p 截断候选集合。调参时建议遵循「**先固定 top_p=0.9，只调 temperature**」或反过来，避免双变量一起动。

**注意一个不在本节的参数**：`presence_penalty` / `frequency_penalty` 不改变「候选个数」，而是对已出现词的概率降权，用来缓解重复；它们和 temperature 是正交的。

![Temperature / Top-k / Top-p 流水线与概率分布变化](/images/llm-decoding-params.png)

---

## 八、为什么 temperature=0，输出还是可能不同？

这是本文最想讲清的一节。**理论上相同，工程上不同。** 把两件事分开说。

### 8.1 为什么理论上相同？

`temperature=0` 时，实现里等价于 `argmax`（每一步选概率最高的 token）。如果模型权重、输入 token、每一步的 logits 都完全一致，那么每步 argmax 的结果就确定，整条输出序列也确定。

**所以从数学模型看，「temperature=0 → 确定输出」是对的。**

### 8.2 为什么工程中实际不同？

原因往往不在采样层，而在「计算出来的 logits 并不总是逐位一致」：

1. **浮点求和的非结合性**  
   GPU 上的矩阵乘/归约不是按固定顺序加起来的，并行归约的加法顺序可能变化，导致 `(a+b)+c != a+(b+c)` 在浮点里不严格成立，概率最高的两个 token 如果差距极小（比如 1e-4），就可能在不同次运行里互换。

2. **动态 batching 与 batch 大小**  
   线上服务会把多个请求拼成一个 batch 一起算。同一个请求单独跑 vs 和 8 个请求一起跑，batch 形状不同，kernel 选择、分块方式也不同，输出可能差一点。**这是最常见的原因。**

3. **推理引擎、内核与精度**  
   不同 GPU 型号（A100/H100/L40）、不同 CUDA/cuBLAS 版本、不同 attention 实现（FlashAttention 版本）、FP16/BF16/INT8 量化、KV Cache 的存储精度，都会改变数值结果。模型提供商灰度升级或你切换了推理服务，表现就会变。

4. **MoE 路由与专家加载**  
   对 MoE 模型，路由的 top-k 专家选择对微小数值差异很敏感；专家在不同设备上的并行归约顺序也不同，可能导致同请求、不同时间路由到不同专家。**DeepSeek、Qwen-MoE 这类模型上，这点常被忽略。**

5. **服务端路由与版本**  
   同一个 API 后面可能有多个推理集群、多个模型版本、不同 batch 调度策略。你今天的两次请求，很可能落在不同机器上。

6. **Greedy 的「并列」问题**  
   如果两个 token 概率完全相同（浮点下并非不可能，尤其在下游有温度/量化时），argmax 取哪一个取决于实现顺序。即使概率不同，差在 `1e-7` 以下，也会被浮点误差翻转。

7. **你传入的其它参数或上下文变了**  
   系统提示词、历史消息、工具定义、检索 chunk 顺序、时间戳、session id，任何一点变化都会改变 logits；这不是「不随机」，而是「输入确实变了」。

8. **服务商的「稳定性保险」**  
   有些平台在 temperature=0 时仍有内部 fallback / 重试 / 采样兜底；有的平台明示「不保证可复现」。要以文档为准。

### 8.3 需求拆解：「稳定」和「可复现」不是一回事

| 你想要的 | 做法 |
|---|---|
| **线上别胡说**（稳定） | temperature=0~0.2 + JSON Schema/校验 + 重试 + 规则兜底；关键字段二次校验 |
| **测试可复现**（reproducible） | 尽量固定：模型版本（带日期快照）、参数、温度、seed（若支持）、推理引擎/硬件、batch；接受「跨环境有极小差异」，测试断言用结构/字段而非整段字符串 |
| **完全可复现**（deterministic） | 用本地模型 + 固定 seed + 固定 batch/内核 + 固定精度；或对固定输入缓存结果；闭源 API 很难承诺 |

**总结一句**：temperature=0 给你的是「贪心」，不是「确定性」；想要线上行为稳定，靠的是「低温度 + 结构化校验 + 重试」，而不是把 temperature 当锁。

![temperature=0 为什么还会不同：6 个工程原因与稳定/可复现的区别](/images/llm-decoding-temp0.png)

---

## 九、参数怎么选：一张生产场景速查表

| 场景 | temperature | top_p | top_k | 备注 |
|---|---|---|---|---|
| 代码生成 / SQL | 0 ~ 0.2 | 0.1 ~ 0.5（或默认） | 关闭 | 要稳定；配合编译/单测验证 |
| 结构化抽取 / JSON | 0 ~ 0.1 | 0.1 ~ 0.3 | 关闭 | 用 JSON Schema / function calling，必填校验 |
| RAG 严格问答 | 0 ~ 0.3 | 0.5 ~ 0.8 | 关闭 | 要求有引用、别自由发挥 |
| 客服 / 摘要 / 润色 | 0.2 ~ 0.5 | 0.8 ~ 0.9 | 关闭 | 稳定与自然各要一点 |
| 通用对话 / 助手 | 0.5 ~ 0.7 | 0.9 | 默认 | 大多数通用场景的默认 |
| 文案 / 创意 / 起名 | 0.8 ~ 1.0 | 0.9 ~ 0.95 | 关闭 | 有时可到 1.1，但注意胡编 |
| 头脑风暴 / 发散 | 0.9 ~ 1.2 | 0.95 | 关闭 | 生成多个候选后人工筛 |
| 翻译 | 0 ~ 0.3（或 Beam） | 默认 | 默认 | 有标准答案倾向，低温度/beam |
| 需要严格可复现的评估 | 0 | 1.0 | 关闭 | 固定模型版本/seed/引擎，断言结构不逐字比 |

**调参顺序建议**：

1. 先固定 `top_p=0.9`（大多数场景），只调 temperature；
2. 如果任务需要「绝对稳定」，温度降到 0~0.2；
3. 如果出现大量重复/复读，加 `presence_penalty`/`frequency_penalty`，别乱动 temperature；
4. 如果输出总是太长/太短，调 `max_tokens`，不要用温度硬压；
5. 如果要做「多候选择优」，用 `n=3~5` 采样 + 规则/小模型打分，而不是调高温度后只取一个。

![场景化参数速查表](/images/llm-decoding-scenarios.png)

### 9.1 一个真实场景：为什么 temperature=0 的 RAG 还是会答错？

有同学问：「我把 temperature 设成 0 了，RAG 答出来的数字还是和文档对不上，这不是玄学吗？」

按前面的框架拆，通常会落在四类原因里，跟温度关系不大：

1. **检索阶段就把错的 chunk 捞回来了**（召回错误）。温度再低也只是「稳定地基于错材料回答」。
2. **chunk 顺序不稳定**。召回顺序一变，前缀就变，模型注意力分配和答案都会变；这也解释了同一问题两次答案细节不同。
3. **上下文里没有明确数字，模型在「补全」**。模型不是数据库，低温度并不阻止它猜测；需要约束输出「根据以下材料回答，材料没有就说没有」。
4. **max_tokens 截断或输出解析失败**。流式返回被中途截断，JSON 不合法，看起来像「答错」。

所以顺序应该是：**先修检索与 prompt，再用低温度 + 结构化校验，最后才考虑调参数**。温度不是万能的稳定器。

### 9.2 解码参数和 Prompt 的关系

解码参数不是孤立的，它和 prompt 里的指令会相互放大：

- Prompt 写「给出尽可能多的例子」+ 高温 → 容易发散跑题；这种 prompt 应该配中等温度 + 明确「列 3~5 个，每个一句话」；
- Prompt 写「只输出 JSON，不要解释」+ 高温 → 更容易出现 JSON 前后废话；应换 schema/function calling；
- Prompt 写「一步一步推理」+ 高温 → 推理链更容易跳步、出错；数学/逻辑任务建议 T≤0.3 或 self-consistency；
- Prompt 里塞了大量 few-shot + 低温度 → 模型容易照抄示例句式；要更多样就升 T 或加「不要重复示例措辞」。

一句话：**参数决定「从分布里怎么选」，Prompt 决定「分布长什么样」**。只调参数不改 prompt，往往事倍功半。

---

## 十、把采样写成代码：40 行看清每个参数的作用

参数看再多，不如自己实现一遍。下面是从 logits 到下一个 token 的完整采样流程，删掉了工程细节，但核心逻辑与主流框架一致：

```python
import math, random

def softmax_with_T(logits, T):
    if T <= 0:                       # T=0：退化为 greedy
        i = max(range(len(logits)), key=lambda j: logits[j])
        probs = [0.0] * len(logits)
        probs[i] = 1.0
        return probs
    m = max(logits)                  # 减最大值防溢出
    exps = [math.exp((z - m) / T) for z in logits]
    s = sum(exps)
    return [e / s for e in exps]

def top_k_filter(probs, k):
    if k <= 0:
        return probs
    keep = set(sorted(range(len(probs)), key=lambda i: -probs[i])[:k])
    return [p if i in keep else 0.0 for i, p in enumerate(probs)]

def top_p_filter(probs, p):
    if p >= 1.0:
        return probs
    order = sorted(range(len(probs)), key=lambda i: -probs[i])
    out = [0.0] * len(probs)
    cum = 0.0
    for i in order:
        out[i] = probs[i]
        cum += probs[i]
        if cum >= p:                 # 刚好越过阈值就停
            break
    return out

def sample(probs):
    r = random.random()
    acc = 0.0
    for i, p in enumerate(probs):
        acc += p
        if r <= acc:
            return i
    return len(probs) - 1           # 浮点误差兜底

def next_token(logits, temperature=0.7, top_k=0, top_p=0.9):
    probs = softmax_with_T(logits, temperature)
    probs = top_k_filter(probs, top_k)
    probs = top_p_filter(probs, top_p)
    return sample(probs)
```

把这 40 行读一遍，前面几个结论就都落地了：

1. **Temperature 在 softmax 里**，只影响 `exp((z-m)/T)`，所以它改变的是概率的「尖锐程度」；
2. **Top-k 是硬截断**，保留前 k 个；**Top-p 是累积截断**，排序累加到达阈值就停；
3. **Top-k 和 Top-p 都会把非法 token 概率置 0**，但采样前一般会再归一化（这里 `sample` 按累加和判断，等价于归一化后采样）；
4. **T=0 是一个特判**：很多实现不真的除零，而是直接走 argmax；这也解释了「temperature=0 时 top_p 实际上不起作用」，因为分布已经变成 one-hot。

### 10.1 框架里的参数对照

**HuggingFace `transformers.generate`**：

| 参数 | 作用 |
|---|---|
| `do_sample=False` | 默认贪心；配合 `num_beams>1` 变 Beam Search |
| `temperature` | 仅 `do_sample=True` 生效；`temperature=0` 会报错或告警，需要改 `do_sample=False` |
| `top_k` / `top_p` | 采样截断；默认 `top_k=50`、`top_p=1.0` |
| `num_beams` | Beam 宽度；同时 `num_return_sequences` 控制返回几条 |
| `repetition_penalty` | 乘性惩罚已出现 token，>1 抑制重复 |
| `no_repeat_ngram_size` | 禁止重复 n-gram（如 3） |
| `length_penalty` | Beam 的长度归一化，>1 偏好长句 |
| `early_stopping` | Beam 提前停止 |
| `seed` + `torch.manual_seed` | 尽量可复现（不能跨硬件保证） |

**OpenAI 兼容接口**：

| 参数 | 口径 |
|---|---|
| `temperature` | 0~2，默认 1；官方建议「temperature 和 top_p 二选一调整」 |
| `top_p` | 默认 1；`top_p=0.1` 表示只看前 10% 概率质量 |
| `n` | 一次生成多个候选，用于 best-of-n |
| `presence_penalty` / `frequency_penalty` | 抑制已出现词（-2~2） |
| `seed` | 尽力而为的可复现，不保证跨版本/跨集群 |
| `max_tokens` / `stop` | 长度与停止词 |

**Anthropic Claude**：`temperature` 0~1、`top_p`、`top_k`，官方同样建议 temperature 和 top_p 不要同时改。

**Google Gemini**：`temperature`、`topP`、`topK`、`candidateCount`。

> 面试时如果被问「temperature=0 为什么还设置了 top_p」，可以答：在 T=0 走 argmax 时 top_p 不起作用；设置它只是因为有些框架/网关统一模板，或者为了「从 0 升到 0.2 时」还能用同一套候选截断。

### 10.2 受限解码：把「必须输出 JSON」从祈祷变成约束

在采样时，可以先把不合法的 token 概率置 0，再在合法集合里采样——这就是**受限解码 / 结构化输出**（Guided Decoding）。

- 常见的做法：JSON Schema / function calling（OpenAI、Claude、Gemini 都支持）；
- 本地框架：vLLM 的 `guided_json`、llama.cpp 的 GBNF 语法、Outlines 等；
- 效果：模型不可能输出不合法 JSON，格式稳定率接近 100%；
- 代价：约束会改变候选范围，可能影响内容质量；复杂 grammar 会增加一点解码延迟。

**最佳组合**：`temperature=0~0.2` + JSON Schema/函数调用 + 业务校验（字段值是否合理）+ 失败重试。这比「只把 temperature 设 0，然后在 prompt 里写必须输出 JSON」可靠一个量级。

---

## 十一、更多采样方法：从 Min-p 到 Best-of-N

真正做业务时，除了五大基础方法，还会遇到下面这些。面试能报出几个，会显得你确实在上过线。

| 方法 | 核心思路 | 适合 | 注意 |
|---|---|---|---|
| Min-p Sampling | 以最高概率 token 为基准，按比例设阈值（如 `p_min=0.1`，保留概率 ≥ 0.1×max_p） | 创意文案、需要高温又不想出怪话 | 高温下比 top-p 更稳，近几年流行 |
| Typical Sampling | 选「信息量接近条件熵」的 token，惩罚过于平庸或过于离谱的词 | 开放式创作、对话 | 参数不直观，调参成本高 |
| Mirostat v1/v2 | 动态调整候选集合，让输出困惑度维持在目标值 | 长文创作、故事 | 实现复杂，框架支持不统一 |
| Contrastive Search | 在流畅性与多样性间做对比惩罚，避免重复 | 摘要、长文本 | HF 有 `penalty_alpha`、`top_k` |
| Diverse Beam Search | 把 Beam 分组，组间加多样性惩罚 | 多候选摘要、翻译 | 计算量更大 |
| Best-of-N / Self-Consistency | 采样 N 个候选，用规则/奖励模型/投票选最佳 | 数学推理、代码生成 | 用算力换质量，成本上升 N 倍 |
| Repetition / Presence / Frequency Penalty | 对已出现 token 降权或惩罚次数 | 治复读、去口头禅 | 过大导致语句生硬 |
| Length Penalty / No Repeat N-gram | Beam 长度归一化 / 禁重复 n-gram | 摘要、翻译 | 过长/过短时再调 |

几个实操经验：

1. **Min-p 和 Top-p 不要同时开**，都是候选截断思路，叠加后很难解释；
2. **Self-Consistency 适合有唯一答案的任务**（数学、逻辑、代码），成本约 N 倍，只对高价值请求开；
3. **重复惩罚别滥用**：频繁出现的正常术语（比如「向量」「token」）也会被降权，写入 `stop` 或接受轻微重复，比把 `frequency_penalty` 拉到 1.5 更健康；
4. **Beam 不等于更好**：在开放式对话里，Beam 的输出往往「正确但无聊」，很多场景不如多样采样。

---

## 十二、参数调优的工程方法：别凭感觉改

参数表是「先验」，真正上线还要自己测。下面是一套简单可执行的方法。

### 12.1 先定目标，再谈参数

| 目标 | 指标 | 建议参数方向 |
|---|---|---|
| 稳定性 | 结构合法率、重试率、同输入一致率 | T=0~0.2，结构化约束 |
| 质量 | 人工评分 / LLM-as-judge / 规则得分 | 按任务扫 T=0.2~0.9 |
| 多样性 | distinct-1/2、选品重复率 | T↑、top_p=0.95、min-p |
| 成本 | token 用量、TTFT、TPOT | 控 max_tokens、长度惩罚 |

### 12.2 一套 30 分钟的调参流程

1. **固定评测集**：从真实业务里抽 50~100 条请求，按任务分 3 类（提取、问答、创作）；
2. **固定其它变量**：同一模型版本、同一 prompt、同一 max_tokens；
3. **一次只动一个参数**：先固定 `top_p=0.9`，扫 `temperature ∈ {0, 0.2, 0.5, 0.7, 1.0}`；
4. **每条跑 3~5 次**：看「均值」也看「方差」，尤其 T=0 时同输入差异率；
5. **选拐点**：质量开始明显下滑、或方差开始变大的前一个值；
6. **灰度验证**：按请求 ID hash 分流 5%~10% 流量，记录参数版本，观察一周。

### 12.3 失败重试的温度策略

- **抽取/结构类任务**：校验失败 → 先降温到 0 重试一次 → 还失败就换模型/规则兜底；
- **创作类任务**：第一次失败（比如跑题、太短）→ 稍微升温（+0.1~0.2）重试，比原温重试更容易跳出坏样本；
- **不要在重试时同时改多个参数**，否则无法归因。

### 12.4 网关层做参数模板

不要让每个业务线各自写 `temperature=0.7`。在网关层定义：

```json
{
  "extract":    { "temperature": 0.0, "top_p": 0.2, "response_format": "json_schema" },
  "rag_qa":     { "temperature": 0.1, "top_p": 0.6 },
  "chat":       { "temperature": 0.6, "top_p": 0.9 },
  "copywriting":{ "temperature": 0.9, "top_p": 0.95 }
}
```

好处：统一治理、方便灰度、出问题能按模板回滚；埋点里记录「模板名 + 参数快照 + 模型版本」，才好复盘。

### 12.5 常见坑清单

- 给 JSON 抽取任务配了 0.7 的高温，然后怪模型「幻觉」；
- 同时调 `temperature` 和 `top_p`，效果像玄学；
- 只改温度，不看 `presence/frequency_penalty`，复读问题没解决；
- prompt 里写「必须输出 JSON」但不用 schema/function calling；
- 长上下文任务复制短任务参数，忽略长度对概率分布的影响；
- 测试环境固定一个模型版本，线上灰度了新版，结果「temperature=0 不稳定」的黑锅扣在参数上。

---

### 12.6 三个场景的调参复盘

**案例一：合同信息抽取（每天 5 万次）**

- 初始：`temperature=0.7, top_p=0.9`，让模型输出 JSON；结果字段缺失率 6%，偶发多出解释文字。
- 调整：① 换 function calling / JSON Schema；② `temperature=0`、`top_p=0.2`；③ 加业务校验（金额、日期格式）与失败重试一次。
- 结果：结构非法率接近 0，字段缺失降到 1% 以下（剩余的是文档本身缺信息）；重试率 0.8%。**核心收益来自约束层，不是温度。**

**案例二：用户评论摘要（每天 800 次）**

- 初始：`temperature=0.3, top_p=0.9`；摘要偏干、经常复述原文。
- 调整：温度升到 0.5，加 `presence_penalty=0.3`，prompt 增加「用 3 条短句，每条 ≤20 字，不要引用原文」。
- 结果：人工评分提升，摘要重复率下降；注意 presence_penalty 不要超 0.5，否则会把正常关键词压掉。

**案例三：营销文案（每天 300 次，人工选稿）**

- 初始：`temperature=1.0`，一次生成 1 条；一半文案跑题，或过度夸张。
- 调整：`temperature=0.85, top_p=0.95`，`n=3` 一次出 3 条，加 `stop` 防止尾部跑飞；用规则过滤夸张词。
- 结果：人工可用率明显提升，token 成本约 3 倍但依然远低于人工写稿；把「多候选 + 规则过滤」看成另一种解码策略（best-of-n），比盲目拉高温更可控。

---

### 12.7 解码参数的评估：三个指标和一段小脚本

如果不想做复杂的评测平台，至少盯住这三个指标：

1. **合法率**：能通过 JSON/格式校验的请求占比（对抽取、JSON 类必须 ≥99%）；
2. **一致率**：同一输入重复跑 N 次，答案完全相同（或语义相同）的比例——用来量「temperature=0 到底稳不稳」；
3. **人工可用率**：抽 30~50 条人工快速评「可用 / 需改 / 不可用」，判断质量拐点。

一段可以在本地跑的小脚本（思路）：

```python
# 对同一批 prompt 重复采样 N 次，统计一致率与合法率
def evaluate(client, prompts, params, n=5):
    same = legal = 0
    for p in prompts:
        outs = [client.generate(p, **params) for _ in range(n)]
        same += len(set(outs)) == 1
        legal += all(is_valid_json(o) for o in outs)
    return {"consistent": same / len(prompts), "legal": legal / len(prompts)}
```

用法：`evaluate(client, prompts, {"temperature": 0, "top_p": 0.9})`，然后逐步只换一个参数再跑。这样「temperature=0 也不稳定」就能变成可量化的数字，而不是群里吵架。

---

## 十三、把前面几点收成一句话

**解码参数不是「玄学旋钮」，而是三层东西**：

1. **选法层**：Greedy / Beam / Top-k / Top-p —— 决定从分布里怎么选；
2. **形状层**：Temperature / repetition penalty —— 决定分布长什么样；
3. **约束层**：JSON Schema / grammar —— 决定哪些 token 允许被选。

三层分开想，线上问题就好定位：结构错 → 看约束层；答案飘 → 看选法与形状层；复读 → 看惩罚与上下文；不稳定 → 先确认是不是模型版本/路由/batch 变了。

---

## 十四、解码之前：Prefill 和 Decode 两个阶段

聊解码方式，绕不开推理的两个阶段。因为**解码参数作用在 Decode 阶段，而影响首字延迟的是 Prefill**。

### 14.1 Prefill（预填充）

模型一次性接收完整 prompt，对所有输入 token 并行计算，得到每个位置的表示，并构建 KV Cache。

- 特征：计算密集（compute-bound），计算量大，但只执行一次；
- 影响：**TTFT（Time To First Token，首 token 延迟）**；
- 工程含义：RAG 场景输入很长（检索回来的片段全塞进 prompt），Prefill 会被明显拉长，所以要控制检索 chunk 数量、精简 system prompt、尽量用前缀缓存。

### 14.2 Decode（解码）

模型逐 token 生成：每步只算当前这个 token 的 Q/K/V，并读取已有 KV Cache，输出下一个 token 的概率分布，再由上面讲的解码策略选出 token。

- 特征：访存密集（memory-bound），每步计算量小、但要把 KV Cache 读一遍；
- 影响：**TPOT（Time Per Output Token）** 和每秒吞吐；
- 工程含义：长文本生成慢主要慢在这里；batch、KV Cache 管理、continuous batching、投机解码都是围绕 Decode 优化。

> 一个常考的数：**Prefill 决定「第一字多久出来」，Decode 决定「后面每个字多快」**。解码参数（temperature/top_p）只作用于 Decode 每一步的采样，不会加速 Prefill，也不会减少 Decode 步数——减少步数要靠投机解码这类方法。

---

## 十五、投机解码（Speculative Decoding）：小模型先猜，大模型再验

### 15.1 为什么要做

Decode 阶段每一步只生成 1 个 token，但每次都要把大模型的所有参数和 KV Cache 读一遍，**非常吃内存带宽**。串行 N 步就要做 N 次前向。投机解码的思路是：

> 让一个小模型（drafter / 起草者）先快速「草拟」一段，比如 4~8 个 token；再让大模型（target / 目标模型）**一次前向并行验证**这一整段。猜对的部分直接接受，猜错的位置由大模型纠正。

这样，一次大模型前向就可能「批发」接受多个 token，串行步数大幅下降。

### 15.2 为什么「无损」

关键机制是**拒绝采样（rejection sampling）**：

1. 小模型按自己的分布 `q` 依次采样出 γ 个草稿 token；
2. 大模型对整段草稿并行计算它在自己分布 `p` 下的概率；
3. 从左到右逐个比较：以概率 `min(1, p(x)/q(x))` 接受该 token；
4. 第一个被拒绝的位置，按「`p − q` 的正部」重新采样一个新 token；后面的草稿全部丢弃，再继续下一轮。

数学上可以证明：**最终输出序列的分布与直接用大模型自回归采样完全一致**。所以投机解码是「无损加速」，不会改变模型效果，这也是它能上生产的原因。

### 15.3 加速多少，看什么

- **接受率 α**：小模型猜中率越高，一次大模型前向能接受越多 token；
- **草稿长度 γ**：一次草拟几个 token（常见 4~8）；太短收益小，太长被拒绝成本高；
- **大小模型速度比**：小模型必须足够便宜，否则省下的时间被草稿开销吃掉。

理想上限（忽略小模型开销）约 `1 / (1 − α)`；α=0.8 时理论加速 5x，α=0.5 时约 2x。但实际上小模型本身也要花时间，所以工程上常见 1.5x~3x。

### 15.4 和自回归解码的区别

| 维度 | 自回归解码 | 投机解码 |
|---|---|---|
| 生成方式 | 每步生成 1 个 token | 小模型草拟 γ 个，大模型并行验证 |
| 大模型前向次数 | N 个 token 需要 N 次 | 能「批发」接受，减少到约 N/接受数 |
| 输出分布 | 原始分布 | **完全相同（拒绝采样保证）** |
| 额外成本 | 无 | 多部署一个 drafter / 多解码头；额外显存和调度复杂度 |
| 适用场景 | 所有场景 | 长文本、高并发、Decode 占主导的场景 |

### 15.5 变体：不一定要单独的小模型

- **Medusa**：给大模型加多个「预测头」，一次预测未来多个位置的候选，相当于内置草稿；
- **EAGLE**：在特征层做草稿（用隐藏状态预测下一个特征），接受率更高、速度更快；
- **Lookahead Decoding**：用 n-gram 并行化，不依赖额外模型；
- **PagedAttention + continuous batching**：和投机解码互补，前者省显存/提升 batch，后者减少串行步数。

### 15.6 什么时候上生产

**适合**：

- 长文本生成（摘要、报告、长回答）；
- 高并发推理服务，Decode 成本占比高；
- 已有便宜的小模型 / drafter。

**不适合**：

- 短回答（1~2 句），草稿开销比收益大；
- 小模型与目标模型分布差距太大 → 接受率低，反而更慢；
- 显存本来就紧张（多一个模型/头就 OOM）。

**落地注意**：vLLM、TensorRT-LLM 都支持投机解码配置；上线前要测「真实业务文本上的接受率」和 P95 延迟，而不是只看论文数字。

![投机解码：小模型草拟，大模型并行验证，拒绝采样保无损](/images/llm-decoding-speculative.png)

---

## 十六、把概念连起来：一条请求完整走一遍

把一次 API 调用拆开看：

```text
用户输入 prompt
  → 分词
  → Prefill：整段 prompt 并行计算，写 KV Cache   → 决定 TTFT
  → 生成第 1 个 token 的概率分布
  → Decode 循环：
      每一步：模型算出词表分布
            → Temperature 调整分布陡峭度
            → Top-k / Top-p 截断候选
            → 按概率采样（或 Greedy / Beam）
            → 得到 next token，追加 KV Cache
      直到 EOS 或 max_tokens
  → 流式返回
```

这条链路里：

- **temperature / top_p / top_k** 是「怎么选 next token」；
- **Prefill** 决定首字延迟；
- **Decode** 决定吐字速度；
- **投机解码** 减少 Decode 的串行步数；
- **KV Cache / 前缀缓存** 节省重复计算。

这些概念不是并列关系，而是「一条流水线的不同工位」。面试时先画这条链路，再按面试官追问往下展开，比背名词有效得多。

---

## 十七、12 个高频追问与 30 秒答题模板

### 追问 1：大模型常见的解码方式有哪些？

**答**：两条线。确定式：Greedy（每步取概率最高）、Beam Search（保留 top-B 条路径）；随机式：Top-k（前 k 个里采样）、Top-p（累积概率到 p 的最小集合里采样）。Temperature 不是独立算法，只是把分布调陡/调平的参数，通常配合采样使用。

### 追问 2：Greedy 和 Beam 怎么选？

**答**：要稳、要低延迟，用 Greedy（等价 temperature=0），适合代码、JSON、RAG 严格问答；有参考答案倾向且允许更多计算，用 Beam（翻译、摘要）。开放创意不要用 Beam，会变得保守重复。

### 追问 3：Top-k 和 Top-p 的区别？

**答**：Top-k 是固定截断数量，不够自适应；Top-p 是累积概率截断，候选集合随模型确定性自动伸缩。通用对话默认 Top-p=0.9；两者一般只调一个，避免互相牵制。

### 追问 4：Temperature 的公式和作用？

**答**：`p_i = exp(z_i/T) / Σ exp(z_j/T)`。T<1 让分布更陡（更确定），T>1 更平（更多样），T=0 退化为 argmax。它只改变概率悬殊程度，不改变候选集合大小。

### 追问 5：temperature 和 top_p 一起调会怎样？怎么调？

**答**：先调 T 再按 p 截断，两者叠加。建议先固定 top_p=0.9 只调 temperature，或反过来；不要同时动两个参数。

### 追问 6：temperature=0 输出一定相同吗？

**答**：理论上相同（等价 Greedy），工程上不一定。原因：浮点归约顺序、动态 batching 形状变化、不同 GPU/内核/精度/量化、MoE 路由、多集群版本差异、概率并列等。想要稳定就 `temperature≈0 + 结构化校验 + 重试`；想要可复现就固定模型版本/seed/引擎/硬件，测试断言结构而非整段字符串。

### 追问 7：为什么大模型会有重复输出？怎么解决？

**答**：Greedy 局部最优、Beam 保守、训练数据重复、上下文过长导致注意力分散。解决：temperature 略调高、加 presence/frequency penalty、控制 max_tokens、换更强的模型或做后处理去重。

### 追问 8：Top-p 设 0.9 是选 9 个词吗？

**答**：不是。是把词按概率降序累加，直到累计 ≥0.9 的最小集合。集合大小每次都不同：模型越确定集合越小，越犹豫集合越大。

### 追问 9：Prefill 和 Decode 的区别？

**答**：Prefill 并行处理整段 prompt，计算密集，决定 TTFT；Decode 逐 token 生成，访存密集，决定 TPOT。解码参数只作用于 Decode 的采样，加速 Prefill 用前缀缓存，加速 Decode 用 batching/投机解码。

### 追问 10：投机解码是什么？为什么无损？

**答**：小模型先草拟 γ 个 token，大模型一次前向并行验证；接受的部分直接用，第一个拒绝位置按大模型分布重采样并丢弃后续草稿。拒绝采样保证最终分布与自回归一致，所以无损。加速看接受率、草稿长度、大小模型速度比。

### 追问 11：投机解码的收益和局限？

**答**：理想上限约 `1/(1−α)`（α 为接受率），实际受小模型开销影响常见 1.5x~3x。适合长文本、高并发 Decode 场景；短回答可能得不偿失；要多一个模型/头，占显存。变体有 Medusa、EAGLE、Lookahead。

### 追问 12：怎么让线上输出更稳、更可控？

**答**：四层：①参数层——低温/低 p，明确任务类型；②结构层——JSON Schema / function calling / 正则约束，必填校验；③流程层——重试、校验失败回退、规则兜底、缓存；④观测层——记录版本、参数、token 用量、失败率，灰度变更。temperature=0 只是第一层。

### 一道现场手算题：跟着跑一遍 Top-p 与 Temperature

面试官可能会随手写一组概率让你算，按步骤来就不慌：

```text
给定某步词表概率（已排序）：
A=0.45, B=0.25, C=0.12, D=0.07, E=0.05, F=0.04, G=0.02
```

**问 1：top_p=0.9 时，候选集合有哪些？**

累加：0.45 → 0.70 → 0.82 → 0.89 → 0.94 ≥ 0.90，所以候选是 **{A, B, C, D, E}**，共 5 个。候选内再按原概率归一化后采样。

**问 2：top_k=3 时，候选集合？**

直接取前 3 个：**{A, B, C}**。

**问 3：如果 T 从 1 降到 0.5，哪几个词的概率会相对上升？**

T 变小会把概率分布「拉尖」，**A 这类高概率词的占比会上升**，E、F、G 这些尾部会更小；T 趋近 0 时，A 的概率趋近 1，退化成 Greedy。

**问 4：top_p=0.9 和 top_p=1.0 差别大吗？**

取决于尾部质量：若尾部（D~G）总共只有 0.11，p=0.9 和 1.0 只差那几个小概率词；若尾部很长很肥，差别就会被放大。很多「开了 top_p=0.9 还是胡说」的情况，是因为模型分布本身就偏平，或者问题本身在 prompt 里就没有答案。

**问 5：为什么 temperature=0 时 top_p 设多少都一样？**

T=0 走 argmax，分布成了 one-hot，候选集合只有 1 个，p 怎么截都是它。

---

## 十八、总结：记住这五句

**第一句**：解码 = 每一步从词表分布里选 token。Greedy/Beam 确定式，Top-k/Top-p 随机式，Temperature 是旋钮不是算法。

**第二句**：Temperature 调分布陡峭度，Top-k 截固定数量，Top-p 截累积概率；调参先固定一个再调另一个。

**第三句**：temperature=0 是贪心，不是确定性。工程上会因浮点、batch、精度、MoE、集群版本而不同；线上要的是「低温 + 校验 + 重试」。

**第四句**：Prefill 决定首字延迟，Decode 决定吐字速度；解码参数只作用于 Decode，加速也要分阶段对症。

**第五句**：投机解码 = 小模型先猜、大模型并行验证，拒绝采样保证无损，收益看接受率与业务文本匹配度。

### 关键速记表

| 项目 | 口径 / 公式 | 结论 |
|---|---|---|
| Greedy | 每步 argmax | 等价 T=0，最稳最快 |
| Beam Search | 保留 top-B 路径 | 翻译/摘要，B 倍开销 |
| Top-k | 前 k 个候选采样 | k 固定、不自适应 |
| Top-p | 累积到 p 的最小集合 | 自适应，默认 0.9 |
| Temperature | `p_i = exp(z_i/T)/Σexp(z_j/T)` | <1 更稳、>1 更多样 |
| T=0 为什么不稳 | 浮点归约 / batch / 精度 / MoE / 版本 | 数学确定 ≠ 工程可复现 |
| Prefill | 并行算 prompt，compute-bound | 决定 TTFT |
| Decode | 逐 token，memory-bound | 决定 TPOT |
| 投机解码 | 草拟 γ + 并行验证 + 拒绝采样 | 无损加速，理论上限 `1/(1−α)` |
| 生产参数 | 代码 T=0~0.2；RAG T=0~0.3；文案 T=0.8~1.0 | 先定 top_p 再调 T |

最后留一个可以在评论区讨论的问题：**你线上用的是哪组参数？有没有遇到过 `temperature=0` 但结果飘的坑——最后是怎么定位到是 batch 还是模型版本的？** 欢迎把你的场景写下来，我们一起看看该往哪层调。

完整长文与 6 张原理图在我博客：heo-hao.github.io 搜「大模型解码」。
