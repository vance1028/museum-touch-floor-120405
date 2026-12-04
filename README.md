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

