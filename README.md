# 触觉展台的带载标定与团组入场

两种触觉台使用可更换垫片。标定表示报告载荷下的实测接触面和相邻激励，不同台面上的同一坐标彼此无关。 `site/contract.json` 为场地和设备资料，`site/capture.ndjson` 是现场接线台的合成录入记录。`site/desk-requests.json` 收录现场人员的来件，供选择相同场地的办理对象。资料中的名称、测量值和设备标识均为合成内容。

## 接线台

支持 Node.js 22.14.0 及更新的 22.x，以及 24.x。`npm test` 核对资料编码、报文传输和断开后续发。`npm run feed` 在本机回环地址开启 TCP 接线台，并以 JSON 输出端口。也可以用 `npm run feed -- 9870` 指定端口。接线台通过 TCP 双向交换 UTF-8 NDJSON。连接方发来的每条报文都会显示在接线台输出中。

连接台架后，在台架输入下面的 JSON 行来控制现场信号。

- `{"op":"step","count":1}` 发送指定条数的已录入信号。没有连接时保持原进度。
- `{"op":"frame","frame":{"device":"operator","kind":"probe","data":{}}}` 发送一条新的信号。
- `{"op":"disconnect"}` 断开本轮连接，端口继续监听并保留录入进度。
- `{"op":"quit"}` 结束接线台。

两种送报方式都保留原始业务字段，回包由现场操作人员按设备契约输入。接线台对业务结果不作裁定。

## 报文和现场资料

信号包的 `device` 表示发报来源，`kind` 表示消息类别，`data` 是内容。记录中的 `arrival` 是接线台登记的到达序号。各数据时段使用从现场时基起算的毫秒，时段前闭后开。设备周期、版本和测量范围依消息内容解释。

- `pad`。surface、revision、zones、atMs。revision 是台垫版本，zones 是物理上重新安装的范围。
- `loadSample`。surface、zone、padRevision、profile、contactMm2、loadN、pressureKPa、neighborKPa 和 atMs。neighborKPa 按同一台面区编号，是本区激励对邻区额外增加的负载。未列出的邻区在该次载荷下取 0 至 0.15 kPa。台架各触摸区面积不交叠，需在 adjacent 指明相接，参与同段的各触摸区叠加邻区载荷后仍须符合展项区间。组织操作阶段前，场地原登记的独占工位仍不能交接给其他组。
- `config`。surface、profile、padRevision、rev 和 appliedMs 表示已真正启用的配置。
- `touch`。surface、zones、localTicket、configRev、phase 和 intervalMs，来源于接触端已有历史或现场操作。
- `workHold`。surface、roles、fromMs 与 untilMs。台面为上一组保留、或检修在台面实际工作时，给出已确认的占用窗。

## 多点压力台控制器

`node tools/control-bench.mjs` 用 `site/actuator.json` 开启设备本机 HTTP 端口。可发送 `POST /command`，JSON 字段 `id`、`key`、`expectedBoot` 分别是本次操作编号、设备挡位以及判断依据的当前周期。`GET /state` 可读到 `now`、`boot`、`state` 和 `running`。`GET /events?after=0` 返回指定序号之后的设备事件。

控制回包 202 代表受理，`applied` 表示动作实际到位。能自行退回的操作另有 `restored`。旧周期的请求、同编号的不同操作和设备忙时的新动作返回 409。同一周期中同编号原样重发保留该次已知状态。设备台架输入接受 `clock 毫秒`、`offline`、`online`、`restart` 和 `quit`，断网期间设备仍能完成已受理的动作，重新上电时未结束的操作会中断，初值见设备资料。设备只回复设置是否真实启用。接触范围与材料资格由值班台根据独立带载记录办理。

## 多点台接触记录

`node tools/sample-meter.mjs` 启动独立物理量读取端，用 `site/meter.json` 识别设备。`GET /register` 返回当前启动代次、校准编号和仪表时钟。`GET /blocks?from=1&count=4` 返回按编号排列的原始采样记录，最多 16 条。仪表容量是配置的 `buffers`。请求早于仍保存的最早记录返回 410 并给出首尾编号，当前连接不可用返回 503。原始数据、报警和配置确认来自不同设备，不能凭某一个端的在线状态翻译另一端的结果。

一条二进制记录的头依次用大端无符号整数存放帧体长（2 字节，不含自身）、启动代次（2）、该记录校准编号（2）、该代次编号（4）、块首本地时刻（4）、间隔毫秒（2）、采样通道数（1）、采样点数（1）。每个点是按通道排列的大端有符号 16 位原码。`/blocks` 可能同时返回多个这样的记录。`tick` 按 32 位无符号回绕，不能把回绕前后当成两台仪表。重启从零开始新的时钟与记录号。

台架输入使用 `site/meter-input.ndjson` 的 JSON 行。`sample` 向原始存储加入一段采样，`zero`（带 `calib`）切换之后的数据校准，`skip`（带 `steps`）使仪表跨过观测空白。`offline`、`online`、`restart` 用于现场操作，`quit` 为单独一行。三通道为 p2、p3、p4 的局部压力，单位 0.02 kPa。校准 1 无偏置，校准 2 分别加 2、减 3、加 9 个原码。初锚为 22700 ms ±90 ms。压力不足只证明当时接触不足，不能推断访客没有到场。需要结合触摸端来件所指的配置和区位判断覆盖。

