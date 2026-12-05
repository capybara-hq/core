# 1.5a 强制执行切换：执行计划（草案，待协调者确认）

执行计划写好了，请你确认。下面先列需要你拍板的地方，再列 PR 拆分。代码已经读过一遍（基于 origin/main cf260ab6f）。worktree 建在 `.claude/worktrees/feat-enforce-revision-grants`，还没改任何文件。

## 需要你拍板的事（每项都带我的推荐）

**D1. 回滚镜像和计划写的不一致（最重要）**
影子镜像的旧审批路径在启动时直接读 `extension_permission_snapshots`（`host.ts:735` 的 `readSnapshots`，`approvals.ts:253`）。enforcing 迁移把这张表改名并收回 runtime 权限以后，影子镜像会在 kernel 启动时报错。结果是整体拒绝服务（fail closed），做不到计划里写的"grant-aware rollback serves an exact live grant"。
- 推荐 A：发版说明和 PR 正文照实写。迁移之后，仍能服务的最老镜像是 1.5a 本身；影子镜像及更早的镜像都会 fail closed。要越过 1.5a 回滚，只能恢复迁移前的数据库备份并配影子镜像。测试里的"grant-aware rollback 能用 exact live grant"，改为用 1.5a 二进制回到插件旧 revision 来验证。同时我提 PR 修改 plan 和 spec 的这一句。
- B：迁移把旧表名换成一个只读 view，内容由 live grant 加包 manifest 推出来，影子镜像就能继续服务。但更老的影子前镜像读这个 view 也能读到数据，和"pre-shadow 读必须失败"直接冲突，所以不推荐。

**D2. init 拆分**
推荐不拆。预检只检查"当前被旧路径批准、且是 required 的东西"：已安装的 required pin，以及配置声明的扩展，并且它们有旧快照行；这些都必须有 live grant。
- 全新数据库没有快照行，直接放行。
- 升级时只检查当前已安装的 revision，不检查新 pin。新 pin 走 bootstrap 再 approve，没批准的由启动门拒绝，并打印需要执行的命令。
- 预检挂在 kernel 的 `migrateAll` 上，作为 enforcing 迁移文件的前置条件。CLI 的 migrate、e2e 测试夹具、benchmark 都会经过它，CLI 负责打印。

这样 quickstart 的 migrate → bootstrap → approve 顺序不用动。

**D3. 私有端点声明单独发一个 train，并且先发**
推荐单独发，现在就开始。prod 必须先装上声明了 alias 的新 revision 并批准，enforcing 镜像才能上，否则 object-store-s3 会丢存储。这一步要在 P1.4 runbook 里加一步，由你和维护者在 prod 上执行。
- 旧 kernel 很可能拒绝 manifest 里不认识的 `permissions.net`。所以带解析能力的 kernel 必须先于 prod 安装新插件，这和 train 规则一致：pin bump 之后再出 kernel rc。

**D4. alias 名字改由插件 manifest 固定**
`object-store`、`llm-gateway`、`e2b`、`telegram-api`，沿用 upgrade.md 里"建议的 alias"。运营方如果用了别的名字，必须改名才能匹配。
- 我不碰 prod，所以需要你确认 prod 实际用的 alias 名。
- 另外推荐 review 里显示 alias 的 origin，但不计入 reviewHash。否则 quickstart 的预填哈希会依赖各部署自己的配置。

**D5. 和 1.5b 有一处文件冲突**
`client-access.service.ts:225` 也读快照表。旧表改名后，这行必须改。
- 推荐：我在 PR4 里只改这一处查询，改成走统一的读取接口（只改几行）。谁后合并谁 rebase。
- `create-ctx.ts`：enforcing 由 lease owner 的 `enforced` 决定，我预计只需要改第 594 行的一句注释。真要动逻辑会先告诉你。

## PR 拆分

