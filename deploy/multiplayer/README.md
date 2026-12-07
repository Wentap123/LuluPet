# 小范围朋友公网试用：systemd + nginx 模板

本目录只提供待填参数的模板，没有安装软件、连接服务器或执行部署。Node 服务继续单实例运行在 `127.0.0.1:8765`，现有 nginx 提供 HTTPS 和同源网页/API。真实 IP、域名、账号、路径、证书和会话凭据都留在部署机器，不写进仓库。

适用环境是已具备 Node.js 22+、systemd 和 nginx 的 Linux。先检查现有监听端口、站点、服务、Node 路径和 Certbot 版本，再合并配置。不要覆盖机器的总 `nginx.conf`，也不要停掉现有网站来为 standalone 证书验证让出端口。未安装或版本不满足时，先确定与现有环境兼容的安装方式；本目录不包含安装命令。

## 参数与文件

所有 `@...@` 都必须在**仓库外的部署副本**中替换；不要用 `envsubst` 直接处理模板，避免误替换 nginx 的 `$http_host`、`$uri` 等变量。路径使用无空白字符的绝对路径。

| 占位符 | 含义 |
|---|---|
| `@SERVICE_USER@` / `@SERVICE_GROUP@` | 已建立的专用非 root 系统账号和组；不授予 sudo、不交互登录 |
| `@APP_DIR@` | 当前发布版本的仓库根目录；须含 `multiplayer/` 和完整 `web/` 静态资源 |
| `@DATA_DIR@` | 独立、持久、由服务账号拥有的目录，权限 `0700`；不得在 `web/` 内 |
| `@NODE_BINARY@` | 经 `node --version` 验证的 Node 22+ 二进制绝对路径 |
| `@PUBLIC_HOST@` | 实际域名或公网 IPv4 地址；不含协议、路径或端口 |
| `@TLS_DEFAULT_SERVER@` | 经检查后填 `default_server` 或空白，见下文 IP 证书说明 |
| `@ACME_WEBROOT@` | nginx 可读、证书工具可写的专用 ACME 验证目录，与应用数据分开 |
| `@TLS_FULLCHAIN@` / `@TLS_PRIVATE_KEY@` | `certbot certificates` 返回的实际证书链和私钥路径 |
| `@NGINX_SNIPPET_DIR@` | 渲染后的 nginx include 文件所在绝对目录 |
| `@NGINX_BINARY@` / `@SYSTEMCTL_BINARY@` | 现有 nginx、systemctl 可执行文件绝对路径 |
| `@NGINX_UNIT@` | 经确认的 nginx systemd unit 名称 |
| `@CERTBOT_BINARY@` / `@CERT_NAME@` | 经验证的 Certbot 可执行路径和本证书的实际 lineage 名称 |
| `@RELOAD_HOOK@` | 渲染后的 `reload-nginx.sh` 绝对路径，root 拥有且可执行 |

`lulupet-group.service.template` 渲染成 `lulupet-group.service`。nginx 四个正式模板分别渲染成 `lulupet-http.conf`、`lulupet-proxy-common.conf`、`lulupet-locations.conf`、`lulupet-site.conf`；HTTP 首次验证模板是临时替代项。已有证书续期任务优先复用，两个 `lulupet-certbot-renew.*` 仅在没有合适任务时启用。

## 运行与权限

应用代码及 `web/` 由部署管理员拥有，服务账号只有读取/执行权限；`@DATA_DIR@` 由服务账号拥有。代码、Node 和数据均放在 `/home`、`/root`、`/run/user` 之外，因为 unit 启用了 `ProtectHome=yes`。代码目录和数据目录分开，升级只替换代码版本。

systemd 以专用用户启动 Node，取消额外 capabilities，并限制写入到数据目录。初始内存预算为 512 MiB、任务数 64，适合少量朋友试用；按实测调整。没有启用会妨碍 V8 JIT 的 `MemoryDenyWriteExecute`。文件权限和服务沙箱依据 [systemd.exec 官方说明](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)。

