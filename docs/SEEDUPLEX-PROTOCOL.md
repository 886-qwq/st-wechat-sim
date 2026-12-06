# Seeduplex 实时语音接入

官方文档：

<https://docs.volcengine.com/docs/doubao-voice/end-to-end-real-time-voice-full-duplex-version?lang=zh>

## 已验证协议

- WebSocket：`wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue`
- 鉴权头：`X-Api-Key`
- 模型：`1.2.6.1`
- 输入：`pcm` 或 `speech_opus`，采样率 `16000`
- 推荐分包：20 ms。16 kHz / int16 / 单声道为 640 字节
- 输出：`pcm`、`pcm_s16le` 或 `ogg_opus`，采样率 `24000`
- `instructions` 与内部提示词、历史和 Function Calling 结果合计上限 64K token
- `dialog_context` 按 `user` / `assistant` 成对传入

## 会话创建

插件通过本机桥发送的 `session.create` 结构：

```json
{
  "type": "session.create",
  "event_id": "uuid",
  "session": {
    "id": "uuid",
    "model": "1.2.6.1",
    "instructions": "角色卡与通话规则",
    "audio": {
      "input": {
        "format": { "type": "pcm", "rate": 16000 }
      },
      "output": {
        "format": { "type": "pcm_s16le", "rate": 24000 },
        "voice": "音色 ID",
        "speed": 0,
        "loudness": 0
      }
    }
  },
  "extension": {
    "dialog": {
      "dialog_context": [],
      "extra": { "enable_loudness_norm": true }
    }
  }
}
```

## 上行事件

```json
{"type":"input_audio_buffer.append","audio":"Base64 PCM"}
{"type":"input_audio_buffer.commit"}
{"type":"response.cancel"}
{"type":"session.close"}
```

麦克风暂不可用时仍应持续发送静音帧。否则服务端可能因长时间没有上行音频而超时。

## 关键下行事件

- `session.created`
- `conversation.item.input_audio_transcription.started`
- `conversation.item.input_audio_transcription.delta`
- `conversation.item.input_audio_transcription.completed`
- `response.output_text.delta`
- `response.output_text.done`
- `response.output_audio.started`
- `response.output_audio.delta`
- `response.output_audio.done`
- `response.canceled`
- `response.done`
- `error`

## 当前实现

浏览器只连接本机：

```text
ws://127.0.0.1:8788/seeduplex
```

本机桥读取 `VOLC_API_KEY`，连接火山引擎并原样转发事件。浏览器公开代码、日志和聊天记录中都不包含密钥。
