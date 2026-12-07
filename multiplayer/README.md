# LuluPet 小群联调服务

Node.js 22 或更新，无第三方依赖。服务同时提供 `../web` 静态页面和 `/api/group` API，不连接原有 Firebase 双人数据。

```sh
cd multiplayer
npm test
node server.mjs
```

打开 `http://127.0.0.1:8765/group.html`。同机三人联调可分别打开 `?profile=alice`、`?profile=bob`、`?profile=carol`；创建人分次生成单人邀请码。房间最多 10 人，身份和水豚外观独立。

```sh
# 局域网：其他设备访问这台电脑的局域网 IP
node server.mjs --host 0.0.0.0 --port 8765 --data ./data
```

默认只监听 `127.0.0.1:8765`，数据默认保存在本目录的 `data/`。使用 `--data` 时路径相对启动命令的工作目录。局域网 HTTP 仅适用于可信网络；要经公网或不可信网络连接，应先配置 HTTPS 反向代理。代理保留原始 Host、转发 Authorization，关闭 `/api/group/events` 缓冲，读取超时大于 30 秒。浏览器页面和 API 使用同一来源，跨来源 API 请求被拒绝。原生客户端可以不发送 Origin。

服务以 `0600` 权限保存 `state.json`，数据目录为 `0700`；每次变更序列化、写入临时文件、fsync 后原子替换，重启恢复身份、消息、已读和邀请状态。只持久化 token/邀请码的 SHA-256 哈希。一个数据目录只能由一个服务进程使用。`Ctrl-C` 正常关闭并释放锁；若异常退出留下无效锁，确认没有服务使用此目录后才删除 `server.lock`。

## 协议

以下路径均在 `/api/group` 下，JSON 请求必须发送 `Content-Type: application/json`。除创建、加入、关联设备外都要求 `Authorization: Bearer <token>`，不接受 URL 中的 token。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| POST `/rooms` | `{roomName,name,character,deviceId}` | `{roomId,memberId,token,deviceId,inviteCode}` |
| POST `/join` | `{inviteCode,name,character,deviceId}` | `{roomId,memberId,token,deviceId}` |
| POST `/invites` | `{}`，仅房主 | `{inviteCode}` |
| POST `/device-invites` | `{}` | `{deviceCode}` |
| POST `/attach` | `{deviceCode,deviceId}` | 同一成员的新设备 session |
| GET `/state` | 无 | `{roomId,roomName,selfId,members,messages,seq}` |
| GET `/events` | 无；浏览器用 fetch stream | SSE `state` 全量快照；`revoked` 后关闭 |
| POST `/messages` | `{clientId,to,kind,text}` | `{message}` |
| POST `/read` | `{messageIds}` | `{read}` |
| POST `/presence` | `{deviceId,active,visible}` | `{ok,serverTime}` |
| POST `/claim` | `{messageId,deviceId,renew?}` | `{claimed}` |
| POST `/members/:id/remove` | `{}`，仅房主 | `{removed:true}` |

`character` 为 `lulu` / `lumei`；`kind` 为 `text` / `poke` / `visit`。成员昵称最多 40 UTF-16 字符单位、房名 60、消息 500。`clientId` 与 `to` 是 UUID，设备 ID 为 1–128 位字母、数字、点、下划线、冒号或短横线。时间是 Unix 毫秒整数，`seq` 按房间单调递增。

消息结构为 `{id,clientId,from,to,kind,text,character,createdAt,seq,readAt}`。服务从 token 确定发送者和外观，不接受客户端冒充发送人。快照只含当前成员发出或收到的消息。相同发送人和 `clientId` 的同内容重试返回 `200` 与同一消息；新消息 `201`；重用 ID 改变内容 `409`。

所有邀请单次有效、10 分钟过期。移除成员后其所有设备 token 失效，已有 SSE 发 `revoked` 并关闭。无效或撤销的会话返回 `401`，普通权限拒绝 `403`，限流 `429`；错误结构为 `{error:{code,message},message}`。

建议客户端每 20 秒及可见性变化时发送 presence，最近发生真实交互时才设 `active:true`；75 秒无心跳的设备离线。接收动画前用本设备 ID 申请 claim，优先选择可见设备，再按最近交互、最近心跳、设备 ID 排序；45 秒内只有第一次申请成功。等待用户点“收到”期间每 10 秒用 `renew:true` 续租：只有未过期租约的原设备、仍被选中且消息未读时才返回 true 并续期 45 秒；续租 false 后应关闭当前动画，不自动标读。已读永久抑制动画，不受租约影响。客户端还须记录已处理消息 ID，避免同设备重复播放；未读消息在 claim 未获准时应稍后重试。

## 原型边界

这是私密小群单进程原型：没有密码登录/账号找回、离线系统推送、群发、贴纸、成员角色管理、公共注册服务或水平扩容。保留 session token 才能继续进入同一身份，关联其他设备使用一次性 device code。消息上限每房 20,000 条，达到上限明确拒绝继续写入，不会静默删历史。每 IP 每 10 分钟最多 20 次创建/加入/关联设备，每会话每分钟最多 60 次发消息和 180 次写入；数据文件存储明文消息，部署机器的管理员可以读取。

HTTP 集成测试覆盖三人同外观身份、私信与 SSE 隔离、跨房间访问、并发发送幂等、重启恢复、邀请过期/单次/容量、撤权关闭已有 SSE、多设备 claim 和已读、输入/Origin/静态路径限制、限流及单写者锁。