## 体验台的入场终端

`node tools/credential-reader.mjs` 启动名册所列的现场凭据核验台。TCP 连接以每行一个 JSON 送交操作。查询用 `op: state`。写入用 `op: store`，并带凭据编号 `slot`、版本 `version`、终端已知启动周期 `boot`、有效时段 `notBefore`/`expires` 和地点 `location`。设备容量见 `site/reader.json`。

现场使用 `op: scan`、`slot`、`version` 和 `location`，离线也会执行扫描并保留证据。`op: cancel` 连同 `slot`、`version`、`boot` 用于询问撤下，已实际进入可能无法撤下。`op: audit` 加 `after` 返回实际登记、进入和撤下事件。读头只识别实际到过它的凭据。台架使用 `clock 毫秒`、`offline`、`online`、`restart`、`quit` 控制，重启是否保留凭据见设备资料。

## 展项调度服务（`src/`、`bin/`、`scripts/`）

在上述接线台与三台设备台架之上，新增了零依赖的 Node.js 展项调度服务，把“事实辨别 → 体验资格核对 → 排程与窗口 → 凭据/设置实际交付 → 接触段记账 → 再标定/换台/重证/交接”做成一条可每天受理的台账。`npm test` 共 28 个测试（含原有 4 个台架协议测试）全部通过；`npm run demo` 会在进程内启动四个真实台架、走完整叙事并落盘 `out/day-report.json`（40 项断言）。

### 运行

```bash
npm test                 # node --test：全部单元/集成/端到端测试
npm run demo             # 完整联调演练（真实 HTTP/TCP 台架 + 40 项断言 + out/day-report.json）
npm run analyze         # 只做事实辨别与资格核对的中文报告（--json 输出结构化）
npm run plan -- --now 24000   # 枚举两组排程/台面分配与当时实际窗口（--json）
npm run serve -- --port 8787  # 柜台 HTTP API（记录型设备端口；真实设备集成见 demo/集成测试）
node bin/dispatch.mjs analyze --site site
```

HTTP API：`GET /api/health|/api/day|/api/qualification|/api/windows?surface=press&now=24000|/api/credential/:slot`；`POST /api/intake`（受理新组别）、`/api/plan-options`、`/api/commit`（承诺方案，先过资格硬校验）、`/api/credential`（写读头）、`/api/scan`（检票）、`/api/phase`（接触段进度）、`/api/incident`、`/api/switch`（换台与段处置）、`/api/reproof`（单阶段重证）、`/api/handover`（倒班交接包）。

### 模块地图

- `src/meter.mjs`：独立记录器二进制解码（18 字节头 + 按通道 int16）、uint32 回绕展开、`22700ms ±90` 初锚对齐、校准码偏置修正、接触丢失段聚合。
- `src/evidence.mjs`：接线台 17 条报文归类索引；台垫版本→重装区位跟踪；按“邻区来向”计算振子叠加；垫片换版力度迁移；跨源时间线对账。
- `src/qualify.mjs`：体验资格引擎。连通相邻触区、实测接触面积对阶段面积、叠加后压力/负载对展项区间、当前台垫版本下的实测、独立仪表健康门、等效声明+组别接受双闸门、明确触区方案校验。
- `src/schedule.mjs`：台面/共享布置班组（count=1, 5500ms）/已确认 workHold/执行中阶段的资源日历；forward 放置（装载 `loadMs` + 布置 `5500` 并行，体验从 `max(earliest, 装载完成, 布置完成)` 开始）；排列×台面枚举；`actualWindows` 给出柜台当时可见的可安排窗口。
- `src/service.mjs`：`DispatchService` 仅追加台账与状态机（承诺→凭据→交付→检票→分段→事件→换台/重证→交接→新批次）。凭据发出时冻结 `coverageCommitment`，中途再标定只增修订、不改写覆盖；换台时已完成段 `preserved`、被打断段 `redo`、其余 `pending`；交接包按凭据版本解析其所属台面会话。
- `src/devices/control.mjs`：控制端 HTTP 适配器（202/200/409 处理、同编号重发幂等、时钟驱动后以 `applied/restored` 事件确认实际到位）。
- `src/devices/meter-client.mjs`、`reader.mjs`（TCP NDJSON 串行请求）、`feed-client.mjs`：三个真实设备协议客户端。
- `src/devices/farm.mjs`：在进程内启动 `tools/` 四个台架并绑定真实回环端口与时钟/断网控制，供 demo 与集成测试使用。
- `src/pipeline.mjs`、`src/server.mjs`、`bin/dispatch.mjs`、`scripts/demo-day.mjs`：分析管线、柜台 API、CLI 与端到端演练。
- `test/`：`meter-analysis`、`qualification`、`scheduler`、`service-ledger`、`integration-farm`、`demo-e2e` 六组新增测试。

### 从合成资料辨别出的事实（测试锁定）

