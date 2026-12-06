import {
  buildDialogContext,
  buildSeeduplexInstructions,
  characterDisplayName,
} from "./core.js";

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const FRAME_MS = 20;
const FRAME_BYTES = (INPUT_SAMPLE_RATE * FRAME_MS * 2) / 1000;
const SILENCE_FRAME = new Uint8Array(FRAME_BYTES);

function newId() {
  return globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const raw = atob(String(value || ""));
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) {
    bytes[index] = raw.charCodeAt(index);
  }
  return bytes;
}

function downsampleToPcm16(input, inputRate, targetRate = INPUT_SAMPLE_RATE) {
  const ratio = inputRate / targetRate;
  const length = Math.floor(input.length / ratio);
  const output = new Int16Array(length);
  for (let index = 0; index < length; index += 1) {
    const start = Math.floor(index * ratio);
    const end = Math.min(Math.floor((index + 1) * ratio), input.length);
    let sum = 0;
    for (let sample = start; sample < end; sample += 1) {
      sum += input[sample];
    }
    const value = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)));
    output[index] = value < 0 ? value * 0x8000 : value * 0x7fff;
  }
  return new Uint8Array(output.buffer);
}

function eventText(event) {
  return String(
    event?.text ?? event?.delta ?? event?.transcript ?? event?.content ?? "",
  );
}

class PcmPlayer {
  constructor() {
    this.context = null;
    this.nextStart = 0;
  }

  async ensureContext() {
    if (!this.context || this.context.state === "closed") {
      this.context = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
    }
    if (this.context.state === "suspended") {
      await this.context.resume();
    }
    this.nextStart = Math.max(
      this.context.currentTime + 0.04,
      this.nextStart || 0,
    );
  }

  async enqueue(bytes) {
    if (!bytes?.length || bytes.length < 2) {
      return;
    }
    await this.ensureContext();
    const samples = Math.floor(bytes.length / 2);
    const buffer = this.context.createBuffer(1, samples, OUTPUT_SAMPLE_RATE);
    const channel = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let index = 0; index < samples; index += 1) {
      channel[index] = view.getInt16(index * 2, true) / 32768;
    }
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    const startAt = Math.max(this.nextStart, this.context.currentTime + 0.01);
    source.start(startAt);
    this.nextStart = startAt + buffer.duration;
  }

  async stop() {
    if (!this.context || this.context.state === "closed") {
      return;
    }
    await this.context.close().catch(() => {});
    this.context = null;
    this.nextStart = 0;
  }
}

