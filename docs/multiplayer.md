# LuluPet 小伙伴：Mac 多人原型

这是基于 LuluPet 的独立多人预览版，适合先让 3 位朋友试用；每个小院最多 10 位有效成员。每人有自己的昵称和桌宠，可以选择某一位朋友，发文字、送爱心或去串门。多个成员可以使用同一种宠物，身份依靠独立成员 ID 区分。

多人版使用独立的小群服务和数据协议。原来的单人/双人 App、Firebase 配对、聊天记录及设置继续独立使用，不会迁移到小院，也不会被多人消息触发。

## 先在一台 Mac 上运行

需要 macOS 14 或更新、Swift Command Line Tools，以及 Node.js 22 或更新。服务没有第三方依赖，无需 `npm install`。以下命令从仓库根目录执行。

**1. 启动服务，保持这个终端窗口运行。**

```sh
node multiplayer/server.mjs
```

默认地址是 `http://127.0.0.1:8765`，服务数据保存在 `multiplayer/data/`。正常退出用 `Ctrl-C`；重新启动会恢复已保存的成员、消息和已读状态。

**2. 构建独立 Mac App。**

```sh
scripts/build_group_app.sh
```

默认构建 release，生成：

- `dist/LuluPet Friends.app`，系统显示名为“噜噜小伙伴”。
- `dist/LuluPet Friends.zip`，包含同一个 App。

本地开发可用 `scripts/build_group_app.sh --debug`；已有可执行文件时可用 `LULUPET_BIN=/绝对路径/LuluPet scripts/build_group_app.sh` 跳过编译。脚本只替换多人版自己的产物，不覆盖 `dist/LuluPet.app` 或 `dist/LuluPet.zip`。它使用临时 ad-hoc 签名，附带原项目的 `LICENSE` 和 `NOTICE.md`，没有 Developer ID 公证和自动更新。

**3. 打开 App，创建小院。**

服务地址填 `http://127.0.0.1:8765`；选择“创建小院”，填写昵称、小院名字并选择噜噜或噜妹。完整的 `http://127.0.0.1:8765/api/group` 地址也可以，客户端会统一处理。

创建者点击“＋ 邀请朋友”，复制一次性邀请口令。另一位使用“加入朋友”，填写相同服务地址、自己的昵称和邀请口令。每增加一位朋友，重新生成一个口令；口令有效期 10 分钟，只能使用一次。

## 在一台 Mac 上模拟三位朋友

打包后，可以用三个独立 profile 启动三个实例：

```sh
open -na "$PWD/dist/LuluPet Friends.app" --args --profile a
open -na "$PWD/dist/LuluPet Friends.app" --args --profile b
open -na "$PWD/dist/LuluPet Friends.app" --args --profile c
```

`a` 创建小院，分别生成邀请口令给 `b`、`c` 加入。三个实例可全部选择噜噜，再检查收到的来访是否显示正确昵称。profile 是本机测试身份隔离，不会自动创建成员，也不等同于“连接我的设备”。

不打包时，先执行 `swift build --product LuluPet`，再在三个终端分别运行：

```sh
.build/debug/LuluPet --multiplayer --profile a
.build/debug/LuluPet --multiplayer --profile b
.build/debug/LuluPet --multiplayer --profile c
```

服务还附带用于联调的网页界面：打开 `http://127.0.0.1:8765/group.html?profile=a`，另用 `?profile=b`、`?profile=c` 隔离浏览器内的测试身份。网页 profile 和同名 Mac profile 不会自动关联；要作为同一成员的第二台设备，使用下文的设备口令。

## 与朋友联机

同一局域网内，在提供服务的电脑上运行：

```sh
node multiplayer/server.mjs --host 0.0.0.0 --port 8765
```

所有 Mac 填这台电脑的实际局域网地址，例如 `http://192.168.1.20:8765`，并保证设备同网、服务持续运行、8765 端口可达。`0.0.0.0` 是监听地址，不能填为朋友的连接地址；朋友电脑上的 `127.0.0.1` 也不会指向这台服务电脑。

本轮没有部署远程服务。不同网络的朋友需要一个共同可达的 HTTPS 服务地址；可将此服务放在 HTTPS 反向代理之后。服务端运行与代理要求见 [小群服务说明](../multiplayer/README.md)。不要把“在本机成功运行”当成已经完成公网部署。