| # | 仓库 | 内容 | 依赖 |
|---|---|---|---|
| PR1 | core | SDK 新字段 `permissions.net.privateEndpoints: [{alias, purpose}]`，包括校验、JSON schema、permission catalog 的 `net.privateEndpoints:<alias>` 键（含风险等级）、review 行（显示 origin、不计入 hash）、kernel 解析并写进 grant key（这一步仍是影子：只记录不拦截），外加 API report 和 sdk、kernel 的 changeset | 无 |
| PR2 | plugins | object-store-s3、各模型 provider（凡是用 `configUrlFetch` 带 platform 参数的都算，我逐个确认）、device-e2b、telegram 声明 alias。bump SDK 后重发 rc。只开 PR 不合并 | SDK rc |
| PR3 | core | bump bootstrap pin（object-store-s3 的声明版本），重新生成 preseed。之后可以出 kernel rc，接着由你们在 prod 上导入新 revision 并批准 | PR2 发布 |
| PR4 | core | 不改行为的重构。目前约 15 处 kernel 代码直接读快照表，把它们收拢到一个"已批准权限"读取接口（这一步仍读旧表）。这些读取点包括 deployed-snapshots、lifecycle-hooks、run-lifecycle-owe、usage-subscribers、platform-inbox、storage、isolated/authorization、admin-view、client-access（D5）、erasure 等 | 无，可以和 PR1 并行 |
| PR5 | core | **enforcing 代码切换**，详见下面列表 | PR4 |
| PR6 | core | **预检和迁移**。`NNNN_enforce_revision_grants.sql`：旧快照行标记为不可用；归档它们的审计记录；表改名；REVOKE runtime 的权限；破坏性语句都写豁免注释。预检按 D2 的规则做。测试在仿 prod 的 schema 上验证四件事：旧读写失败、grant-aware 服务、全新库放行、继承库放行 | PR5 |
| PR7 | core | confirm 缺少按 realm 的确认时整体拒绝（`plugin.full_access_ack_invalid`）；超出 grant 的 scope 扩大被拒（`setScope` 和 1.4a 的 scope 路由），`scope_exceeds_grant` 状态在新增的 org 里不服务 | PR5 |
| PR8 | core | plugin-tools 里两项从 warning 改成 error：缺 purposes、egress。改之前先在 plugins 仓库跑一遍 check，确认没有警告。随后 plugins 仓库 bump plugin-tools（单独开 PR，只开不合并） | PR5 |

PR5 包括：
- 准入改为按 `ExtensionRevisionApprovals` 的决定走；启动门真正拒绝；`tier.ts` 的执行决定真正决定放在哪里运行，没有覆盖的强制键会被拒，supervisor 失败时 fail closed。
- 撤销强制生效：设置 `REVOCATION_ENFORCED`，删除 `enforce` 选项和 `REVOCATION_ENFORCEMENT` 测试接口，接上 `onUnload`/`onRestored`、`afterRevocation`。
- 私有端点 alias 只放行 grant 里持有对应键的插件。
- PR4 的读取接口改为读 grant。
- 删除 `planApprovals`、`isOlder`、快照写入，以及影子日志和接口字段。
- CLI 的 `--review-hash` 改为必填，compose smoke 同步修改；approve 路由不再写旧审批。
- testing helper 改为种 grant（约 31 个测试文件要跟着改）。
- erasure 改读 grant。
- 文档和发版说明：写明"失去隔离后 revision 会卡在待审"，以及回滚的边界（D1）。

**合并顺序约束：** PR5 到 PR8 必须在同一个 kernel rc 里一起发，PR5 和 PR6 之间不能出 rc。PR5 单独上 main 时，main 是绿的（旧表仍在，但已经没人读写），不过安全前提要等 PR6 才完整。prod 只有在 PR3 对应的 revision 批准完、inventory 里没有待审项之后，才能上这个 rc。

每个 PR 都会做到：
- 跑 `pnpm verify --fast` 和改动文件的测试。
- 双副本测试（启动门 fail closed、撤销 5 秒内生效）放进 container 项目，并加入清单。
- 正文写明计划任务、风险和回滚镜像（按 D1 的结论写）。
- 关联 issue，没有就新开一个。
- 不开 draft，不合并。