1. **仪表时间线**：三块记录同属 gen=2；首块块首 tick=4294967190 距 uint32 回绕 106ms，回绕点对齐场地约 `22806ms`，按连续时钟展开后三块块首为 `22700/23200/23600ms`（块间含 offline 与 `skip` 跨过的空白）。校准 1 无偏置；校准 2 的 `p2+2/p3-3/p4+9` 原码（≤0.18 kPa）是**传感偏移**，修正后切换前后基线连续。
2. **局部失接触范围**：仅 `p4` 在 `23600–23800ms` 两个样点跌至近零（原始 −10/−12，校准后约 −0.02/−0.06 kPa），`23800` 起恢复到 4.2–4.8 kPa；`p2/p3` 全程正常 → 单通道、约 200ms、已恢复的局部丢失，不构成整台失效，但 `whole` 段须以当次复测为准。
3. **垫片更换的力度迁移**：`vibe/v2` 台垫 r1→r2（`pad` 仅重装 `["v2"]`，atMs=16000）后，同一 `wood-a` 驱动在 20000ms 实测 `6.2 kPa / 接触 950mm²`，超出 wood 压力上限 5.8 且面积远低于阶段要求；旧组合 `{v1,v2}` 叠加来向后 v2 有效 `6.6 kPa`，整段失格。新设置 `wood-d`（22800ms）使 v2 恢复到 `4.6 kPa / 2310mm²`，可独立承担 edge 段，但不足以单独覆盖 whole(4300)，且尚无控制器 applied 配置。
4. **振子相互影响（按邻区来向叠加）**：press `stone-c` 三通道同次自检，`{p2,p3,p4}` 整段有效压力为 p2=`4.7+1.3(p3→p2)=6.0`、p3=`5.3+0.2(p2)+0.4(p4)=5.9`、p4=`5.2+0.7(p3)=5.9`，均在 stone `[3.4,6.9]`；wood-b `{p3,p4}` 为 p3=4.2、p4=5.1，均在 wood `[1.6,5.8]`。注意 `neighborKPa` 是“本区对邻区的 outgoing”，判定某区有效力度时必须累加**其他区记录中指向本区**的条目，反向相加会误判越界。
5. **接触区与相邻覆盖**：wood whole 需 4300mm²——press `{p3,p4}` 实测 2290+2670=4960 且相邻合格；vibe 旧 `{v1,v2}` 因 v2 新垫片失格，但检修后保留的独立相邻区 `{v1,v3}`（v1=2090、v3=2380，二者在 adjacent 中相接，叠加后 3.7/≤3.65 kPa）合计 4470 仍可承担 wood 全阶段；stone whole 需 6400mm²，唯一合格组合是 `{p2,p3,p4}`（1995+2410+2580=6985，连通链 p2-p3-p4），漏掉任一相邻区或 p4 未恢复都会使 whole 失格；p1 无任何带载实测，不能计入。
6. **排程冲突与窗口**：`vibe` 有已确认 workHold `[21800,51000]`（roles=setup/prior-group），晚于 group-wood 的 `waitThroughMs=49000`，故 wood 在其接受时限内无法使用 vibe（即使 `{v1,v3}` 技术合格）；group-stone 只接受 press 且等效声明仅覆盖 press，其三段总长 21500，最早 28000 开始恰在 49500 结束、距 50000 时限余 500ms（与资料数值刻意对齐）。两组在 24000 决策点的 4 种排列/分配均不能让两组同时完整完成 → 服务按“最紧且无替代的 stone 优先承诺并发出凭据”，wood 走显式排队/暂停/换台路径；`actualWindows` 与 `planOptions.residualWindows` 给出当时真实剩余窗口（vibe 下一窗口起点 51000；执行中的 whole 阶段把 press 下一窗口推到 49500）。
7. **运行期处置**：demo 与集成测试实际验证了——控制端 `stone-c` 命令 202 受理后断网、推进台架时钟，设备仍以完成时刻 26100ms 回报 `applied` 且 `/state=stone-c`；读头在离线时 `scan` 仍返回 `entered` 并可在重连后 `audit` 见证；中途 p4 再标定不改变已冻结覆盖；修复后仅重证 `whole` 一段时，left/right 作为保留段、组从 whole 的 `resumable` 状态继续；换台时 wood 的 vibe `edge` 段跨台保留、`whole` 在 press 以新凭据 v2 重做并再次真实交付 wood-b（applied@81200）；倒班交接包沿 stone 凭据解释 press/stone-c 实际装载与三段覆盖，并据此受理 group-next。

### 设计约定

- 所有业务时刻为场地时基毫秒整数，区间前闭后开；设备台架各自的虚拟时钟/仪表 tick 与场地时基通过锚点和事件时刻对账，不把 arrival 序号当事件时间，也不把一个端的在线状态当作另一个端的结果。
- 资格结论只来自 `site/` 资料与独立记录器实测；设备是否“真正装载某版设置”以控制端 `applied/restored` 事件或接线台 `config` 记录为准，未确认前阶段不得开始。
- 服务不依赖任何第三方包，仅使用 Node 22.14+/24 内置模块；测试用 `node:test`，可直接被 `npm test` 发现。