## 日常使用

| 操作 | 当前行为 |
|---|---|
| 选择左侧小伙伴 | 打开与该成员的一对一消息记录；界面中只有发送者和收件人可见 |
| 发送文字、送爱心、去串门 | 分别发送 `text`、`poke`、`visit` 事件，只发给选中的成员 |
| 收到来访 | 桌面最多显示一位访客，带发送者昵称；其他未读事件依服务器序号排队 |
| 点击“收到 ✓” | 记录已读并让队列继续；暂时断网时先在本机保留确认，恢复后补写 |
| 暂停来访 | 暂停本设备的访客展示，不丢弃未读消息；恢复后继续申请展示 |
| 关闭主面板 | App 和桌宠继续运行；双击桌宠或从菜单栏 🍊 →“小伙伴…”重开 |
| 退出此设备登录 | 清除本设备保存的登录状态；不等于房主移除成员 |
| 房主右键某位伙伴 →“移出小院…” | 确认后撤销该成员所有设备的访问权限 |

离线发送使用本地耐久 outbox，恢复连接后按原消息 ID 重试，避免生成重复消息。永久失败会显示错误并保留失败记录，不会无限堵住后续收件人。服务端保存消息，因此收件人离线时不必保持 App 打开；重新连接后补收。

## 同一个人的多台设备

在已经登录的设备上点击“连接我的另一台设备”，生成**设备口令**。在新 Mac 的“连接我的设备”页输入相同服务地址和这个口令，或在辅助网页选择对应入口。

| 口令 | 用途 |
|---|---|
| 邀请口令 | 房主邀请另一位朋友，创建新的成员身份 |
| 设备口令 | 给自己的另一台设备连接同一个成员身份 |

两者都单次有效、10 分钟过期。服务根据设备可见性和最近真实交互选择展示设备，并用 45 秒租约防止同一来访同时被多台设备领取。Mac 等待“收到”期间每 10 秒尝试续租；失去租约则关闭当前访客，未读消息保留。普通心跳不会伪造新的用户活动。

目前没有云账号、密码登录或账号找回；可以从仍然登录的设备生成设备口令。所有设备的登录凭据都丢失后，没有恢复原成员身份的自助流程。

## 数据和兼容范围

- Mac 登录凭据保存在系统钥匙串，设置使用独立的 `com.lulupet.multiplayer.<profile>` 域。
- Mac 待发消息保存在 `~/Library/Application Support/LuluPet/Multiplayer/<profile>/<memberId>/outbox.json`；存储内容按服务、房间、成员和设备校验，文件不包含登录 token。
- 服务默认数据目录 `multiplayer/data/` 已被 Git 忽略。也可指定 `--data /绝对路径`；不要提交实际运行数据或设备凭据。
- 消息保存在服务机器的本地数据文件中；应用内的收件权限不等于端到端加密，服务机器管理员可以读取本地消息数据。
- 同一个可执行文件通过 `--multiplayer` 或多人 App 的 Bundle ID `com.lulupet.friends.prototype` 进入独立的 `GroupAppDelegate`，复用原来的桌宠渲染窗口和素材。
- 为兼容 Swift 6.1 工具链及其旧 SDK，`LocationProvider` 对较新的 MapKit API 增加编译条件，旧工具链继续使用已有 `CLGeocoder` 回退。多人版没有新增定位行为。

这个版本没有群聊/群发、共养数值、复杂多人碰撞或多人同时站满桌面，也没有把原版的贴纸、番茄钟、天气等功能全部迁移到小院。**多人新协议不使用原版 Firebase/FCM 手机后台推送**；App 和网页关闭时，不会靠本原型获得系统推送。