你确认 D1 到 D5 以后，我先并行做 PR1 和 PR4。

## 追加要求（协调者 2026-12-06，来自 #1517，已合入 main e0b6dada1）

纳入 PR5（删 legacy 路径时一起做）：
- 测试 fixture（`packages/testing/fixtures/extensions/*`、kernel 测试用的假扩展）补全 purposes。
- 不带确认的普通 approve 遇到 blocked 审阅（缺 purposes 等）也拒绝：409 `extension.permission_review_blocked`，不再写 legacy snapshot。
- 删除 `packages/kernel/test/helpers/permissions.ts` 里"无确认批准 blocked fixture"的分支。
- 保持 #1517 的约束：PAT 提交 `fullAccessAcknowledgement` 一律 403 `extension.full_access_ack_token_refused`（`extensions/ack-token.ts`）。改 approve / confirm 路由（PR5、PR7）时不能丢，并补回归测试。

## PR5 拆分（协调者 2026-12-06 批准）：PR5a + PR5b

PR5a（auto revision grants + fixture purposes，不改准入行为）护栏：
1. auto grant 只在非生产环境可达：配置校验拒绝 + grant store record() 在官方镜像或 NODE_ENV=production 时拒绝 source=auto；有测试证明。
2. auto grant 可区分（source/authority=auto），审计和 inventory 如实显示。
3. auto 路径只在 RevisionReviews.autoGrant 一处，不能被非测试入口复用来跳过 fullAccessAcknowledgement。
4. fixture purposes 按真实含义写，不用占位文本。

PR5b 额外清单：
- 预检和启动门遇到生产库（官方镜像或 NODE_ENV=production）里的 auto grant 要报出并拒绝，不当作有效授权。

## 2026-12-06 维护者决定：不做兼容，按里程碑升级（覆盖上面 D1、D2、D3 及 PR3/PR6/PR8 的写法）

prod 只是演示，只在第一阶段强制执行切换完成时升级一次。新的拆分：

| # | 仓库 | 内容 | 状态/依赖 |
|---|---|---|---|
| PR1 | core | SDK 私有端点声明 | #1523 已合入 |
| PR2 | plugins | 10 个插件声明 alias（jina 用 web-gateway），bump SDK rc 后重发 | 等 SDK rc |
| PR5a | core | 测试基础设施：autoApprove 写 auto grant（只在非生产环境）、`withFixturePurposes` helper、`testing-import-in-source` 检查 | 进行中 |
| PR5b | core | 强制执行代码切换：按每个修订版自己的 grant 准入，替换 planApprovals；启动门真正拒绝；tier 按执行决定安排运行位置；撤销强制生效；私有端点 alias 只放行 grant 里有对应 key 的插件；不带确认的普通 approve 遇到 blocked 也拒绝；生产库里的 auto grant 报出并拒绝；seam 改读 grant；CLI 的 --review-hash 必填 | PR5a |
| PR5c（原 PR3） | core | bootstrap pin bump 到 PR2 重发的修订版，重新生成 preseed | PR2 发版 |
| PR6 | core | 迁移直接 DROP 旧审批表和相关列（不归档、不改名、不收权限、没有预检、没有回滚镜像测试）；同一版本删除剩余的旧审批 CLI/路由和早期安装的兼容分支；plugin-tools 的过渡警告改为 error（缺 purposes、egress）；erasure 引用旧表的地方一并删掉 | PR5b |
| PR7 | core | confirm 缺按 realm 的确认整体拒绝；超出 grant 的 scope 扩大被拒 | PR5b |
| #1536 | core | web 审阅页显示 alias 的 origin 和未声明的 alias（另一个子代理在做） | 同一版本 |

PR5b、PR5c、PR6、PR7 和 #1536 都合入后发一个 kernel 版本，中间不发 core rc。发版说明只写"回滚 = 恢复升级前的数据库备份"。升级方式是停机升级：先停掉所有旧副本，再跑 migrate；旧副本读到的表已被删掉。

