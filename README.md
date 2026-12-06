# WeChat Sim / 微信模拟器

一个给 SillyTavern 使用的第三方前端扩展。它会在扩展菜单中增加“微信模拟器”入口，并使用当前酒馆角色、模型、预设和近期聊天上下文进行一对一微信式聊天。

## 当前版本

`0.3.0` 加入 Seeduplex 端到端实时语音通话：

- 按角色隔离并保存微信聊天记录
- 读取当前角色卡与近期酒馆主聊天
- 优先使用 SillyTavern 当前模型和 `generateRaw` 生成独立微信回复，旧版本回退到 `generateQuietPrompt`
- 显式传入当前角色卡、用户人设和近期剧情，换角色后不会沿用上一位角色的人设
- 提示词强制纯对话，移除常见旁白、动作和 Markdown
- 支持单条字数、气泡数、上下文条数和保存开关
- 为柏宝书等外部记忆插件提供 `recall` / `remember` 适配点
- 通过本机语音桥连接豆包 Seeduplex
- 麦克风 16 kHz PCM 上行、24 kHz PCM 下行和实时字幕
- 用户开始说话时停止当前角色播报，支持 `response.cancel` 打断
- 通话文字记录写回当前角色的微信聊天

实时语音需要单独启动 `voice-server`；API Key 不进入浏览器或 GitHub。
角色生图尚未接入。

## 安装

把整个 `st-wechat-sim` 文件夹放到：

```text
SillyTavern/public/scripts/extensions/third-party/st-wechat-sim
```

刷新酒馆页面，在扩展菜单启用插件。聊天页左侧工具栏的扩展列表里会出现“微信模拟器”。

发布到 GitHub 后，也可以在 SillyTavern 的扩展安装框中输入仓库地址。仓库根目录必须直接包含 `manifest.json`、`index.js` 和 `style.css`。

当前公开仓库：

```text
https://github.com/886-qwq/st-wechat-sim
```

## 兼容性

目标版本是使用 ES Module 扩展的现代 SillyTavern。插件通过
`globalThis.SillyTavern.getContext()` 读取酒馆上下文，优先使用
`context.generateRaw()`，旧版本回退到 `generateQuietPrompt`。

不同版本可能调整扩展接口；安装前应先在目标酒馆源码中确认：

```text
public/scripts/extensions.js
public/scripts/script.js
public/index.html
```

需要确认的符号包括 `globalThis.SillyTavern.getContext`、`extensionSettings`、
`saveSettingsDebounced`、`eventSource`、`generateRaw`。

架构参考与边界见 `docs/REFERENCE-NOTES.md`。

## 柏宝书记忆适配

柏宝书内部接口尚未检查，因此当前版本不直接猜测它的数据结构。可以通过浏览器控制台注册适配器：

```js
window.__ST_WECHAT_SIM__.addMemoryAdapter({
  async recall({ charName, userMessage, history }) {
    // 调用柏宝书或酒馆记忆接口，返回一段文字
    return "";
  },
  async remember({ characterName, userMessage, replies }) {
    // 把本轮微信消息写入柏宝书
  },
});
```

每轮完整对话还会触发：

```js
window.addEventListener("st-wechat-sim:exchange", (event) => {
  console.log(event.detail);
});
```

确认柏宝书版本和源码后，可以把这些临时代码收敛为稳定桥接模块。

## Seeduplex 实时语音

官方协议说明见 [docs/SEEDUPLEX-PROTOCOL.md](docs/SEEDUPLEX-PROTOCOL.md)。

在 Termux 安装并启动语音桥：

```bash
cd ~/SillyTavern/public/scripts/extensions/third-party/st-wechat-sim/voice-server
python -m pip install -r requirements.txt
cp .env.example .env
```

编辑 `.env`，填写 `VOLC_API_KEY`，然后运行：

```bash
python seeduplex_bridge.py
```

插件默认连接：

```text
ws://127.0.0.1:8788/seeduplex
```

进入任意角色聊天，打开微信模拟器，点击右上角电话按钮即可开始通话。
音色 ID、语速和音量可在微信设置中修改。

## 本地检查

```bash
npm test
```

文字扩展没有构建步骤。实时语音桥需要安装 `voice-server/requirements.txt`
中的 Python WebSocket 依赖。
