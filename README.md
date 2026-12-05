# 微聊 · WeTalk

中文 slogan：简单 易用 安全  
English slogan: Simple, easy and secure

Cloudflare Workers 全栈网页聊天应用。Workers 同源托管网页和 API，D1 保存账号、会话、消息及已读/删除状态，Durable Objects 通过 WebSocket 推送在线消息。

## 本地运行

需要 Node.js/npm。首次运行：

1. `npm install`
2. 将 `.dev.vars.example` 复制为 `.dev.vars`，为 `AUTH_SECRET` 设置随机长字符串。
3. `npm run db:migrate:local`
4. `npm run dev`
5. 打开 Wrangler 显示的本地地址。

本地开发模式的邮箱验证码固定为 `123456`，此模式不会验证邮箱所有权。它只用于本机开发，不应部署到公网。

## 部署到 Cloudflare

1. 创建 Cloudflare D1 数据库：`npx wrangler d1 create weiliaomvp`。
2. 把命令输出的 `database_id` 写入 `wrangler.jsonc`，替换示例 UUID。
3. 为 Cloudflare 账号配置 Cloudflare Email Service 并验证发件域名，更新 `EMAIL_FROM`。
4. 创建图片存储桶：`npx wrangler r2 bucket create wetalk-images`。
5. 设置生产密钥：`npx wrangler secret put AUTH_SECRET`，输入至少 32 个随机字符。
6. 应用远端迁移：`npm run db:migrate:remote`。
7. 部署：`npm run deploy`。

生产模式生成随机验证码并通过 Email Service 发送。Cloudflare 免费计划目前只能发送到账号中已验证的收件地址；要给任意用户邮箱发送注册验证码，需要付费计划或替换为支持任意收件人的邮件服务。验证码有效 10 分钟，60 秒可重新发送一次，最多尝试 5 次。

## 功能

- 邮箱验证码注册和登录；生产环境发真实邮件，本地固定 `123456`
- 注册时设置密码；支持密码登录、登录后修改密码、邮箱验证码找回密码；旧账号可验证码登录后首次设置密码
- 可修改昵称、用户 ID 和头像；头像会压缩后保存
- 可为联系人设置仅自己可见的备注
- 公开用户 ID 可修改且全局不重复；数据库内部用户 ID 保持稳定
- 通过用户 ID 发起一对一聊天
- D1 持久化消息；个人通知 WebSocket 会自动显示新会话、刷新未读数并提醒新消息；离线后从数据库恢复历史
- 支持压缩后的图片消息；图片存储在私有 R2 Bucket，通过会话成员鉴权读取
- 阅读会话时更新已读回执
- 删除消息：仅对自己隐藏，或由发送者对双方删除并显示删除提示
- 隐藏会话只影响当前用户；收到对方下一条新消息时自动恢复会话并提示未读
- RLS 由 Worker API 的会话成员校验代替；客户端不直接访问 D1

## 架构说明

- `public/`：网页静态资源
- `src/worker.js`：认证、授权、消息 API、WebSocket 协调
- `migrations/`：D1 schema
- `wrangler.jsonc`：Workers、D1、Durable Objects 和邮件绑定配置
- 图片保存在私有 R2 Bucket；部署前需创建 `wetalk-images` 存储桶

所有真实数据操作都由 Worker 校验当前登录用户和会话成员身份。验证码使用 HttpOnly 签名会话 Cookie；不要把 `AUTH_SECRET` 提交到代码仓库。