## PR5b 追加（1.5b #1528 已合入）
- 删除影子开关时，同时删掉 client-access.service.ts、revocation.ts、ui/views.ts 里对 REVOCATION_ENFORCED 和测试 seam 的引用，不留过渡分支。
- RevisionLeases.check 和 ExtensionHost.checkRevisionKey 新增了可选参数 sha256；shell 读取新增了 `killed` 字段。

## 状态（2026-12-06 晚）
- 已合入：#1523（PR1）、#1525（PR4）、#1534、#1552、#1555（PR5c）、plugins#461（PR2，已发布）。
- #1554（PR5a）：复核意见和 CI 失败都已修完并推送（06cf91ed0），等 CI 和自动合并。
- PR5b part 1：子代理因周额度上限停在半路。WIP 在分支 feat/enforce-revision-grants（0e713950d，已推到 origin 备份，没开 PR），基于旧的 PR5a 5ab3e8d03，需要 rebase 到合入后的 #1554。WIP 改了准入（host/approvals/revision-approvals）、seam、CLI、bootstrap-review、web inventory，并给 packages/kernel/test/fixtures/plugins/* 套上 withFixturePurposes；还没跑完测试，typecheck 有 KernelLogger 报错（疑似增量构建产物过期，先试 tsc -b --force）。
- 待办：审 WIP → 补完 part 1 → 开 PR；然后做 part 2、PR6（drop 表清单先发协调者）、PR7、plugins 仓库的 plugin-tools bump。
- PR5b part 1 追加：desireOnGrant 在 install 行锁下判断，只有 install 存在且 enabled 才置 active；没有 install 行时，只有调用方声明是配置声明扩展（bootstrap-review origin=config）才置 active；之后删掉 autoGrant 里那段专门的检查（#1554 复核追问）。
- 协调者确认（2026-12-06）：按上面的方案根治 desireOnGrant；补两个测试：未安装的可选 pin 不建登录；人工确认与卸载并发时登录保持关闭。
- 2026-12-06：PR7（confirm 缺按 realm 的确认整体拒绝；scope 超出 grant 拒绝）改由 Codex 会话"1.5a PR7 confirm/scope refusals"负责，基于 origin/main 独立做，不碰 host.ts、approvals.ts、revision-approvals.ts、revocation-leases.ts、create-ctx.ts；要动 revision-review.ts 先经协调者协调。PR5b 会动 revision-review.ts（去掉 autoGrant 里的登录检查）和 permissions.service.ts（approve 拒绝 blocked），和 PR7 可能重叠，后合的一方 rebase。
- 如果本会话中途停下，PR5b 的后备是 Codex，按本文件和远端分支接手。
- 2026-12-06：PR7 拆成 PR7a（confirm/update 缺确认统一 409：revision-review.ts 的确认校验和 scope 新增 realm 处理、plugin-upgrade.ts、plugin-import.ts；permissions.service.ts 只改注释和 schema 说明）和 PR7b（scope 审阅 + 运行时按 grant 的组织成员资格拒绝服务，enabled.ts）。PR7b 等 PR5b part 1 合入后再做；part 1 完成后要把 enabled.ts 一带的接口形状（approved revision / grant 输入）告诉协调者。
- 2026-12-06：#1554 已合入。PR5b part 1 的 WIP 已 rebase 到 main（9ade02981 之上），typecheck、lint、check 都过；修了 withFixturePurposes 对带 refinement 的对象改用 safeExtend；desireOnGrant 根治完成（5cfa7fce5，含两个测试）。全量集成测试在本地跑，结果写在 /tmp/pr5b-full.log（会被清空，结论会记到这里）。
- PR5b part 1 追加（#1558 复核）：autoGrantRefusal() 生效时（官方镜像或 NODE_ENV=production），auto grant 既不能作为 continuity 的来源（continuityProblem / buildRevisionReview 的 previous），也不算 granted（own 为 auto 时审阅要求人工确认，acknowledge 照常算出；approve 不能返回 kept），否则这个修订永远拿不到人工 grant。要加测试。rebase 时注意 PR7a 新增的 permissions.service.ts prepareTargetReview 和 admin-ops.ts checkTargetConsent。
- 已回协调者 PR7b 的接口对齐：服务中的 revision 走 seam 的 deployedGrant，org 启用走 enabledExtensionsQuery，generation 走 liveGrant 或 ExtensionRevisionGrants.live，named 组织建议 PR7b 在 seam 里加 grantReachesOrg 和 deployedGrantServesOrg。part 1 待办：seam 的 autoGrantsCount 改用 autoGrantRefusal()。

