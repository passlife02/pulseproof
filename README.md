# PULSEPROOF · 脉证

**把每一拍，验到明白。**

> 硬件时序语义 × 可追溯的软件测试 × 可读的 Canvas 信号仪表

[在线验收](https://passlife02.github.io/pulseproof/) · [融合手记](FUSION.md) · [MIT License](LICENSE)

![PULSEPROOF 首页：纸张色证据台与深色 UART 波形板](docs/screenshots/desktop-hero.png)

PULSEPROOF 是一台放进单个 HTML 的**数字协议证据台**。输入两个字节，选好 UART 或 SPI 的协议参数，它会按真实位时钟逐位编码，画出一条与时序一致的波形，再让解码器只从这条波形采回数据，用 **UART 10 组 / SPI 9 组断言（单次运行可多达 1,600 项检查）**回答三个问题：原始激励是什么？波形实际写进了哪些 0 和 1？一旦某一拍坏了，是哪组断言、哪个采样时刻、预期与实测差在哪？

它把三件通常分开的事揉成同一条证据链：**硬件的电平/边沿语义 → 测试的独立预期与失败定位 → 前端让时序可读、可探、可操作**。没有前端假数据，也没有为了演示而写死的“全部通过”。

## 立刻验收

- **在线使用**：[passlife02.github.io/pulseproof](https://passlife02.github.io/pulseproof/)
- **离线使用**：下载仓库后直接双击 `index.html`。页面、引擎、脚本、图标和样式全部内联，不访问 CDN、字体、统计或任何外部 API。
- **一次完整演示**：
  1. 打开「证据台」，默认激励是 UART `48 69`（ASCII `"Hi"`），8N1、115200 baud，总时长 **225.71 µs**，10 组断言 **300 / 300** 通过。
  2. 把鼠标移到示波器上：黄色游标读取任意采样时刻与 TX 电平；滚轮或 `+ / −` 缩放，按住拖动平移，`匹配全屏` 复位。
  3. 在「故障注入」中选 `翻转数据位 · 第 1 帧`：波形上第 1 帧的 D3 和对应采样点立刻变红，结论变为 **3 组断言未通过 / 297 / 300**，自动跳到首个失败组 U03，显示预期 `1`、实测 `0`、探针时刻 `56.43 µs`。
  4. 切到 SPI：默认 Mode 0、1 MHz、MSB、TX `A5 3C` / RX `5A C3`，四通道时序图共 **21.5 µs**，9 组断言 **1,600 / 1,600** 通过。翻转 MOSI 的 D3 得到 **1,598 / 1,600**；拉死 MISO 或让 CS 不释放，又会出现不同的失败签名。
  5. 点击 `导出 .vcd` 或 `下载报告`：拿到的是本次真实激励生成的波形交换格式与完整 JSON 证据，不是截图或样例文件。

## 它到底是什么

### 1. 真正的协议编码器，而不是波形贴图

- **UART**：支持 5–8 数据位、无/偶/奇校验、1/2 停止位、115200 / 230400 / 460800 / 921600 baud；LSB 先行，起始位 0、停止位 1、空闲高。每个位宽按 `round(1e9 / baud)` 取整数纳秒，使导出的 VCD 时间戳保持整数且自洽。
- **SPI**：支持 Mode 0–3（CPOL/CPHA）、250 kHz–2 MHz、MSB/LSB 先行；四路真实波形 `CS / SCLK / MOSI / MISO`，每字节 8 个采样沿，帧边界与模式边沿语义明确。
- **同源**：Canvas 上画的折线、游标查到的电平、断言使用的采样时刻、`.vcd` 中的跳变数组与 JSON 报告全部来自同一个 `PulseProof` 引擎的编码结果和事件表。

### 2. 让失败自己说出位置

断言不是随意“造绿”。例如：

- U01 检查激励前、帧尾和结束后的空闲电平；U02 检查起始位下降沿与低电平；U03 在数据位中点逐位采样并重建字节；U05/U06 检查停止位与帧间恢复；U09 将 **全部 256 个字节值**编码再解码做往返；U10 扫过八个波特率档位做往返。
- SPI 断言组覆盖片选建立/释放与帧间释放、SCLK 空闲极性与边沿数、MOSI 每一位位序、MISO 同步回读、逐字节往返、Mode 0–3、两种位序、四档时钟以及不等长/正常映射等属性；默认一次运行包含 **1,600** 项具体检查。
- 每条检查都带 **预期值、实测值、探针时间、通道、所属组与波形边沿引用**。失败的组排在最前，失败检查置顶；「在波形上定位」把共享游标钉在出问题的那一拍上。顶部“引擎耗时”是本次同步计算和断言的真实 `performance.now()` 测量值，不是预设装饰数。

### 3. 故障注入改的是激励，预期不会跟着改

这是受变异测试启发的交互：选一个故障，引擎先在真实位流上改变一位或改变一根线，再由**同一套独立断言**验收，因此你看到的是断言抓到了什么，而不是我们替它把预期改成失败。

| 模式 | 注入方式 | 浏览器验收实测（默认载荷） | 首要根因 |
| --- | --- | --- | --- |
| UART | 翻转第 1 帧数据位 D3 | 297 / 300，7 / 10 组通过；U03、U07、U08 失败 | U03：预期 1，实测 0，56.43 µs |
| UART + 偶校验 | 翻转校验位 | 297 / 300，7 / 10 组通过；U04、U07、U08 失败 | U04：偶校验不符 |
| SPI | 翻转 MOSI 第 1 字节 D3 | 1,598 / 1,600，7 / 9 组通过 | S04：MOSI 建立/采样值偏离 |
| SPI | MISO 恒低 | 1,590 / 1,600，7 / 9 组通过 | S05：同步回读 8 位全错 |
| SPI | CS 结束后不释放 | 1,597 / 1,600，7 / 9 组通过 | S01：片选尾部未回到空闲 |

去掉故障或修正非法输入，结果会立刻回到通过；非法输入（如 UART `4Z`、SPI 主从长度不等）会给出内联错误，同时**保留上一次有效波形和账本**，不把页面打入空白态。

### 4. 能上手操作的时序仪表

- **单块高 DPI Canvas**：按设备像素比重设 backing store；纸张色界面上的深色示波器，通道配色、帧顶栏、位底栏、故障底纹和读数区分明。
- **桌面交互**：悬停读数、键盘 `←/→/Home/End` 移动游标、`+ / −` 缩放；鼠标拖动平移；滚轮以指针时间为中心缩放；`适配全屏` 恢复全场；扫描波形从起点跑完全程并自动复位状态。
- **移动端**：不是把桌面长表缩放。390px 下首屏、波形、控件、三列融合卡会重排；触控按钮、扫动放大镜和 44px 级点击区可用；画布按真实 CSS 尺寸重绘并保持 0 横向溢出。
- **可访问性**：语义按钮与 `fieldset/label`、实时 `aria-live` 状态播报、`aria-pressed` 扫描状态、可见焦点、失败消息使用文字/图标/颜色三重编码；Canvas 有动态 `aria-label` 概括当前协议、载荷与断言结果。
- **证据出口**：`pulseproof-uart-4869.vcd` 是带 `$timescale 1ns $end`、信号声明与真实跳变的事件流；`pulseproof-uart-4869.report.json` 包含配置、故障、断言明细、波形跳变与解码字节。文件随当前配置和载荷重新命名并生成。

## 实机截图

<p align="center">
  <img src="docs/screenshots/desktop-bench-uart.png" width="49%" alt="证据台：UART 默认激励、表单与真实波形">
  <img src="docs/screenshots/desktop-fault-bench.png" width="49%" alt="注入 D3 翻转后，波形与 D3 采样点变红">
</p>
<p align="center">
  <img src="docs/screenshots/desktop-fault-assert.png" width="49%" alt="失败验收台：297/300，预期 1 实测 0，失败组置顶">
  <img src="docs/screenshots/desktop-fusion.png" width="49%" alt="融合图谱：硬件语义、测试方法、前端仪表三张卡与来源">
</p>
<p align="center">
  <img src="docs/screenshots/mobile-hero.png" width="28%" alt="PULSEPROOF 移动端首屏">
  <img src="docs/screenshots/mobile-scope.png" width="28%" alt="PULSEPROOF 移动端 UART 波形与操作控件">
  <img src="docs/screenshots/mobile-assert.png" width="28%" alt="PULSEPROOF 移动端验收台">
</p>

更多：SPI 波形见 [desktop-spi.png](docs/screenshots/desktop-spi.png)，移动端融合卡见 [mobile-fusion.png](docs/screenshots/mobile-fusion.png)，通过态验收台见 [desktop-assert-pass.png](docs/screenshots/desktop-assert-pass.png)。全部 11 张图都由 `tools/verify_ui.mjs --screenshots` 在一次完整验收中现场拍摄。

## 七个仓库如何交叉融合

本项目从 GitHub 调研了 **7 个真实上游仓库**，横跨三组：硬件/数字电路仿真（[digitaljs](https://github.com/tilk/digitaljs)、[logicemu](https://github.com/lvandeve/logicemu)）、测试方法论（[fast-check](https://github.com/dubzzz/fast-check)、[Playwright](https://github.com/microsoft/playwright)、[StrykerJS](https://github.com/stryker-mutator/stryker-js)）、前端时序仪表（[WaveDrom](https://github.com/wavedrom/wavedrom)、[uPlot](https://github.com/leeoniya/uPlot)）。**只吸收方法与交互范式，所有代码、波形、文案与视觉均为原创；项目零第三方运行时依赖，也没有复制上游源码或素材。**

| 方向 | 从上游吸收的设计问题 | PULSEPROOF 的再实现 |
| --- | --- | --- |
| 硬件语义 | 数字电路/TinyFPGA 式仿真里，信号有时间和边沿，不能只是像素 | 协议编码器输出带纳秒时间的真实边沿；采集点、断言与 VCD 都引用同一事件表 |
| 测试方法 | 性质测试用普遍属性覆盖样例之外的输入；变异/故障检验断言是否真的抓错 | 全 256 字节往返、+5% 采样偏移、SPI 模式矩阵；把故障注入激励端，让独立断言给出失败签名 |
| 可追溯验收 | 浏览器端到端测试保留失败发生时的上下文 | 失败组→失败检查→采样时刻→波形高亮的根因链；真实 Chrome 无头验收并输出报告 |
| 前端仪表 | 时序图的多通道/帧位层次；高性能 Canvas 图表的轻量交互 | 原创 Canvas 分层渲染（帧、位、采样点、故障带），高 DPI、悬停、拖拽、缩放、键盘与触控 |

详细来源、许可证、**采纳了什么 / 没有采纳什么**与可复核的映射见 [FUSION.md](FUSION.md)。

## 运行与验证

只需 Node.js 22+。运行时零依赖；浏览器测试也只用 Node 内置 `WebSocket`/`fetch` 直连本机 Chrome/Edge 的 DevTools Protocol，无需 `npm install`。

```powershell
npm run build            # 把 src/ 的模板、CSS、引擎、UI 内联成根目录 index.html
npm test                 # 22 项 Node 单元测试
npm run test:ui          # 84 项真实 Chrome 验收（自动寻找 Chrome/Edge 或复用调试端口）
npm run test:ui:shots    # 同上，并重拍 docs/screenshots/ 下 11 张图
```

当前实测结果：

- **构建**：`index.html` 单文件，约 183 KB（178.9 KiB）；无外链脚本、字体、样式或图片。
- **引擎单测**：`node --test tests/engine.test.mjs` → **22 / 22 通过**。覆盖解析与规范化、UART 位宽/校验/掩码、5–8 位×校验×停止位和所有波特率的往返、+5% 接收偏移、SPI 四模式/两位序/四频率/多长度、错模式解码不变量、全部 7 种故障签名、JSON 报告、手写 VCD 解析器核对声明/时间戳/跳变和确定性。
- **真实浏览器验收**：`node tools/verify_ui.mjs --screenshots` → **84 / 84 通过**。考核首屏无报错、初始数字与引擎一致、点击断言切换详情、真实鼠标悬停与拖拽、键盘移动/缩放、滚轮缩放、扫描起止、真实 `Blob` 导出内容、UART/SPI 控件矩阵与故障根因、非法输入保留上一有效态、桌面/移动缩放与真实触控、320–1440px 无横向溢出、零外部 HTTP(S) 请求、全流程无未捕获异常或 console error。脚本自动启动的浏览器会在结束时关闭；使用 `--port` 可指定调试端口，`CHROME_PATH` 可指定浏览器位置。

> 说明：上面的“22 / 22”是 `node:test` 的测试用例数，“84 / 84”是浏览器脚本的验收项数；页面内“300 / 300”与“1,600 / 1,600”是产品引擎针对当前激励实时生成的检查数。它们层级不同，不混为一个指标。

### 文件地图

```text
pulseproof/
├─ index.html                  # 生成后的离线交付；直接打开即可
├─ src/
│  ├─ engine.js                # UMD 纯引擎：UART/SPI 编解码、断言、报告、VCD
│  ├─ app.js                   # 交互状态、Canvas 绘制、缩放/平移/扫描、导出、无障碍
│  ├─ styles.css               # 纸张色证据台 + 深色示波器；响应式与动效降级
│  └─ index.template.html      # 语义化页面模板（含原创内联 SVG）
├─ tests/engine.test.mjs       # 22 项引擎与属性往返测试
├─ tools/
│  ├─ build.mjs                # 零依赖内联构建
│  └─ verify_ui.mjs            # 真实 Chrome CDP 验收 + 截图
├─ docs/screenshots/           # 11 张桌面/移动端验收截图
├─ FUSION.md                   # 七仓库调研、吸收与不吸收的边界记录
├─ LICENSE                     # MIT（仅覆盖本项目原创内容）
└─ package.json
```

## 使用边界与已知范围

- PULSEPROOF 是**协议时序教学与测试方法演示**：它实现 UART 的 5–8 数据位与常用 SPI 模式，不是任意比特流的通用逻辑分析仪，也不模拟模拟电气特性（上升/下降时间、噪声、抖动或电压）。
- UART 的 `+5% 接收偏移` 指解码器在该偏移下仍可采回正确数据（八位数据的属性测试覆盖所有档位）；它不等于给波形增加 5% 噪声。
- SPI 的 MOSI 故障按用户文案定位到**物理第 4 个时钟沿对应的 D3**：MSB 先行时索引为 4，LSB 先行时索引为 3；两种位序都有单测。错误的 SPI Mode 解码可以保持结构合法但输出字节不同，单测明确断言这一点，而不是虚构一个不存在的模式错误码。
- VCD 为 1 ns 时间精度，按采样时间生成信号跳变；它用于证据交换与复盘，不承诺与真机示波器采集的亚纳秒模拟沿一致。
- 运行时只有用户主动点击的 GitHub 外链会离开页面；最后一次浏览器验收记录到 **0 个外部 HTTP(S) 请求**。

## 许可

本项目原创代码、文案、图形与界面以 [MIT License](LICENSE) 发布。七个上游项目仅作为设计研究与机制参照：其名称、代码与素材仍归各自作者，许可证和吸收边界见 [FUSION.md](FUSION.md)。