一个数据目录只运行一个进程，不用 PM2 cluster，不同时手动启动第二份服务。已有 `SIGTERM` 处理会停止连接、等待正在排队的持久化写入、移除锁后退出；unit 留出 60 秒停止时间。状态由 `state.json` 保存，重启不会生成新身份。正常停止用 `systemctl stop lulupet-group.service`，不要直接删除运行中的锁文件。[systemd 停止时序](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#TimeoutStopSec=)

云防火墙/主机防火墙保持应用端口 8765 不对公网开放；公网只需 HTTPS 443 和 webroot 验证使用的 HTTP 80，SSH 保留现有管理策略。

## HTTPS：已有域名或 IP SAN 证书

已有域名/证书时，复用实际证书路径与续期机制，将 `nginx-site.conf` 合并为一个专用站点。模板以整个 origin 为此项目服务，不覆盖共享网站已经使用的 `location /`；如机器已有其他站点，先安排独立域名、合适的监听或明确的路由方案。

没有域名也可以使用 IP SAN 证书。Let’s Encrypt 已公开提供 IPv4/IPv6 证书，IP 证书使用 `shortlived` 配置，有效期 **160 小时**。[Let’s Encrypt 公告](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)

官方要求 Certbot **5.4 或更新**才能用 webroot 为 IP 申请证书。先启用 HTTP bootstrap 中的 ACME location；验证目录可访问后，用下列占位命令先做 staging 试验，随后申请正式证书。staging 证书不受浏览器信任，不应作为正式入口。[Certbot 的 IP 证书说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)

```sh
# 以下命令必须在参数替换、现有 nginx 配置确认后，由部署管理员执行。
# 首次试验使用独立 lineage 名称，避免把 staging 证书放进正式路径。
@CERTBOT_BINARY@ certonly --staging --non-interactive --agree-tos \
  --email @ACME_EMAIL@ --cert-name @CERT_NAME@-staging \
  --preferred-profile shortlived --webroot --webroot-path @ACME_WEBROOT@ \
  --ip-address @PUBLIC_HOST@

@CERTBOT_BINARY@ certonly --non-interactive --agree-tos \
  --email @ACME_EMAIL@ --cert-name @CERT_NAME@ \
  --preferred-profile shortlived --webroot --webroot-path @ACME_WEBROOT@ \
  --ip-address @PUBLIC_HOST@
```

`@ACME_EMAIL@` 是证书账户联系邮箱，也只在部署副本填写。域名证书应使用对应的 `-d` 参数，而不是 `--ip-address`。申请成功后从 `certbot certificates` 读取实际路径，填入正式 HTTPS 模板；不要猜测 lineage 名称。模板不使用 `certbot --nginx` 自动改站点。[nginx HTTPS 配置](https://nginx.org/en/docs/http/configuring_https_servers.html)

IP URL 的 TLS 客户端可能不发送 SNI，所以仅写 `server_name <IP>` 不保证选中 IP 证书。若此机的 443 已有默认站点，先评估其兼容性；确认后把 `@TLS_DEFAULT_SERVER@` 设为 `default_server`，并保证该监听只有一个 default。不能直接给已有监听再加第二个 default。正式启用后验收证书 SAN 包含目标 IP，浏览器和原生客户端均不应要求跳过证书验证。

## 短期证书自动续期

必须验证自动续期和 nginx 重载链路，不能只完成首次申请。优先保留已有 Certbot timer/cron，在本证书的续期配置中登记渲染后的 `reload-nginx.sh` 为 deploy hook。它先 `nginx -t`，成功才 reload。只在成功续期后触发，避免把 `certbot renew` 的退出码 0 误认为一定换了证书。[Certbot renew 与 deploy hook](https://eff-certbot.readthedocs.io/en/stable/using.html#renewing-certificates)

如果没有现成自动续期任务，可使用本目录 oneshot service + timer：每天两次带随机延迟地检查本证书，调用 `renew --cert-name ... --deploy-hook ...`。该证书维护服务需要管理员权限更新私钥；它与非 root 的 LuluPet 应用服务分离。已有任务和备用 timer 二选一，避免重复续期。部署后做 `renew --cert-name @CERT_NAME@ --dry-run --run-deploy-hooks` 验证，并检查 timer 的下次运行时间和 journal 中的失败记录；160 小时证书需及时处理续期失败。

## SSE 与公网访问边界

nginx 保留原始 Host 和 Bearer Authorization，前端网页、`/api/group` 都从同一 HTTPS 来源访问。SSE location 关闭响应缓冲和 gzip，读取空闲超时设为 90 秒；服务每 15 秒发心跳，因此流可以长期保持。`proxy_read_timeout` 针对相邻读取间隔，并非限制整个连接只能持续 90 秒。[nginx 代理模块](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

当前服务的 `/rooms` 没有创建授权、全局房间数量也没有上限，直接把它开放到公网会变成匿名资源入口。模板默认返回 `creation_closed`，仅封闭公网建房；已建房间的邀请加入、关联设备、传话不受影响。服务的同源校验不是访问密码，不能阻挡 curl 等原生请求。

管理员通过 SSH 本地转发访问回环服务，创建首个房间；隧道参数使用真实 SSH 用户和目标，留在个人终端配置中。可在隧道页面创建房间并生成一次性**设备码**，再在公网 HTTPS 页面选择“连接我的设备”绑定同一房主身份。朋友只需在公网入口选择“加入朋友”使用房主生成的邀请码。不要把房主 token 写进 nginx、URL 或仓库。公众创建入口关闭时，网页中的“创建”按钮会明确收到拒绝响应。

反代后服务现有 `req.socket.remoteAddress` 看到的是 `127.0.0.1`，因此服务端的 20 次/10 分钟入口限流及 600 次/分钟总限流由所有用户共享。模板在 nginx 对 join/attach 额外按真实连接地址限流，但没有改变该共享限制。小群正常流量可先验收；如果需要进一步避免匿名请求耗尽共享配额，最小业务修复是显式开启“只信任回环代理”的真实 IP 读取，并让 nginx 覆盖相应头，不能无条件相信任意客户端提供的 X-Forwarded-For。[nginx 请求限流](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html)

本轮模板不修改业务代码。保持公网建房关闭后再按实际需求决定是否增加创建凭据、全局房间/设备上限。不要为了能点“创建”就直接撤掉公网限制。

## 启用验收与回滚

`scripts/check_group_service.mjs https://<地址>` 可做公网只读检查。`--exercise` 会创建测试小院，因此仅对管理侧回环服务运行；公网建房关闭时，它返回 403 是预期行为。公网还需用管理侧生成的测试会话单独验证带 `Origin` 和 `Authorization` 的 SSE、加入与已读链路，不能把只读三项检查当成全部验收。

1. 保存当前 nginx 站点、systemd unit 和应用版本标识；确认模板中的占位符全部替换。先用目标服务器现有的 `systemd-analyze verify` 和 `nginx -t` 检查渲染副本，检查通过后才 daemon-reload/reload。此仓库模板未在目标机执行。
2. 启动 Node 后确认只监听回环 8765；确认 `state.json`/目录的 owner 和 `0600`/`0700` 权限。不要把整个 data 目录给 nginx 或放进公开发布目录。
3. 从公网 HTTPS 加入测试房间，检查 SSE heartbeat、两人私信隔离、三人串门、暂停/已读、多设备去重；确认公网 `/api/group/rooms` 被拒绝。重启应用服务，检查同一会话和历史仍可恢复。
4. 对证书执行 dry-run 和 hook 验证，确认 reload 后网站正常且自动续期任务处于启用状态。验收不应使用 `curl -k` 或浏览器忽略证书警告。
5. 升级前正常停止服务后备份 `@DATA_DIR@/state.json`，保留受限权限；备份留在服务器受控目录。切换到新发布版本时保留同一个数据目录，不重建、不清空。
6. 应用失败时：停止新服务，恢复原 unit/代码路径，daemon-reload 后启动旧服务。若本次未改数据格式，保留现数据，避免丢失升级后消息；确需恢复旧备份时先停机并明确记录会回退哪些数据。
7. nginx 失败时：恢复先前保存的本站配置，`nginx -t` 成功后 reload。只撤销本项目的变更，不删除其他站点、证书或全局 Certbot timer。临时下线此项目可停它的应用 service 并移除其站点引用，保留数据和备份。
