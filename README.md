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
- `loadSample`。surface、zone、padRevision、profile、contactMm2、loadN、pressureKPa、neighborKPa 和 atMs。neighborKPa 按同一台面区编号，是本区激励对邻区额外增加的负载。未列出的邻区在该次载荷下取 0 至 0.15 kPa。台架各触摸区面积不交叠，需在 adjacent 指明相接，参与同段的各触摸区叠加邻区载荷后仍须符合展项区间。
- `config`。surface、profile、padRevision、rev 和 appliedMs 表示已真正启用的配置。
- `touch`。surface、zones、localTicket、configRev、phase 和 intervalMs，来源于接触端已有历史或现场操作。