export function createSeeduplexCall({
  getRoot,
  getContext,
  getCharacter,
  getThread,
  getSettings,
  avatarMarkup,
  appendMessage,
  writeMemory,
  collectMemory,
  showToast,
}) {
  let socket = null;
  let mediaStream = null;
  let recorderContext = null;
  let recorderSource = null;
  let recorderNode = null;
  let silentGain = null;
  let frameTimer = 0;
  let durationTimer = 0;
  let player = null;
  let active = false;
  let closing = false;
  let muted = false;
  let startedAt = 0;
  let responseActive = false;
  let currentUserText = "";
  let currentAssistantText = "";
  let currentUserFinal = "";
  let turnSaved = false;
  let playbackChain = Promise.resolve();
  const queuedAudio = [];
  let queuedBytes = 0;

  function layer() {
    return getRoot()?.querySelector(".wechat-call-layer");
  }

  function setText(selector, value) {
    const element = layer()?.querySelector(selector);
    if (element) {
      element.textContent = value;
    }
  }

  function setStatus(status, detail = "") {
    setText(".wechat-call-status", status);
    setText(".wechat-call-detail", detail);
    layer()?.classList.toggle("is-listening", status === "正在听你说话");
  }

  function showCall() {
    const root = getRoot();
    const call = layer();
    if (!root || !call) {
      return;
    }
    const character = getCharacter();
    const name = characterDisplayName(character);
    call.hidden = false;
    root.classList.add("is-call-open");
    call.querySelector(".wechat-call-avatar").innerHTML = avatarMarkup(character);
    call.querySelector(".wechat-call-name").textContent = name;
    call.querySelector(".wechat-call-user").textContent = "";
    call.querySelector(".wechat-call-assistant").textContent = "";
    call.querySelector(".wechat-call-duration").textContent = "00:00";
  }

  function hideCall() {
    const root = getRoot();
    const call = layer();
    if (call) {
      call.hidden = true;
    }
    root?.classList.remove("is-call-open", "is-listening");
  }

  function updateDuration() {
    const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
    const remainder = String(seconds % 60).padStart(2, "0");
    setText(".wechat-call-duration", `${minutes}:${remainder}`);
  }

  function send(event) {
    if (socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    socket.send(JSON.stringify({ event_id: newId(), ...event }));
    return true;
  }

  function clearAudioQueue() {
    queuedAudio.length = 0;
    queuedBytes = 0;
  }

  function appendAudio(bytes) {
    if (!bytes.length) {
      return;
    }
    queuedAudio.push(bytes.slice());
    queuedBytes += bytes.length;
  }

  function takeInputFrame() {
    if (muted || queuedBytes < FRAME_BYTES) {
      return SILENCE_FRAME;
    }
    const frame = new Uint8Array(FRAME_BYTES);
    let written = 0;
    while (written < FRAME_BYTES && queuedAudio.length) {
      const chunk = queuedAudio[0];
      const take = Math.min(chunk.length, FRAME_BYTES - written);
      frame.set(chunk.subarray(0, take), written);
      written += take;
      if (take === chunk.length) {
        queuedAudio.shift();
      } else {
        queuedAudio[0] = chunk.subarray(take);
      }
      queuedBytes -= take;
    }
    return frame;
  }

  function pumpFrame() {
    if (!active || socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    queueMicrotask(() => {
      if (active) {
        send({ type: "input_audio_buffer.append", audio: bytesToBase64(takeInputFrame()) });
      }
    });
  }

  function startInputPump() {
    if (frameTimer) {
      return;
    }
    frameTimer = window.setInterval(pumpFrame, FRAME_MS);
  }

  async function startMicrophone() {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    recorderContext = new AudioContext();
    if (recorderContext.state === "suspended") {
      await recorderContext.resume();
    }
    recorderSource = recorderContext.createMediaStreamSource(mediaStream);
    recorderNode = recorderContext.createScriptProcessor(4096, 1, 1);
    silentGain = recorderContext.createGain();
    silentGain.gain.value = 0;
    recorderNode.onaudioprocess = (event) => {
      if (!active || muted) {
        return;
      }
      const input = event.inputBuffer.getChannelData(0);
      appendAudio(downsampleToPcm16(input, recorderContext.sampleRate));
    };
    recorderSource.connect(recorderNode);
    recorderNode.connect(silentGain);
    silentGain.connect(recorderContext.destination);
    clearAudioQueue();
    startInputPump();
  }

  async function stopMicrophone() {
    window.clearInterval(frameTimer);
    frameTimer = 0;
    clearAudioQueue();
    recorderNode?.disconnect();
    recorderSource?.disconnect();
    silentGain?.disconnect();
    mediaStream?.getTracks().forEach((track) => track.stop());
    if (recorderContext && recorderContext.state !== "closed") {
      await recorderContext.close().catch(() => {});
    }
    recorderNode = null;
    recorderSource = null;
    silentGain = null;
    mediaStream = null;
    recorderContext = null;
  }

  async function stopPlayback() {
    playbackChain = Promise.resolve();
    if (player) {
      await player.stop().catch(() => {});
      player = null;
    }
  }

  function saveTurn() {
    if (turnSaved || !currentUserFinal || !currentAssistantText.trim()) {
      return;
    }
    turnSaved = true;
    const timestamp = Date.now();
    const userText = currentUserFinal.trim();
    const assistantText = currentAssistantText.trim();
    appendMessage({
      role: "user",
      content: userText,
      kind: "call",
      timestamp,
    });
    appendMessage({
      role: "assistant",
      content: assistantText,
      kind: "call",
      timestamp: timestamp + 1,
    });
    Promise.resolve(
      writeMemory?.({
        characterKey: "",
        characterName: characterDisplayName(getCharacter()),
        userMessage: userText,
        replies: [assistantText],
        timestamp,
        channel: "seeduplex-call",
      }),
    ).catch((error) => {
      console.warn("[WeChat Sim] 通话记忆写入失败", error);
    });
  }

  function resetTurn() {
    currentUserText = "";
    currentAssistantText = "";
    currentUserFinal = "";
    turnSaved = false;
    responseActive = false;
    setText(".wechat-call-user", "");
    setText(".wechat-call-assistant", "");
  }

  function handleSeeduplexEvent(event) {
    const type = String(event?.type || "");
    switch (type) {
      case "session.created":
        startedAt = Date.now();
        durationTimer = window.setInterval(updateDuration, 1000);
        setStatus("正在听你说话", "Seeduplex 已连接");
        startInputPump();
        startMicrophone().catch((error) => {
          setStatus("麦克风不可用", error?.message || String(error));
          showToast(`麦克风启动失败：${error?.message || error}`, "error");
        });
        break;
      case "conversation.item.input_audio_transcription.started":
        if (responseActive) {
          send({ type: "response.cancel" });
        }
        stopPlayback();
        currentUserText = "";
        currentAssistantText = "";
        currentUserFinal = "";
        turnSaved = false;
        responseActive = false;
        setText(".wechat-call-assistant", "");
        setStatus("正在听你说话");
        break;
      case "conversation.item.input_audio_transcription.delta":
        currentUserText += eventText(event);
        setText(".wechat-call-user", currentUserText);
        break;
      case "conversation.item.input_audio_transcription.completed":
        currentUserFinal = eventText(event) || currentUserText;
        setText(".wechat-call-user", currentUserFinal);
        setStatus("正在思考", currentUserFinal);
        break;
      case "conversation.item.input_audio_transcription.failed":
        setStatus("没有听清", "请再说一次");
        break;
      case "response.output_text.delta":
        responseActive = true;
        currentAssistantText += eventText(event);
        setText(".wechat-call-assistant", currentAssistantText);
        setStatus("正在回复");
        break;
      case "response.output_text.done":
        currentAssistantText = eventText(event) || currentAssistantText;
        setText(".wechat-call-assistant", currentAssistantText);
        break;
      case "response.output_audio.started":
        responseActive = true;
        stopPlayback();
        player = new PcmPlayer();
        playbackChain = Promise.resolve();
        break;
      case "response.output_audio.delta": {
        const audio = event?.audio ?? event?.delta;
        if (audio) {
          if (!player) {
            player = new PcmPlayer();
          }
          const activePlayer = player;
          const bytes = base64ToBytes(audio);
          playbackChain = playbackChain
            .then(() => activePlayer.enqueue(bytes))
            .catch((error) => {
              console.warn("[WeChat Sim] 通话音频播放失败", error);
            });
        }
        break;
      }
      case "response.output_audio.done":
        break;
      case "response.canceled":
        responseActive = false;
        stopPlayback();
        setStatus("正在听你说话", "已打断角色");
        break;
      case "response.done":
        saveTurn();
        responseActive = false;
        setStatus("正在听你说话", currentUserFinal ? "可以继续说" : "");
        break;
      case "error":
        setStatus("语音服务报错", event?.message || event?.error?.message || type);
        showToast(
          `Seeduplex 错误：${event?.message || event?.error?.message || "未知错误"}`,
          "error",
        );
        break;
      case "session.closed":
        stop();
        break;
      default:
        break;
    }
  }

  function handleBridgeMessage(message) {
    let payload;
    try {
      payload = JSON.parse(message);
    } catch {
      showToast("语音桥返回了无效数据。", "error");
      return;
    }

    if (payload.type === "bridge.ready") {
      setStatus("正在创建通话", "连接 Seeduplex");
      const context = getContext();
      const character = getCharacter();
      const thread = getThread();
      const settings = getSettings();
      const sessionId = newId();
      const dialogContext = buildDialogContext(
        thread,
        settings.voiceDialogContextTurns,
      );
      send({
        type: "session.create",
        session: {
          id: sessionId,
          model: settings.voiceModel,
          instructions: buildSeeduplexInstructions({
            character,
            userName: context?.name1 || "用户",
            userPersona: String(
              context?.powerUserSettings?.persona_description ??
                context?.userPersona ??
                "",
            ),
            history: thread,
            mainChat: context?.chat || [],
            externalMemory: callExternalMemory,
            settings,
          }),
          audio: {
            input: { format: { type: "pcm", rate: INPUT_SAMPLE_RATE } },
            output: {
              format: { type: "pcm_s16le", rate: OUTPUT_SAMPLE_RATE },
              voice: settings.voiceId,
              speed: settings.voiceSpeed,
              loudness: settings.voiceLoudness,
            },
          },
        },
        extension: {
          asr: { extra: {} },
          tts: { extra: {} },
          dialog: {
            dialog_context: dialogContext,
            extra: { enable_loudness_norm: true },
          },
        },
      });
      return;
    }

    if (payload.type === "bridge.error") {
      setStatus("语音桥连接失败", payload.message || "");
      showToast(payload.message || "Seeduplex 语音桥连接失败。", "error");
      stop();
      return;
    }
    if (payload.type === "bridge.upstream_closed") {
      showToast("Seeduplex 连接已结束。");
      stop();
      return;
    }
    handleSeeduplexEvent(payload);
  }

  let callExternalMemory = "";

  async function start() {
    if (active) {
      return;
    }
    const root = getRoot();
    if (!root) {
      return;
    }
    if (!getCharacter()) {
      showToast("请先在酒馆里打开一个角色聊天。", "error");
      return;
    }

    const settings = getSettings();
    active = true;
    closing = false;
    muted = false;
    resetTurn();
    showCall();
    setStatus("正在准备记忆", "加载角色与聊天上下文");
    layer()?.querySelector("[data-call-mute]")?.classList.remove("is-muted");

    try {
      callExternalMemory = await collectMemory?.({
        charName: characterDisplayName(getCharacter()),
        userMessage: "[开始实时语音通话]",
        history: getThread(),
      });
    } catch (error) {
      console.warn("[WeChat Sim] 通话前记忆读取失败", error);
      callExternalMemory = "";
    }

    try {
      socket = new WebSocket(settings.voiceBridgeUrl);
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ type: "bridge.start" }));
        setStatus("正在连接语音桥");
      });
      socket.addEventListener("message", (event) => {
        handleBridgeMessage(event.data);
      });
      socket.addEventListener("error", () => {
        setStatus("无法连接语音桥", settings.voiceBridgeUrl);
        showToast(
          `无法连接 ${settings.voiceBridgeUrl}。请先在 Termux 启动 voice-server。`,
          "error",
        );
      });
      socket.addEventListener("close", () => {
        if (active && !closing) {
          showToast("Seeduplex 语音通话连接已断开。", "error");
          stop();
        }
      });
    } catch (error) {
      active = false;
      setStatus("语音桥地址无效", error?.message || String(error));
      showToast(`语音桥地址无效：${error?.message || error}`, "error");
    }
  }

  async function stop() {
    if (!active && !socket && !mediaStream) {
      hideCall();
      return;
    }
    closing = true;
    saveTurn();
    if (socket?.readyState === WebSocket.OPEN) {
      send({ type: "response.cancel" });
      send({ type: "session.close" });
    }
    window.clearInterval(durationTimer);
    durationTimer = 0;
    await stopMicrophone();
    await stopPlayback();
    socket?.close();
    socket = null;
    active = false;
    closing = false;
    setStatus("通话已结束");
    setTimeout(hideCall, 450);
  }

  function toggleMute() {
    if (!active) {
      return;
    }
    muted = !muted;
    if (muted) {
      clearAudioQueue();
    }
    layer()?.querySelector("[data-call-mute]")?.classList.toggle("is-muted", muted);
    setStatus(muted ? "麦克风已关闭" : "正在听你说话", muted ? "仍会发送静音帧保活" : "");
  }

  function bindUi() {
    const call = layer();
    if (!call || call.dataset.bound === "true") {
      return;
    }
    call.dataset.bound = "true";
    call.querySelector("[data-call-hangup]")?.addEventListener("click", stop);
    call.querySelector("[data-call-mute]")?.addEventListener("click", toggleMute);
  }

  return {
    start,
    stop,
    bindUi,
    isActive() {
      return active;
    },
  };
}