## PR5b part 1 测试迁移（2026-12-06）
第三轮重跑后还剩 63 个文件、175 个用例失败（kernel-integration、container、capybara）。修法模式：
- 共因（已在共享 helper 修掉，提交见分支）：truncateTables 里 TRUNCATE accounts CASCADE 会顺着 grant 表 approved_by / state_changed_by 外键清空 extension_revision_grants，并继续级联清空 extension_installs。helper 现在在同一事务里临时摘掉这两个 ON DELETE SET NULL 外键、置空、TRUNCATE 后原样加回，等价于 DELETE 的语义。测试里不要再改写成 DELETE FROM accounts。
- A：fixture 缺 purposes → 用 withFixturePurposes 包一层（已修 hooks-probe/src、fake-device-access）；
- B：测试关掉了 autoApprove（例如 bootstrap.test.ts 的 boot），以前靠旧路径隐式批准 bootstrap pin → 启动前用 @capybara-hq/testing 的 approveBootstrapReview 批准批次，或传 bootstrap.approvedReviews 预填哈希；与批准无关的测试直接开 autoApprove；
- C：测试断言影子行为（只记日志、照常启动）→ 改为断言强制执行（启动门拒绝并打印命令）；
- D：其他（返回 500、dial-in provider 不可用、等待询问超时等），多半是上面几类的连锁反应，逐个核对。
剩余失败文件：
- packages/kernel/test/automations/network-grants.test.ts
- packages/kernel/test/catalog/revision-review.test.ts
- packages/kernel/test/conversations/project-files-send.test.ts
- packages/kernel/test/device-access/host-services.test.ts
- packages/kernel/test/device-access/service-events.test.ts
- packages/kernel/test/device-access/viewer.dual.test.ts
- packages/kernel/test/devices/access.test.ts
- packages/kernel/test/devices/project-files.http.test.ts
- packages/kernel/test/devices/projects.http.test.ts
- packages/kernel/test/dial-in/auth.test.ts
- packages/kernel/test/dial-in/device-tools.test.ts
- packages/kernel/test/dial-in/gateway.dual.test.ts
- packages/kernel/test/dial-in/gateway.test.ts
- packages/kernel/test/dial-in/provider-routing.test.ts
- packages/kernel/test/dial-in/streams.dual.test.ts
- packages/kernel/test/dial-in/streams.test.ts
- packages/kernel/test/extensions/admin-view.http.test.ts
- packages/kernel/test/extensions/bootstrap-from-builtin.test.ts
- packages/kernel/test/extensions/bootstrap-review.test.ts
- packages/kernel/test/extensions/bootstrap.dual.test.ts
- packages/kernel/test/extensions/bootstrap.test.ts
- packages/kernel/test/extensions/deployment-config.dual.test.ts
- packages/kernel/test/extensions/deployment-config.test.ts
- packages/kernel/test/extensions/grant-epoch-writers.test.ts
- packages/kernel/test/extensions/host.test.ts
- packages/kernel/test/extensions/installs.test.ts
- packages/kernel/test/extensions/lifecycle.dual.test.ts
- packages/kernel/test/extensions/org-bound-calls.http.test.ts
- packages/kernel/test/extensions/org-config-deps.http.test.ts
- packages/kernel/test/extensions/org-config.http.test.ts
- packages/kernel/test/extensions/org-config.test.ts
- packages/kernel/test/extensions/org-overrides.http.test.ts
- packages/kernel/test/extensions/permission-client.test.ts
- packages/kernel/test/extensions/permission-routes.test.ts
- packages/kernel/test/extensions/revocation-enforcing.dual.test.ts
- packages/kernel/test/extensions/revocation.dual.test.ts
- packages/kernel/test/extensions/run-lifecycle-hook.test.ts
- packages/kernel/test/extensions/ui-slots-load.test.ts
- packages/kernel/test/extensions/withdraw-inflight.dual.test.ts
- packages/kernel/test/runtime/permission-activation.test.ts
- packages/kernel/test/runtime/subagents/permissions.test.ts
- packages/kernel/test/runtime/usage-report-outbox.test.ts
- packages/kernel/test/sandbox/approval-only-profiles.dual.test.ts
- packages/kernel/test/sandbox/permission-profiles.dual.test.ts
- packages/kernel/test/sandbox/review-acceptance.test.ts
- packages/kernel/test/sandbox/review-classifier.test.ts
- packages/kernel/test/sandbox/review.dual.test.ts
- packages/kernel/test/tools/network-ask.dual.test.ts
- packages/kernel/test/tools/network-ask.test.ts
- packages/kernel/test/tools/vision-read.test.ts
- packages/kernel/test/tools/web-fetch-extract.test.ts

