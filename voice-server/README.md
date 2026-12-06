# Seeduplex 本机语音桥

这个服务在浏览器插件和火山引擎 Seeduplex 之间转发 Realtime 事件。API Key
只保存在本机，不会发送给浏览器，也不会进入 GitHub。

## 安装

在 Termux 中：

```bash
cd ~/SillyTavern/public/scripts/extensions/third-party/st-wechat-sim/voice-server
python -m pip install -r requirements.txt
cp .env.example .env
```

编辑 `.env`，填写：

```text
VOLC_API_KEY=你的火山引擎 API Key
```

## 启动

```bash
cd ~/SillyTavern/public/scripts/extensions/third-party/st-wechat-sim/voice-server
python seeduplex_bridge.py
```

看到以下地址即表示启动成功：

```text
ws://127.0.0.1:8788/seeduplex
```

手机浏览器和语音桥在同一台设备时，不修改插件默认地址即可。

## 协议

浏览器先发送：

```json
{"type":"bridge.start"}
```

桥连接 Seeduplex 后返回：

```json
{"type":"bridge.ready"}
```

之后浏览器发送标准 `session.create`、`input_audio_buffer.append`、
`response.cancel` 等事件，桥会原样转发。Seeduplex 下行事件也会原样返回。

## 安全

- 默认只监听 `127.0.0.1`
- 不要在公开仓库提交 `.env`
- 不要将端口直接暴露到公网
- 局域网访问时配置 `ALLOWED_ORIGINS`
- 当前个人版桥没有独立的访问令牌，只适合受信任设备