服务是单进程、文件存储的小群原型，尚未提供公共运营所需的云账号恢复、管理后台、消息分页和规模化部署。当前服务存在每房消息数量上限，具体限制见 [服务说明](../multiplayer/README.md#原型边界)。

## 验证与开发

从仓库根目录执行：

```sh
swift run LuluCoreTests
swift run LuluGroupTests
node --test multiplayer/server.test.mjs
node --test web/tests/group.test.mjs
```

原逻辑测试需要完整的 `Resources/` 和 `assets/gifs/`。如果测试可执行文件已经编译，可以直接运行 `.build/debug/LuluCoreTests`。

Swift 测试默认运行 37 项本地检查。对独立服务执行真实三人协议验证，可先在另一个终端运行 `node multiplayer/server.mjs --port 8766 --data /绝对路径/测试数据目录`，然后执行：

```sh
LULU_GROUP_TEST_URL=http://127.0.0.1:8766/api/group swift run LuluGroupTests
```

打包后，还可以运行真实 Mac 窗口和桌宠的集成检查。先保持默认 `8765` 服务运行，再执行：

```sh
"dist/LuluPet Friends.app/Contents/MacOS/LuluPet" --profile native-final --group-smoke-test ../native-qa-final
```

测试会新建测试小院，通过实际 `GroupModel` 和 HTTP 服务接入三位成员，运行完自动退出。输出目录包含 `native-test-result.txt` 及本 App 的房间面板、桌宠、来访气泡渲染图；该命令不替换日常使用的 profile。需要其他服务地址时，可设置 `LULU_GROUP_TEST_URL`。

2026-12-07 的最终验证记录：

| 检查 | 已通过 | 覆盖范围 |
|---|---:|---|
| 原逻辑 `LuluCoreTests` | 2,735 / 2,735 | 原单人/双人核心、同步及完整素材检查 |
| 多人 Swift `LuluGroupTests` | 47 / 47 | 37 项本地检查 + 10 项真实服务检查；身份、队列、outbox、活动脉冲、并发排序、幂等、租约、多设备及撤权 |
| Node 服务与多人网页 | 23 / 23 | 服务端 11 项 + 多人网页 12 项；含符号链接发布目录启动、权限隔离、持久化和局域网 HTTP 安全 UUID 回退 |
| 网页完整回归 | 191 / 191 | 包含上述 12 项多人网页检查，以及原版网页逻辑 |
| 最终打包 Mac App | 6 / 6 | 三人接入、实际窗口与素材渲染、同外观发送人排队、明确确认已读、原生发送及私信隔离、撤权清除桌面展示 |

上述检查全部通过；原逻辑测试和最终打包 App 的 6 项检查已在完整素材到位后复跑。它们不替代真实多机网络、休眠恢复和长期运行验证；后续修改请按实际复跑结果更新此记录。

### 部署后的最小验收

把示例地址替换为实际服务的最终 HTTPS 地址，执行：

```sh
node scripts/check_group_service.mjs https://pets.example.com
```

脚本需要 Node.js 22 或更新，无第三方依赖。默认只发送 GET：检查 `group.html` 是多人入口，以及 `/api/group/state`、`/api/group/events` 在没有凭据时返回 401，共 3 项，不会创建小院。服务根地址、反向代理路径前缀和完整 `/api/group` 地址均可作为参数。

需要验证实际写入时，必须显式加上 `--exercise`：

```sh
node scripts/check_group_service.mjs https://pets.example.com --exercise
```

此模式额外新建一个测试小院及三名成员，发送一条私信，核对第三人隔离、已读和移除成员后的撤权，共 7 项检查。**测试小院和消息会保留在服务端**，当前 API 没有删除房间的接口；不要把此模式作为持续轮询。脚本不保存或输出登录令牌、邀请口令及原始响应体。

HTTPS 使用 Node 正常的证书与主机名校验，不跟随重定向，也不提供跳过证书校验的参数；设置了 `NODE_TLS_REJECT_UNAUTHORIZED=0` 时会直接拒绝运行。HTTP 地址可用于本机或可信局域网联调，不能据此认定公网 TLS 已验证。退出码为 `0` 全部通过、`1` 验收失败、`2` 参数或环境不正确。这是部署后的快速检查，不替代上面的完整回归和原生界面验证。

## 素材与分发

代码继续遵循原项目 [LICENSE](../LICENSE)。角色及动画素材的版权和使用范围仍以原 [NOTICE.md](../NOTICE.md) 为准，素材不属于 MIT 授权范围；本原型没有取得新的素材授权。不要把包含这些素材的预览包当作可以商业发行的产品。
