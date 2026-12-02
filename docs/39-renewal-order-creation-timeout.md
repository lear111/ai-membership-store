# T28.1 — 续费订单按需生成与 24 小时超时

- 状态：[PR #62](https://github.com/lear111/ai-membership-store/pull/62) 已完成独立复审并经业主授权合并；内部基础能力已实现，未部署。
- 决策：D113–D116（见 [订单生命周期设计](17-order-creation-and-lifecycle-design.md)）。
- 设计初始基线：`3fe6a36dcc6194cd1d8590ba8c30e80f05dd809b`；实施基线为 PR #61 合并提交 `5933ebdcb263554605fc20e7d1e3d3a6a49d0894`（15 条历史 Migration）。
- 最终审查提交：`f574fb529fa9ed6e247891c02f3e557801aadbb6`；Squash 合并提交：`34bb01927dd04ed07b40603af1832e513945638e`（16 条 Migration）。
- 范围：内部后端基础能力、数据库兼容性审查及隔离验证；不开放真实客户续费交易入口。

## 1. 业务规则

| 决策 | 规则 |
| --- | --- |
| D113 | 订阅到期不自动生成订单；客户确认续费时按需创建可见 `USER / RENEWAL` 订单，明确关联原 `subscriptionId`，不改变订阅权益。 |
| D114 | 同一订阅同时最多一笔未结束的续费订单；待付款、待核实付款、待履约复用；已取消且无待退款义务可重新创建；待退款阻止创建。并发请求由服务端原子控制。 |
| D115 | 自创建起固定 24 小时付款期限；数据库 UTC 时间为准，复用不延长，达到截止时间后待付款/待核实订单自动取消；已确认付款待履约不受付款超时影响。订阅到期与付款截止独立。 |
| D116 | 复用现有订单超时 Worker 和订单历史机制；保留取消订单，不删除；超时取消后新订单有独立期限。不得创建自动续费定时任务。 |

客户未来交互：点击续费 → 核对价格与周期 → 确认后创建（或复用）订单 → 进入现有订单详情。已有有效订单可直接进入原订单。订单已到付款截止但尚未被 Worker 扫描时不得作为有效可付款订单复用；须经现有原子超时规则处理，避免产生两个未结束订单。订阅关联、操作主体与权限均由服务端确认，不按 userId + productId 猜测。

## 2. 实施前数据库兼容性阻塞（历史记录）

以下为立项时的阻塞与批准门禁；第 16 条 Migration 已按获批方案解决 creator CHECK 冲突，实际实现见第 5 节。

现有 Schema 已含 `Order.kind=RENEWAL`、`subscriptionId`、订阅版本、续费价格和账期字段，但历史设计只支持 SYSTEM_RENEWAL 的最终态插入。

- 第十条 Migration 的 `Order_creator_check` 要求 USER/ADMIN 订单只能是 INITIAL/ONE_TIME 且 subscriptionId 为 NULL；因此本阶段拟新增的 USER / RENEWAL / hidden=false / subscriptionId 非 NULL 无法直接写入现有数据库。
- `Order_renewal_snapshot_check` 要求非 SYSTEM_RENEWAL 的专用账期及请求哈希字段为 NULL。现有两条周期唯一索引、续费不可变 Trigger 与 SYSTEM_RENEWAL 最终态规则不能直接用于本次普通待付款续费订单；须明确区分两种模型。
- `timeout.ts`、`cancel.ts` 的普通订单筛选目前限定 INITIAL/ONE_TIME。需要有针对性地扩展并回归；不能直接认为已有 Worker 支持 RENEWAL。支付 claim、付款、退款、编辑及履约仍需后续单独审查，不在本阶段自动放开。
- 现有订阅存在历史 ADMIN/SYSTEM 数据、ORDER 数据、到期终止任务及兼容直接续费接口；允许哪些订阅续费以及到期后是否可恢复尚待确认。不能把现有 ACTIVE/TERMINATED 字段直接当作已批准的新续费资格。

**实施门禁：** Codex 先核查 15 条完整迁移链、最终 CHECK/Trigger/唯一索引、订单历史约束及事务锁顺序，提出最小增量迁移方案（若需则为第 16 条）及隔离测试计划，报告冲突并等待审查授权。不得改写历史 Migration、停用 Trigger、放宽 SYSTEM_RENEWAL 最终态保护、使用虚假来源或以无约束测试库替代真实 MySQL。未解决此阻塞前，不得宣称真实 USER 续费订单创建通过，也不得擅自应用迁移。

## 3. 实现与验收契约

数据库兼容性方案获准后，按单独 PR 实现内部订单创建/复用与超时取消基础。复用已有订单号、整数分、冻结快照、事务、服务端主体、幂等及完整 OrderRevision/OrderEvent；有适用的管理员操作才写 AdminAuditLog。创建初始版本和历史、幂等响应在一个事务中提交；取消依既有规则递增版本一次并写入历史。以同一订阅的事务锁或经审查的数据库约束序列化并发创建；统一锁顺序并覆盖与超时取消的竞态。精确幂等重放保持原响应，不因旧订单随后取消而让同一 Key 创建新订单；新的续费意图使用新 Key。不得记录敏感表单值至额外日志或安全事件摘要。

由于价格来源、周期、续费资格、表单来源及实际到期时间尚未决定，本阶段仅允许内部服务与隔离测试中明确构造的服务端参数验证；不得接受任意客户端价格/周期，不开放真实客户入口、付款或履约。待核实、已付款待履约、待退款等续费状态可使用合法隔离 fixture 验证超时/复用边界，不以 fixture 证明对应业务 API 已实现。

验收至少包括：

1. 按需创建、准确关联目标订阅、拒绝越权、无权益变化。
2. 复用待付款/待核实/待履约订单，阻止待退款期间创建，取消后允许新意图创建。
3. 同一及不同幂等 Key 并发、Key 内容冲突、精确重放、事务失败回滚。
4. 创建后 24 小时精确边界，复用不延长，待核实超时取消，已确认付款待履约不取消；超时扫描与创建竞态、重复 Worker 与多实例安全。
5. 原订阅到期不自动创建订单，订单付款期限独立，取消及创建均不改变订阅权益。
6. 普通 INITIAL/ONE_TIME、历史 SYSTEM_RENEWAL、旧 ADMIN 直接续费、权限和完整历史回归。
7. 若另行批准增量迁移，验证历史 15 条 SQL 校验和不变、真实 MySQL 8.4 全新安装及有数据升级、重复 deploy、CHECK/Trigger/索引与业务行保持完整。

只使用随机隔离 MySQL 实例与合成 fixture；报告实际命令、结果、Commit SHA、改动清单与未覆盖边界。不得连接开发/生产数据库、发布或合并 PR。业主授权后由 ChatGPT 独立审查。

## 4. 后续待决策（不在 T28.1 实现）

- 续费价格来源、商品变更与价格确认保护、零元规则。
- 续费周期及计费锚点、提前续费窗口、已过期/已终止订阅是否可续费。
- 订阅当前 formData 与冻结商品表单如何用于续费，以及是否允许修改。
- 续费付款/退款/取消全流程扩展、人工履约如何更新原订阅与实际到期时间。
- 客户端和管理端续费入口、完整验收、单独获批的生产发布。

本契约不修改 SYSTEM_RENEWAL 历史模型、不替代旧 ADMIN 兼容直接续费接口，不引入自动扣款或到期自动订单。

## 5. T28.1 合并实现及审查记录

### 5.1 数据库与服务

- Migration 16：`20261201000000_customer_renewal_order_creator/migration.sql`，单条 ALTER 替换 `Order_creator_check`，只追加可见 USER/RENEWAL、SUBSCRIPTION 类型、非空 subscriptionId、createdByUserId=userId 且无管理员创建者的组合。历史 15 条 SQL、其他 CHECK、Trigger、外键、索引和历史 SYSTEM_RENEWAL 最终态/不可变保护保留，无数据回填。
- `backend/src/modules/orders/create-renewal.ts` 为内部服务：仅接受 ACTIVE CUSTOMER 的明确目标及可信服务端正整数分报价、结构化正数周期。Serializable 事务依次锁定 User（共享）、Subscription（排他）、Product（共享）与有关 Order（当前读）；验证归属及商品一致性，按未结束订单状态复用或阻止新建。相同幂等键和请求哈希精确重放原响应，冲突拒绝；不同键并发只创建一笔有效订单。创建/复用不改变订阅权益。
- 未归档商品即使未上架也可在内部服务创建；归档禁止新建和补建，已有有效订单可复用。归档导致补建失败时，同一事务的变更回滚，过期旧单仍由正常 Worker 独立处理。
- 价格快照：`Order.priceSnapshotFen = Subscription.priceSnapshotFen`（原订阅创建时配置价），`Order.renewalPriceSnapshotFen = Order.amountFen = trustedTerms.amountFen`（本次可信报价）。首版 Revision 和创建事件保留对应价格值；不等于批准从 Product 或 Subscription 的当前续费价格自动取价。原订阅表单继承、零元及生产报价获取仍未决定。
- 已付款待履约订单必须存在且仅有一笔足额 CONFIRMED PAYMENT，订单与流水实际发生/确认时间完全相同，无其他 PENDING 或 REFUND 流水；共享 `payment-facts.ts` 在持锁事务内以 MySQL UTC 时间验证 `paidAt <= paymentConfirmedAt <= now`，普通履约与续费复用共用该判定。普通履约保持原订单/流水加锁顺序与 INITIAL/ONE_TIME 范围。
- `cancel.ts` / `timeout.ts` 只扩展 SYSTEM 自动超时路径，24 小时按原订单创建时刻计算，待付款/待核实过期取消，已确认付款受保护。新意图遇到尚未被 Worker 扫描的过期订单时，旧单取消、替代订单、Revision、Event 和幂等响应同事务提交；任何一步失败全部回滚。用户和管理员人工取消、续费收款/退款/履约 API 未放开。

### 5.2 验证证据（Codex 本地隔离执行，非本次文档更新重新运行）

| 实际测试版本 | 命令或范围 | 报告结果 |
| --- | --- | --- |
| `5e7e199b3d99b51ebd0567b745d52db56bc55997` | `npm.cmd run test:db -w backend -- --renewal-orders-only --fresh` 与无 `--fresh` 的专门 15→16 升级路径 | 各 8/8；历史迁移校验和、业务记录及其他约束/Trigger/FK/索引保持；重复 deploy 无待执行项 |
| 同上 | `npm.cmd run test:db -w backend -- --models-only --fresh` | 41/41 |
| 同上 | `npm.cmd run test:db -w backend -- --cancellation-only --fresh` | 99/99（含普通订单及历史 ADMIN 直接续费回归） |
| `5ce929751ddc41f1df117f57a53dd24753670ad8` | 续费 fresh 和专门 15→16 升级 | 各 17/17；归档、付款流水七种反例、价格快照已覆盖 |
| 同上 | `npm.cmd run test:db -w backend -- --fulfillment-only --fresh --focused` | 初轮并发出现一次 409，恢复原加锁/查询顺序后 21/21 |
| 最终审查提交 `f574fb529fa9ed6e247891c02f3e557801aadbb6` | `npm.cmd run test:db -w backend -- --renewal-orders-only --fresh` | 18/18；付款确认时间前 1 ms 拒绝且无替代订单/幂等记录，精确到点同键复用 |
| 同上 | `npm.cmd run test:db -w backend -- --fulfillment-only --fresh --focused` | 21/21 |
| 同上 | `npm.cmd test`、typecheck、lint、build、git diff --cached --check | 单元测试 145/145，其余通过 |

隔离数据库均为一次性 MySQL 8.4.11；最终增量未修改 Migration。17/17 的有数据升级证据属于 `5ce9297`，不表述为最终提交重新执行过有数据升级。未访问开发或生产数据库；未发现对应 GitHub CI 运行记录。ChatGPT 核对实际代码、迁移和测试源码，进行了三轮静态独立审查，但没有独立复跑上述测试。最新确认时间边界测试未单独断言付款流水行完全不变；拒绝分支仅读取并回滚，最终审查认为不构成合并阻塞。

审查链：[首轮意见](https://github.com/lear111/ai-membership-store/pull/62#issuecomment-7332940998)、[第一次修复与证据](https://github.com/lear111/ai-membership-store/pull/62#issuecomment-7333150201)、[第二轮意见](https://github.com/lear111/ai-membership-store/pull/62#issuecomment-7333273509)、[最终修复与证据](https://github.com/lear111/ai-membership-store/pull/62#issuecomment-7333833938)、[最终 PASS](https://github.com/lear111/ai-membership-store/pull/62#issuecomment-7335735773)。业主批准后 PR #62 已合并；本记录不授权部署。

### 5.3 下一步和发布边界

下一项仅讨论续费价格来源与确认后的报价冻结，不擅自选择价格策略，也不授权实现 T28.2。第 4 节其余业务规则继续待定。部署验包及备份工具仍以 15 条迁移链校验，通用历史升级夹具仍存在早期 Schema 读取 `Product.coverImageKey` 的问题；专门 15→16 测试通过不能代替完整发布验证。修复这些门禁、验证可恢复备份和兼容版本后，须经单独授权才可向生产应用 Migration 16 或发布运行时。