## 测试迁移分组（协调者 2026-12-06 拆分）

基线：分支 feat/enforce-revision-grants（已 rebase 到含 #1558 的 main）。Codex 从这个分支开子分支：A = feat/enforce-revision-grants-tests-devices，B = feat/enforce-revision-grants-tests-runtime。

规则：只改本组目录下的测试文件，以及测试 helper 里只属于本组的部分。要改产品代码或共享 helper（packages/testing、packages/kernel/test/helpers、kernel 的 fixtures）先 ping 本会话并抄送协调者。每完成一批就推子分支并 ping 本会话，由本会话合进 feat/enforce-revision-grants 并负责全量重跑。

修法模式：
- A 类：fixture 缺 purposes → 用 @capybara-hq/testing/fixture-purposes 的 withFixturePurposes 包住 defineExtension 的输入（packages/kernel/test/fixtures 下的签入 fixture）；pluginTgz 拼的包默认已经带 purposes。
- B 类：测试关掉了 autoApprove，或用了不走 autoApprove 的 bootstrap pin，以前靠旧路径隐式批准 → 启动前用 @capybara-hq/testing 的 approveBootstrapReview 批准批次，或传 bootstrap.approvedReviews；与批准无关的测试直接开 autoApprove（testKernelConfig 和 runConfig 默认就开着）。
- C 类：测试断言影子行为（只记日志、照常启动，或旧快照审批）→ 改为断言强制执行（启动门拒绝并打印命令；approve 遇到 blocked 返回 409；没有 grant 的修订不加载）。
- D 类：连锁反应（provider 不可用、返回 500、等待询问超时、bootstrap pin 没装上）→ 先找到是哪个扩展没加载、为什么（查 extension_revision_grants、extension_installs、extension_replica_status，或调高日志级别），再归到 A–C。不要加重试，也不要加固定 sleep。

