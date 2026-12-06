# 本地读数、供热与结算办理

本机 Node.js 合成台架，无第三方依赖。所有读数和装置都是合成的；软件连接
本地传感器、阀位和两个现场口，用不同层温与订单执行受理、实际取回水、收讫
和更正。

## 运行

```sh
npm test              # 30 项：区间记账、联合方案、结算、端口、Phone 与离线对账
npm run plan          # 按夹具时间线输出两条联合办理路径
npm run report        # 连上台架读回各端口，并附方案摘要
npm run orders -- request 42
npm run orders -- settle
npm run orders -- commitments
npm run orders -- wash
npm run serve         # 启动台架并公布端口
```

`npm run plan` 等命令只读 `fixtures/scenario.json`。`npm run report` 和
`npm run serve` 会真正启动 127.0.0.1 的 line / binary / udp 端口。

## 记账口径

- **层位只用区间**。`lib/model.mjs` 按现场读回的 `range` 和 `volume` 记账，
  没有罐均温、累计热量或区间中点的推导。所有入口承诺用区间下界。
- **回水未到位就按所有走向取小**。回水已受理但 `actualLayer` 为 null 时，
  分别按“进下层”和“进上层”推演；只有两种走向都成立才写进新承诺，可用
  流量回落到临时上限，已读回的流量确证也不能解除这个限制。下层/上层实际
  到位后才按读回更新剩余承诺。
- **旧结算不重写**。已交热段保留交付当时的入口区间；后来一次混合只影响
  当前剩余承诺。`settle()` 的 `witness` 逐笔列出实际入口是否达到温限。
- **两条联合路径都写明阀效和回水层影响**：
  - A 清洗实际走下层：上层不被清洗回路扰动，连续温限保持；代价是下层
    入口品位和流量较小，回水进上层时上层连续养护不能承诺。
  - B 先在上回路交清洗的均匀中温量：触发中低层回流，上层端口按读回降到
    中温区间；养护只办仍有较低品位证据的准备阶段，不把原养护份额继续
    标成高品位。回流补充体积单列 `diverted`，保留来路和末端温度。
- **结算分开成立**。养护的连续温限与累计取热分别判断；清洗按实际交够的
  约定体积结算，不足最小体积只算未办成；保温支路只认一次可独立计价的
  预热，清洗交付量不能顶替。

## 现场口与离线

`lib/field.mjs` 提供 line / binary / udp 三种读法。业务请求带 id；回应丢失
后用同一 id 重发，端口返回保留的 `received`，不会生成第二次动作。设备代次
（boot）变化时读取返回 `gap`，旧代次收讫和旧启动累计不并入新周期。

`lib/desk.mjs` 的 `Phone` 负责受理、重发、更正和对账；物理观测只能来自设备
读出或上报（`take`），业务收讫本身不入账。中心短时离线时各端仍记录本地
用热；回接后用 `reserveNext` 先扣旧承诺未交付的份额，两个窗口不会占用同一份
高品位热。

## 目录

```
lib/    interval / model / claims / settle / ledger / field / desk / bench
tools/  device（台架）、desk（命令行）、plan、report
test/   claims、ledger、field、endtoend、device
```