### 本会话（extensions + catalog/revision-review）：24 个文件
- packages/kernel/test/admin/m6-segment2.dual.test.ts
- packages/kernel/test/agents/readiness.http.test.ts
- packages/kernel/test/catalog/catalog.test.ts
- packages/kernel/test/catalog/m6-segment3.dual.test.ts
- packages/kernel/test/catalog/plugin-import.test.ts
- packages/kernel/test/catalog/revision-review.test.ts
- packages/kernel/test/client/browser-kill.dual.test.ts
- packages/kernel/test/client/delivery.http.test.ts
- packages/kernel/test/client/reports.http.test.ts
- packages/kernel/test/client/shell.http.test.ts
- packages/kernel/test/db/extension-login-conversion.test.ts
- packages/kernel/test/extensions/admin-view.http.test.ts
- packages/kernel/test/extensions/bootstrap-from-builtin.test.ts
- packages/kernel/test/extensions/bootstrap-review.test.ts
- packages/kernel/test/extensions/bootstrap.dual.test.ts
- packages/kernel/test/extensions/bootstrap.test.ts
- packages/kernel/test/extensions/deployment-config.dual.test.ts
- packages/kernel/test/extensions/deployment-config.test.ts
- packages/kernel/test/extensions/grant-epoch-writers.test.ts
- packages/kernel/test/extensions/host.test.ts
- packages/kernel/test/extensions/installs.test.ts
- packages/kernel/test/extensions/lifecycle.dual.test.ts
- packages/kernel/test/extensions/org-bound-calls.http.test.ts
- packages/kernel/test/extensions/org-config-deps.http.test.ts
- packages/kernel/test/extensions/org-config.http.test.ts
- packages/kernel/test/extensions/org-config.test.ts
- packages/kernel/test/extensions/org-overrides.http.test.ts
- packages/kernel/test/extensions/permission-client.test.ts
- packages/kernel/test/extensions/permission-routes.test.ts
- packages/kernel/test/extensions/revocation-enforcing.dual.test.ts
- packages/kernel/test/extensions/revocation.dual.test.ts
- packages/kernel/test/extensions/run-lifecycle-hook.test.ts
- packages/kernel/test/extensions/ui-slots-load.test.ts
- packages/kernel/test/extensions/withdraw-inflight.dual.test.ts
- packages/kernel/test/identity/login-sources.test.ts
- packages/kernel/test/ui/m4-segment3.dual.test.ts

### Codex A 第二批（2026-12-06 从本会话划出；admin / agents / catalog / client / db / identity / ui）：12 个文件
- packages/kernel/test/admin/m6-segment2.dual.test.ts
- packages/kernel/test/agents/readiness.http.test.ts
- packages/kernel/test/catalog/catalog.test.ts
- packages/kernel/test/catalog/m6-segment3.dual.test.ts
- packages/kernel/test/catalog/plugin-import.test.ts
- packages/kernel/test/client/browser-kill.dual.test.ts
- packages/kernel/test/client/delivery.http.test.ts
- packages/kernel/test/client/reports.http.test.ts
- packages/kernel/test/client/shell.http.test.ts
- packages/kernel/test/db/extension-login-conversion.test.ts
- packages/kernel/test/identity/login-sources.test.ts
- packages/kernel/test/ui/m4-segment3.dual.test.ts

### Codex A（device-access / dial-in / devices / automations）：14 个文件
- packages/kernel/test/automations/network-grants.test.ts
- packages/kernel/test/device-access/host-services.test.ts
- packages/kernel/test/device-access/service-events.test.ts
- packages/kernel/test/device-access/viewer.dual.test.ts
- packages/kernel/test/devices/access.test.ts
- packages/kernel/test/devices/project-files.http.test.ts
- packages/kernel/test/devices/projects.http.test.ts
- packages/kernel/test/dial-in/auth.test.ts
- packages/kernel/test/dial-in/device-tools.test.ts
- packages/kernel/test/dial-in/gateway.dual.test.ts
- packages/kernel/test/dial-in/gateway.test.ts
- packages/kernel/test/dial-in/provider-routing.test.ts
- packages/kernel/test/dial-in/streams.dual.test.ts
- packages/kernel/test/dial-in/streams.test.ts

### Codex B（runtime / sandbox / models / conversations / evals / tools）：13 个文件
- packages/kernel/test/conversations/project-files-send.test.ts
- packages/kernel/test/runtime/permission-activation.test.ts
- packages/kernel/test/runtime/subagents/permissions.test.ts
- packages/kernel/test/runtime/usage-report-outbox.test.ts
- packages/kernel/test/sandbox/approval-only-profiles.dual.test.ts
- packages/kernel/test/sandbox/permission-profiles.dual.test.ts
- packages/kernel/test/sandbox/review-acceptance.test.ts
- packages/kernel/test/sandbox/review-classifier.test.ts
- packages/kernel/test/sandbox/review.dual.test.ts
- packages/kernel/test/tools/network-ask.dual.test.ts
- packages/kernel/test/tools/network-ask.test.ts
- packages/kernel/test/tools/vision-read.test.ts
- packages/kernel/test/tools/web-fetch-extract.test.ts
