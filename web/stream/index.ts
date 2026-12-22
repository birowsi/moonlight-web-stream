import { Api, apiQualityProbe } from "../api.js"
import { App, ConnectionStatus, GeneralClientMessage, GeneralServerMessage, StreamCapabilities, StreamClientMessage, StreamPermissions, StreamServerMessage, StreamSettings, TransportChannelId } from "../api_bindings.js"
import { showNotification } from "../component/notification.js"
import { Component } from "../component/index.js"
import { Settings, TransportType } from "../component/settings_menu.js"
import { AdaptiveQuality, measureStreamConnection, type QualityProbe } from "./adaptive_quality.js"
import { AudioPlayer } from "./audio/index.js"
import { DisabledAudioPlayer } from "./audio/disabled_player.js"
import { buildAudioPipeline } from "./audio/pipeline.js"
import { BIG_BUFFER, ByteBuffer } from "./buffer.js"
import { defaultStreamInputConfig, StreamInput } from "./input.js"
import { Logger, LogMessageInfo } from "./log.js"
import { gatherPipeInfo } from "./pipeline/index.js"
import { StreamStats } from "./stats.js"
import { Transport, TransportShutdown } from "./transport/index.js"
import { WebSocketTransport } from "./transport/web_socket.js"
import { WebRTCTransport } from "./transport/webrtc.js"
import { allVideoCodecs, andVideoCodecs, createSupportedVideoFormatsBits, emptyVideoCodecs, getSelectedVideoCodec, hasAnyCodec, VideoCodecSupport } from "./video.js"
import { VideoRenderer } from "./video/index.js"
import { buildVideoPipeline, VideoPipelineOptions } from "./video/pipeline.js"

export type ExecutionEnvironment = {
    main: boolean
    worker: boolean
}

export type InfoEvent = CustomEvent<
    { type: "app", app: App } |
    { type: "serverMessage", message: string } |
    { type: "connectionComplete", capabilities: StreamCapabilities } |
    { type: "videoReady" } |
    { type: "reconnecting", reason: string } |
    { type: "connectionStatus", status: ConnectionStatus } |
    { type: "addDebugLine", line: string, additional?: LogMessageInfo }
>
export type InfoEventListener = (event: InfoEvent) => void

export function getStreamerSize(settings: Settings, viewerScreenSize: [number, number]): [number, number] {
    let width, height
    if (settings.videoSize == "720p") {
        width = 1280
        height = 720
    } else if (settings.videoSize == "1080p") {
        width = 1920
        height = 1080
    } else if (settings.videoSize == "1440p") {
        width = 2560
        height = 1440
    } else if (settings.videoSize == "4k") {
        width = 3840
        height = 2160
    } else if (settings.videoSize == "custom") {
        width = settings.videoSizeCustom.width
        height = settings.videoSizeCustom.height
    } else { // native
        width = viewerScreenSize[0]
        height = viewerScreenSize[1]
    }
    return [width, height]
}

function getVideoCodecHint(settings: Settings): VideoCodecSupport {
    let videoCodecHint = emptyVideoCodecs()
    if (settings.videoCodec == "h264") {
        videoCodecHint.H264 = true
        videoCodecHint.H264_HIGH8_444 = true
    } else if (settings.videoCodec == "h265") {
        videoCodecHint.H265 = true
        videoCodecHint.H265_MAIN10 = true
        videoCodecHint.H265_REXT8_444 = true
        videoCodecHint.H265_REXT10_444 = true
    } else if (settings.videoCodec == "av1") {
        videoCodecHint.AV1_MAIN8 = true
        videoCodecHint.AV1_MAIN10 = true
        videoCodecHint.AV1_HIGH8_444 = true
        videoCodecHint.AV1_HIGH10_444 = true
    } else if (settings.videoCodec == "auto") {
        videoCodecHint = allVideoCodecs()
    }

    if (isFirefox()) {
        videoCodecHint.AV1_MAIN10 = false
        videoCodecHint.AV1_HIGH10_444 = false
    }

    return videoCodecHint
}

function isFirefox(): boolean {
    return navigator.userAgent.includes("Firefox/")
}

const WEBRTC_CONNECT_TIMEOUT_MS = 15000
const WEBRTC_FIRST_FRAME_TIMEOUT_MS = 6000
const FALLBACK_RECONNECT_DELAY_MS = 500
const MAX_AUTO_RECONNECT_ATTEMPTS = 3
const AUTO_RECONNECT_DELAY_MS = 800
const STABLE_CONNECTION_MS = 10_000
const QUALITY_SAMPLE_INTERVAL_MS = 2500

export class Stream implements Component {
    private logger: Logger = new Logger()

    private api: Api

    private hostId: number
    private appId: number

    private permissions: StreamPermissions
    private settings: Settings

    private divElement = document.createElement("div")
    private eventTarget = new EventTarget()

    private ws: WebSocket
    private iceServers: Array<RTCIceServer> | null = null
    private transportOverride: TransportType | null = null

    private videoRenderer: VideoRenderer | null = null
    private audioPlayer: AudioPlayer | null = null

    private input: StreamInput
    private stats: StreamStats
    private readonly quality: AdaptiveQuality | null
    private qualityProbe: Promise<QualityProbe | null> | null = null
    private qualityTimer: number | null = null
    private activeBitrate = 0

    private streamerSize: [number, number]
    private hasConnectionComplete = false
    private hasVideoReady = false
    private hasDispatchedVideoReady = false
    private clientAudioMuted: boolean
    private startedWithMutedAudio: boolean
    private manuallyStopped = false
    private isReconnecting = false
    private isSwitchingTransport = false
    private needsReconnectOnForeground = false
    private connectionGeneration = 0
    private autoReconnectAttempts = 0
    private autoReconnectTimer: number | null = null
    private connectedAt: number | null = null
    private foregroundRecoveryTimer: number | null = null

    constructor(api: Api, hostId: number, appId: number, settings: Settings, viewerScreenSize: [number, number], permissions: StreamPermissions) {
        this.logger.addInfoListener((info, type) => {
            this.debugLog(info, { type: type ?? undefined })
        })

        this.api = api

        this.hostId = hostId
        this.appId = appId

        this.permissions = permissions
        this.settings = settings
        this.clientAudioMuted = Boolean(settings.muteClientAudio)
        this.startedWithMutedAudio = this.clientAudioMuted
        this.applyBrowserAudioSessionPolicy()

        this.streamerSize = getStreamerSize(settings, viewerScreenSize)
        this.quality = settings.adaptiveQuality === true
            ? new AdaptiveQuality(...this.streamerSize, settings.fps, permissions.maximum_bitrate_kbps, !this.clientAudioMuted)
            : null

        this.ws = this.createControlWebSocket()
        this.sendInitMessage()

        // Stream Input
        const streamInputConfig = defaultStreamInputConfig()
        Object.assign(streamInputConfig, {
            mouseMode: this.settings.mouseMode,
            mouseScrollMode: this.settings.mouseScrollMode,
            touchMode: this.settings.touchMode,
            localCursorSensitivity: this.settings.localCursorSensitivity,
            controllerConfig: this.settings.controllerConfig
        })
        this.input = new StreamInput(streamInputConfig)

        // Stream Stats
        this.stats = new StreamStats(this.logger)
    }

    private debugLog(message: string, additional?: LogMessageInfo) {
        for (const line of message.split("\n")) {
            const event: InfoEvent = new CustomEvent("stream-info", {
                detail: { type: "addDebugLine", line, additional }
            })

            this.eventTarget.dispatchEvent(event)
        }
    }
    private resetVideoReadyState() {
        this.stopQualityMonitoring()
        this.stats.setTransport(null)
        this.hasConnectionComplete = false
        this.hasVideoReady = false
        this.hasDispatchedVideoReady = false
        this.connectedAt = null
    }
    private markConnectionComplete() {
        this.hasConnectionComplete = true
        this.tryDispatchVideoReady()
    }
    private markVideoReady() {
        this.hasVideoReady = true
        this.tryDispatchVideoReady()
    }
    private tryDispatchVideoReady() {
        if (!this.hasConnectionComplete || !this.hasVideoReady || this.hasDispatchedVideoReady) {
            return
        }

        this.hasDispatchedVideoReady = true
        this.startQualityMonitoring()
        if (!(this.transport instanceof WebRTCTransport)) {
            this.connectedAt = performance.now()
        }
        const event: InfoEvent = new CustomEvent("stream-info", {
            detail: { type: "videoReady" }
        })
        this.eventTarget.dispatchEvent(event)
    }

    private async onMessage(message: StreamServerMessage) {
        if ("DebugLog" in message) {
            const debugLog = message.DebugLog

            this.debugLog(debugLog.message, {
                type: debugLog.ty ?? undefined
            })
        } else if ("UpdateApp" in message) {
            const event: InfoEvent = new CustomEvent("stream-info", {
                detail: { type: "app", app: message.UpdateApp.app }
            })

            this.eventTarget.dispatchEvent(event)
        } else if ("ConnectionComplete" in message) {
            const capabilities = message.ConnectionComplete.capabilities
            const formatRaw = message.ConnectionComplete.format
            const width = message.ConnectionComplete.width
            const height = message.ConnectionComplete.height
            const fps = message.ConnectionComplete.fps

            const audioSampleRate = message.ConnectionComplete.audio_sample_rate
            const audioChannelCount = message.ConnectionComplete.audio_channel_count
            const audioStreams = message.ConnectionComplete.audio_streams
            const audioCoupledStreams = message.ConnectionComplete.audio_coupled_streams
            const audioSamplesPerFrame = message.ConnectionComplete.audio_samples_per_frame
            const audioMapping = message.ConnectionComplete.audio_mapping

            const format = getSelectedVideoCodec(formatRaw)
            if (format == null) {
                this.debugLog(`Video Format ${formatRaw} was not found! Couldn't start stream!`, { type: "fatal" })
                return
            }

            const event: InfoEvent = new CustomEvent("stream-info", {
                detail: { type: "connectionComplete", capabilities }
            })

            this.eventTarget.dispatchEvent(event)

            this.input.onStreamStart(capabilities, [width, height])

            this.stats.setVideoInfo(format ?? "Unknown", width, height, fps)
            // HDR state will be set when server sends HdrModeUpdate message
            // Don't initialize from settings.hdr because that's just the user's preference,
            // not the actual HDR state (which depends on host support, display, and codec)
            if (this.settings.hdr) {
                this.debugLog("HDR requested by user, waiting for host confirmation...")
            }

            // we should allow streaming without audio
            if (!this.audioPlayer) {
                showNotification("Failed to find supported audio player -> audio is missing.")
            }

            if (!this.videoRenderer || !this.audioPlayer) {
                throw "Video renderer or audio player not initialized!"
            }

            await Promise.all([
                this.videoRenderer.setup({
                    codec: format,
                    fps,
                    width,
                    height,
                }),
                this.audioPlayer.setup({
                    sampleRate: audioSampleRate,
                    channels: audioChannelCount,
                    streams: audioStreams,
                    coupledStreams: audioCoupledStreams,
                    samplesPerFrame: audioSamplesPerFrame,
                    mapping: audioMapping,
                })
            ])

            this.isReconnecting = false
            this.needsReconnectOnForeground = false
            this.markConnectionComplete()
        } else if ("ConnectionTerminated" in message) {
            const code = message.ConnectionTerminated.error_code

            this.debugLog(`ConnectionTerminated with code ${code}`, { type: "fatalDescription" })
        }
        // -- WebRTC Config
        else if ("Setup" in message) {
            const iceServers = message.Setup.ice_servers

            this.iceServers = iceServers

            this.debugLog(`window.isSecureContext: ${window.isSecureContext}`)
            this.debugLog(`Using WebRTC Ice Servers: ${createPrettyList(
                iceServers.map(server => server.urls).reduce((list, url) => list.concat(url), [])
            )}`)

            await this.startConnection()
        }
        // -- WebRTC
        else if ("WebRtc" in message) {
            const webrtcMessage = message.WebRtc
            if (this.transport instanceof WebRTCTransport) {
                this.transport.onReceiveMessage(webrtcMessage)
            } else {
                this.debugLog(`Received WebRTC message but transport is currently ${this.transport?.implementationName}`)
            }
        }
    }

    async startConnection() {
        const gen = ++this.connectionGeneration
        if (this.quality) {
            this.qualityProbe ??= measureStreamConnection(signal => apiQualityProbe(this.api, signal))
        }
        this.debugLog(`Permissions: ${JSON.stringify(this.permissions)}`)

        const desiredTransport = this.transportOverride ?? this.settings.dataTransport
        this.debugLog(`Using transport: ${desiredTransport}`)

        let shutdownReason: unknown = null
        if (desiredTransport == "auto") {
            shutdownReason = await this.tryWebRTCTransport()
            if (this.connectionGeneration !== gen || this.manuallyStopped) {
                return
            }

            if (shutdownReason == "failednoconnect" && this.permissions.allow_transport_websockets) {
                this.debugLog("Failed to establish WebRTC connection. Falling back to Web Socket transport.", { type: "ifErrorDescription" })
                await this.restartWithFreshTransportFallback("websocket")
                return
            }
        } else if (desiredTransport == "webrtc") {
            shutdownReason = await this.tryWebRTCTransport()
        } else if (desiredTransport == "websocket") {
            shutdownReason = await this.tryWebSocketTransport()
        }

        if (this.connectionGeneration !== gen || this.manuallyStopped) {
            return
        }

        this.scheduleAutoReconnect(String(shutdownReason ?? "transport-closed"))
    }

    private transport: Transport | null = null

    private createControlWebSocket(): WebSocket {
        const wsApiHost = this.api.host_url.replace(/^http(s)?:/, "ws$1:")
        const ws = new WebSocket(`${wsApiHost}/host/stream`)

        ws.addEventListener("error", (event) => {
            if (this.ws !== ws) {
                return
            }
            this.onError(event)
        })
        ws.addEventListener("open", () => {
            if (this.ws !== ws) {
                return
            }
            this.onWsOpen()
        })
        ws.addEventListener("close", () => {
            if (this.ws !== ws) {
                return
            }
            this.onWsClose(ws)
        })
        ws.addEventListener("message", (event) => {
            if (this.ws !== ws) {
                return
            }
            this.onRawWsMessage(event)
        })

        return ws
    }
    private sendInitMessage() {
        this.sendWsMessage({
            Init: {
                host_id: this.hostId,
                app_id: this.appId,
                video_frame_queue_size: this.settings.videoFrameQueueSize,
                audio_sample_queue_size: this.settings.audioSampleQueueSize,
            }
        })
    }
    private async restartWithFreshTransportFallback(transport: TransportType): Promise<void> {
        this.clearAutoReconnect()
        this.isSwitchingTransport = true
        this.connectionGeneration++
        this.transportOverride = transport
        this.resetVideoReadyState()

        if (this.transport) {
            await this.transport.close()
            this.transport = null
        }

        this.wsSendBuffer.length = 0
        const oldWs = this.ws

        if (oldWs.readyState == WebSocket.OPEN || oldWs.readyState == WebSocket.CONNECTING) {
            oldWs.close()
            await new Promise<void>((resolve) => {
                const timeout = window.setTimeout(() => resolve(), 1000)
                oldWs.addEventListener("close", () => {
                    window.clearTimeout(timeout)
                    resolve()
                }, { once: true })
            })
        }

        await new Promise((resolve) => window.setTimeout(resolve, FALLBACK_RECONNECT_DELAY_MS))

        this.isSwitchingTransport = false
        if (this.manuallyStopped) return
        this.ws = this.createControlWebSocket()
        this.sendInitMessage()
    }

    private setTransport(transport: Transport) {
        if (this.transport) {
            this.transport.close()
        }

        this.transport = transport

        this.input.setTransport(this.transport)
        this.stats.setTransport(this.transport, this.quality !== null && transport instanceof WebSocketTransport)

        const rtt = this.transport.getChannel(TransportChannelId.RTT)
        if (rtt.type == "data") {
            rtt.addReceiveListener((data) => {
                const buffer = new ByteBuffer(data.byteLength)
                buffer.putU8Array(new Uint8Array(data))
                buffer.flip()

                const ty = buffer.getU8()
                if (ty == 0) {
                    rtt.send(data)
                }
            })
        } else {
            this.debugLog("Failed to get rtt as data transport channel. Cannot respond to rtt packets")
        }

        // Setup GENERAL channel listener for HDR mode updates
        const generalChannel = this.transport.getChannel(TransportChannelId.GENERAL)
        this.debugLog(`[GENERAL] Setting up GENERAL channel listener, type=${generalChannel.type}`)
        if (generalChannel.type === "data") {
            generalChannel.addReceiveListener((data: ArrayBuffer) => {
                this.onGeneralChannelMessage(data)
            })
            this.debugLog(`[GENERAL] GENERAL channel listener registered`)
        } else {
            this.debugLog(`[GENERAL] Cannot register listener, channel type is not 'data'`)
        }
    }

    private onGeneralChannelMessage(data: ArrayBuffer) {
        this.debugLog(`[GENERAL] Received message on GENERAL channel, size=${data.byteLength}`)
        const buffer = new Uint8Array(data)
        if (buffer.length < 2) {
            this.debugLog(`[GENERAL] Message too short: ${buffer.length} bytes`)
            return
        }

        const textLength = (buffer[0] << 8) | buffer[1]
        if (buffer.length < 2 + textLength) {
            this.debugLog(`[GENERAL] Message incomplete: expected ${2 + textLength} bytes, got ${buffer.length}`)
            return
        }

        const text = new TextDecoder().decode(buffer.slice(2, 2 + textLength))
        this.debugLog(`[GENERAL] Parsed message: ${text}`)
        try {
            const message: GeneralServerMessage = JSON.parse(text)
            this.handleGeneralMessage(message)
        } catch (err) {
            this.debugLog(`Failed to parse general message: ${err}`)
        }
    }

    private handleGeneralMessage(message: GeneralServerMessage) {
        if ("HdrModeUpdate" in message) {
            const hdrUpdate = message.HdrModeUpdate
            if (hdrUpdate) {
                const enabled = hdrUpdate.enabled
                this.debugLog(`HDR mode ${enabled ? "enabled" : "disabled"}`)
                this.setHdrMode(enabled)
            }
        } else if ("ConnectionStatusUpdate" in message) {
            const statusUpdate = message.ConnectionStatusUpdate
            if (statusUpdate) {
                const status = statusUpdate.status
                const event: InfoEvent = new CustomEvent("stream-info", {
                    detail: { type: "connectionStatus", status }
                })
                this.eventTarget.dispatchEvent(event)
            }
        }
    }

    private setHdrMode(enabled: boolean) {
        this.stats.setHdrEnabled(enabled)
        if (this.videoRenderer) {
            if ("setHdrMode" in this.videoRenderer && typeof this.videoRenderer.setHdrMode === "function") {
                this.videoRenderer.setHdrMode(enabled)
            }
        }
    }

    private sendGeneralMessage(message: GeneralClientMessage): boolean {
        const general = this.transport?.getChannel(TransportChannelId.GENERAL)

        if (!general || general.type != "data") {
            return false
        }

        const text = JSON.stringify(message)

        const buffer = BIG_BUFFER
        buffer.reset()
        buffer.putU16(text.length)
        buffer.putUtf8Raw(text)
        buffer.flip()

        general.send(buffer.getRemainingBuffer().buffer)

        return true
    }

    private async tryWebRTCTransport(): Promise<TransportShutdown> {
        if (!this.permissions.allow_transport_webrtc) {
            this.debugLog("Not trying WebRTC transport because permissions disallow it")
            return "failednoconnect"
        }

        this.debugLog("Trying WebRTC transport")

        this.sendWsMessage({
            SetTransport: "WebRTC"
        })

        if (!this.iceServers) {
            this.debugLog(`Failed to try WebRTC Transport: no ice servers available`)
            return "failednoconnect"
        }

        const transport = new WebRTCTransport(this.logger, {
            muteAudio: this.clientAudioMuted
        })
        transport.onsendmessage = (message) => this.sendWsMessage({ WebRtc: message })

        transport.initPeer({
            iceServers: this.iceServers
        })
        this.setTransport(transport)

        const videoCodecSupport = await this.createPipelines()
        if (!videoCodecSupport) {
            this.debugLog("No video pipeline was found for the codec that was specified. If you're unsure which codecs are supported use H264.", { type: "fatalDescription" })

            await transport.close()
            return "failednoconnect"
        }

        // Starting the stream will start negotiation
        if (!await this.startStream(videoCodecSupport, transport)) return "disconnect"

        // Wait for negotiation, but don't let a stuck ICE check block fallback forever.
        const result = await new Promise<boolean>((resolve) => {
            const timeout = window.setTimeout(async () => {
                this.debugLog(`WebRTC negotiation timed out after ${WEBRTC_CONNECT_TIMEOUT_MS}ms`)
                transport.onconnect = null
                transport.onclose = null
                await transport.close()
                resolve(false)
            }, WEBRTC_CONNECT_TIMEOUT_MS)

            transport.onconnect = () => {
                window.clearTimeout(timeout)
                resolve(true)
            }
            transport.onclose = () => {
                window.clearTimeout(timeout)
                resolve(false)
            }
        })
        this.debugLog(`WebRTC negotiation success: ${result}`)

        if (!result) {
            return "failednoconnect"
        }

        const renderer = this.videoRenderer
        return new Promise((resolve) => {
            let closed = false
            const firstFrameTimeout = window.setTimeout(async () => {
                const decodedFrame = await transport.hasDecodedVideoFrame()
                if (closed || this.manuallyStopped || this.transport !== transport) return
                const playbackStalled = renderer?.isPlaybackStalled?.()
                const videoStarted = decodedFrame === true || playbackStalled === false ||
                    (decodedFrame === undefined && playbackStalled === undefined && this.hasVideoReady)
                if (videoStarted) {
                    this.connectedAt = performance.now()
                    return
                }
                this.debugLog("WebRTC connected but no decoded video frame arrived")
                try {
                    await transport.close()
                } catch (error) {
                    this.debugLog(`Failed to close WebRTC before falling back: ${error}`)
                }
                resolve("failednoconnect")
            }, WEBRTC_FIRST_FRAME_TIMEOUT_MS)
            transport.onclose = (shutdown) => {
                closed = true
                window.clearTimeout(firstFrameTimeout)
                resolve(shutdown)
            }
        })
    }
    private async tryWebSocketTransport() {
        if (!this.permissions.allow_transport_websockets) {
            this.debugLog("Not trying WebSocket transport becaues permissions disallow it")
            return
        }

        this.debugLog("Trying Web Socket transport")

        this.sendWsMessage({
            SetTransport: "WebSocket"
        })

        const transport = new WebSocketTransport(this.ws, BIG_BUFFER, this.logger)

        this.setTransport(transport)

        const videoCodecSupport = await this.createPipelines()
        if (!videoCodecSupport) {
            this.debugLog("Failed to start stream because no video pipeline with support for the specified codec was found!", { type: "fatalDescription" })
            return
        }

        if (!await this.startStream(videoCodecSupport, transport)) return "disconnect"

        return new Promise((resolve) => {
            transport.onclose = (shutdown) => {
                resolve(shutdown)
            }
        })
    }

    private async createPipelines(): Promise<VideoCodecSupport | null> {
        // Print supported pipes
        const pipesInfo = await gatherPipeInfo()

        this.logger.debug(`Supported Pipes: {`)
        let isFirst = true
        for (const [pipe, info] of pipesInfo) {
            this.logger.debug(`${isFirst ? "" : ","}"${pipe.name}": ${JSON.stringify(info)}`)
            isFirst = false
        }
        this.logger.debug(`}`)

        // Create pipelines
        const [supportedVideoCodecs] = await Promise.all([this.createVideoRenderer(), this.createAudioPlayer()])

        const videoPipelineName = `${this.transport?.getChannel(TransportChannelId.HOST_VIDEO).type} (transport) -> ${this.videoRenderer?.implementationName} (renderer)`
        this.debugLog(`Using video pipeline: ${videoPipelineName}`)

        const audioPipelineName = `${this.transport?.getChannel(TransportChannelId.HOST_AUDIO).type} (transport) -> ${this.audioPlayer?.implementationName} (player)`
        this.debugLog(`Using audio pipeline: ${audioPipelineName}`)

        this.stats.setVideoPipeline(videoPipelineName, this.videoRenderer)
        this.stats.setAudioPipeline(audioPipelineName, this.audioPlayer)

        return supportedVideoCodecs
    }
    private async createVideoRenderer(): Promise<VideoCodecSupport | null> {
        if (this.videoRenderer) {
            this.debugLog("Found an old video renderer -> cleaning it up")

            this.videoRenderer.unmount(this.divElement)
            this.videoRenderer.cleanup()
            this.videoRenderer = null
        }
        if (!this.transport) {
            this.debugLog("Failed to setup video without transport")
            return null
        }

        const codecHint = getVideoCodecHint(this.settings)
        this.debugLog(`Codec Hint by the user: ${JSON.stringify(codecHint)}`)

        if (!hasAnyCodec(codecHint)) {
            this.debugLog("Couldn't find any supported video format. Change the codec option to H264 in the settings if you're unsure which codecs are supported.", { type: "fatalDescription" })
            return null
        }

        const transportCodecSupport = await this.transport.setupHostVideo({
            type: ["videotrack", "data"]
        })
        this.debugLog(`Transport supports these video codecs: ${JSON.stringify(transportCodecSupport)}`)

        const video = this.transport.getChannel(TransportChannelId.HOST_VIDEO)
        const videoSettings: VideoPipelineOptions = {
            supportedVideoCodecs: andVideoCodecs(codecHint, transportCodecSupport),
            canvasRenderer: this.settings.canvasRenderer,
            forceVideoElementRenderer: video.type === "videotrack" && this.settings.forceVideoElementRenderer,
            canvasVsync: this.settings.canvasVsync
        }

        let pipelineCodecSupport
        if (video.type == "videotrack") {
            const { videoRenderer, supportedCodecs, error } = await buildVideoPipeline("videotrack", videoSettings, this.logger)

            if (error) {
                return null
            }
            pipelineCodecSupport = supportedCodecs

            videoRenderer.mount(this.divElement)

            video.addTrackListener((track) => {
                this.markVideoReady()
                videoRenderer.setTrack(track)
            })

            this.videoRenderer = videoRenderer
        } else if (video.type == "data") {
            const { videoRenderer, supportedCodecs, error } = await buildVideoPipeline("data", videoSettings, this.logger)

            if (error) {
                return null
            }
            pipelineCodecSupport = supportedCodecs

            videoRenderer.mount(this.divElement)

            video.addReceiveListener((data) => {
                this.markVideoReady()
                videoRenderer.submitPacket(data)

                // data pipeline support requesting idrs over video channel
                if (videoRenderer.pollRequestIdr()) {
                    const buffer = new ByteBuffer(1)

                    buffer.putU8(0)

                    buffer.flip()

                    video.send(buffer.getRemainingBuffer().buffer)
                }
            })

            this.videoRenderer = videoRenderer
        } else {
            this.debugLog(`Failed to create video pipeline with transport channel of type ${video.type} (${this.transport.implementationName})`)
            return null
        }

        return pipelineCodecSupport
    }
    private async createAudioPlayer(): Promise<boolean> {
        if (this.audioPlayer) {
            this.debugLog("Found an old audio player -> cleaning it up")

            this.audioPlayer.unmount(this.divElement)
            this.audioPlayer.cleanup()
            this.audioPlayer = null
        }
        if (!this.transport) {
            this.debugLog("Failed to setup audio without transport")
            return false
        }

        this.transport.setupHostAudio({
            type: ["audiotrack", "data"]
        })

        const audio = this.transport?.getChannel(TransportChannelId.HOST_AUDIO)
        if (this.clientAudioMuted) {
            const audioPlayer = new DisabledAudioPlayer()
            audioPlayer.mount(this.divElement)
            if (audio.type == "audiotrack") {
                audio.addTrackListener((track) => audioPlayer.setTrack(track))
            }
            this.audioPlayer = audioPlayer
            this.debugLog("Client audio is muted -> skipping browser audio playback")
            return true
        }
        if (audio.type == "audiotrack") {
            const { audioPlayer, error } = await buildAudioPipeline("audiotrack", this.settings, this.logger)

            if (error) {
                return false
            }

            audioPlayer.mount(this.divElement)

            audio.addTrackListener((track) => audioPlayer.setTrack(track))

            this.audioPlayer = audioPlayer
        } else if (audio.type == "data") {
            const { audioPlayer, error } = await buildAudioPipeline("data", this.settings, this.logger)

            if (error) {
                return false
            }

            audioPlayer.mount(this.divElement)

            audio.addReceiveListener((data) => {
                audioPlayer.submitPacket(data)
            })

            this.audioPlayer = audioPlayer
        } else {
            this.debugLog(`Cannot find audio pipeline for transport type "${audio.type}"`)
            return false
        }

        return true
    }
    private async startStream(videoCodecSupport: VideoCodecSupport, transport: Transport): Promise<boolean> {
        const generation = this.connectionGeneration
        const probe = this.qualityProbe ? await this.qualityProbe : null
        if (this.manuallyStopped || generation !== this.connectionGeneration || transport !== this.transport ||
            (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING)) return false

        this.activeBitrate = this.quality?.select(probe, this.settings.bitrate) ?? this.settings.bitrate
        this.stats.setRequestedBitrate(this.activeBitrate)
        if (this.quality) {
            const basis = probe ? `${Math.round(probe.throughputKbps)} Kbps measured` : "configured fallback"
            this.debugLog(`Adaptive bitrate requested ${this.activeBitrate} Kbps (${basis})`)
        }
        const settings: StreamSettings = {
            bitrate_kbps: this.activeBitrate,
            fps: this.settings.fps,
            width: this.streamerSize[0],
            height: this.streamerSize[1],
            play_audio_local: this.settings.playAudioLocal,
            supported_codecs: createSupportedVideoFormatsBits(videoCodecSupport),
            hdr: this.settings.hdr ?? false,
        }

        const message: StreamClientMessage = {
            StartStream: {
                settings
            }
        }
        this.debugLog(`Starting stream with info: ${JSON.stringify(message)}`)
        this.debugLog(`Stream video codec info: ${JSON.stringify(videoCodecSupport)}`)

        // Log HDR requirements if HDR is requested
        if (this.settings.hdr) {
            const hasHdrCodec = videoCodecSupport.H265_MAIN10 || videoCodecSupport.AV1_MAIN10
            if (!hasHdrCodec) {
                this.debugLog(`Warning: HDR requested but no 10-bit codec available. HDR requires H265_MAIN10 or AV1_MAIN10 support.`)
            } else {
                this.debugLog(`HDR codec available: H265_MAIN10=${videoCodecSupport.H265_MAIN10}, AV1_MAIN10=${videoCodecSupport.AV1_MAIN10}`)
            }
        }

        this.sendWsMessage(message)
        return true
    }

    private stopQualityMonitoring(): void {
        if (this.qualityTimer !== null) {
            window.clearInterval(this.qualityTimer)
            this.qualityTimer = null
        }
        this.quality?.resetMeasurements()
    }

    private startQualityMonitoring(): void {
        const quality = this.quality
        const transport = this.transport
        const generation = this.connectionGeneration
        if (!quality || !transport || this.qualityTimer !== null) return

        let pending = false
        this.qualityTimer = window.setInterval(async () => {
            if (pending || this.manuallyStopped || this.isReconnecting || this.autoReconnectTimer !== null) return
            if (document.visibilityState !== "visible") {
                quality.resetMeasurements()
                return
            }
            pending = true
            try {
                const sample = transport instanceof WebRTCTransport
                    ? await transport.getQualitySample()
                    : { rttMs: this.stats.getRecentBrowserRtt() }
                if (generation !== this.connectionGeneration || this.manuallyStopped ||
                    this.autoReconnectTimer !== null || document.visibilityState !== "visible") return
                const next = quality.observe(sample, this.activeBitrate, performance.now())
                if (next !== null) {
                    this.debugLog(`Sustained congestion. Reconnecting at up to ${next} Kbps.`)
                    void this.reconnect("adaptive-bitrate")
                }
            } catch (error) {
                if (generation === this.connectionGeneration) {
                    quality.resetMeasurements()
                    this.logger.debug(`Could not sample connection quality: ${error}`)
                }
            } finally {
                pending = false
            }
        }, QUALITY_SAMPLE_INTERVAL_MS)
    }

    mount(parent: HTMLElement): void {
        parent.appendChild(this.divElement)
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.divElement)
    }

    getVideoRenderer(): VideoRenderer | null {
        return this.videoRenderer
    }
    getAudioPlayer(): AudioPlayer | null {
        return this.audioPlayer
    }

    private applyBrowserAudioSessionPolicy(): void {
        try {
            if ("audioSession" in navigator && (navigator as any).audioSession) {
                (navigator as any).audioSession.type = this.clientAudioMuted ? "ambient" : "auto"
            }
        } catch (_err) { }
    }

    isClientAudioMuted(): boolean {
        return this.clientAudioMuted
    }

    setClientAudioMuted(muted: boolean): { needsReload: boolean } {
        const nextMuted = Boolean(muted)
        this.clientAudioMuted = nextMuted
        this.applyBrowserAudioSessionPolicy()
        if (!nextMuted && this.startedWithMutedAudio) {
            return { needsReload: true }
        }
        if (this.audioPlayer && "setMuted" in this.audioPlayer && typeof (this.audioPlayer as any).setMuted === "function") {
            (this.audioPlayer as any).setMuted(nextMuted)
        }
        return { needsReload: false }
    }

    // -- Raw Web Socket stuff
    private wsSendBuffer: Array<string> = []

    private onWsOpen() {
        this.debugLog(`Web Socket Open`)

        for (const raw of this.wsSendBuffer.splice(0)) {
            this.ws.send(raw)
        }
    }
    private onWsClose(ws: WebSocket) {
        this.debugLog(`Web Socket Closed`)
        if (this.ws !== ws || this.manuallyStopped || this.isReconnecting || this.isSwitchingTransport) {
            return
        }
        this.scheduleAutoReconnect("websocket-closed")
    }

    private clearAutoReconnect(): void {
        if (this.autoReconnectTimer !== null) {
            window.clearTimeout(this.autoReconnectTimer)
            this.autoReconnectTimer = null
        }
    }

    private scheduleAutoReconnect(reason: string): void {
        if (this.manuallyStopped || this.isReconnecting || this.isSwitchingTransport || this.autoReconnectTimer !== null) {
            return
        }
        if (document.visibilityState !== "visible") {
            this.needsReconnectOnForeground = true
            return
        }
        this.needsReconnectOnForeground = false
        if (this.connectedAt !== null && performance.now() - this.connectedAt >= STABLE_CONNECTION_MS) {
            this.autoReconnectAttempts = 0
        }
        if (this.autoReconnectAttempts >= MAX_AUTO_RECONNECT_ATTEMPTS) {
            this.debugLog("Tried all configured transport options but no connection was possible", { type: "fatal" })
            return
        }
        const delay = AUTO_RECONNECT_DELAY_MS * 2 ** this.autoReconnectAttempts
        this.autoReconnectTimer = window.setTimeout(() => {
            this.autoReconnectTimer = null
            if (document.visibilityState !== "visible") {
                this.needsReconnectOnForeground = true
                return
            }
            this.autoReconnectAttempts++
            void this.reconnect(reason)
        }, delay)
    }

    async reconnect(reason = "manual"): Promise<void> {
        if (this.manuallyStopped || this.isReconnecting || this.isSwitchingTransport) {
            return
        }
        this.clearAutoReconnect()
        if (reason === "manual") {
            this.autoReconnectAttempts = 0
            this.transportOverride = null
            this.quality?.resetRecovery()
        }
        if (reason !== "adaptive-bitrate") this.qualityProbe = null
        this.isReconnecting = true
        this.needsReconnectOnForeground = false
        this.connectionGeneration++
        if (this.foregroundRecoveryTimer != null) {
            window.clearTimeout(this.foregroundRecoveryTimer)
            this.foregroundRecoveryTimer = null
        }

        this.debugLog(`Reconnecting stream (${reason})...`)
        this.eventTarget.dispatchEvent(new CustomEvent("stream-info", {
            detail: { type: "reconnecting", reason }
        }) as InfoEvent)

        this.resetVideoReadyState()

        if (this.transport) {
            const oldTransport = this.transport
            this.transport = null
            try {
                await oldTransport.close()
            } catch (error) {
                this.debugLog(`Failed to close old transport: ${error}`)
            }
        }

        this.wsSendBuffer.length = 0
        const oldWs = this.ws
        if (oldWs && (oldWs.readyState == WebSocket.OPEN || oldWs.readyState == WebSocket.CONNECTING)) {
            try {
                oldWs.close()
                await new Promise<void>((resolve) => {
                    const timeout = window.setTimeout(() => resolve(), 800)
                    oldWs.addEventListener("close", () => {
                        window.clearTimeout(timeout)
                        resolve()
                    }, { once: true })
                })
            } catch (_e) { }
        }

        await new Promise((resolve) => window.setTimeout(resolve, FALLBACK_RECONNECT_DELAY_MS))
        if (this.manuallyStopped) {
            this.isReconnecting = false
            return
        }

        try {
            this.ws = this.createControlWebSocket()
            this.sendInitMessage()
        } finally {
            this.isReconnecting = false
        }
    }

    handleForegroundReturn(): void {
        if (this.manuallyStopped || this.isReconnecting) {
            return
        }
        if (this.foregroundRecoveryTimer != null) {
            window.clearTimeout(this.foregroundRecoveryTimer)
            this.foregroundRecoveryTimer = null
        }

        if (this.videoRenderer && "resumePlayback" in this.videoRenderer && typeof (this.videoRenderer as any).resumePlayback === "function") {
            (this.videoRenderer as any).resumePlayback(false)
        }

        const wsClosed = !this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING
        if (this.needsReconnectOnForeground || wsClosed) {
            this.scheduleAutoReconnect("foreground-resume")
            return
        }

        if (this.transport instanceof WebRTCTransport) {
            const state = this.transport.getConnectionState()
            if (state === "failed" || state === "closed") {
                this.scheduleAutoReconnect(`webrtc-${state}`)
                return
            }
        }

        this.foregroundRecoveryTimer = window.setTimeout(() => {
            this.foregroundRecoveryTimer = null
            if (this.manuallyStopped || this.isReconnecting || document.visibilityState !== "visible") {
                return
            }
            if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
                this.scheduleAutoReconnect("foreground-ws-closed")
                return
            }
            if (this.transport instanceof WebRTCTransport) {
                const state = this.transport.getConnectionState()
                const iceState = this.transport.getIceConnectionState()
                if (state === "failed" || state === "closed" || state === "disconnected" || iceState === "failed" || iceState === "disconnected") {
                    this.scheduleAutoReconnect(`foreground-webrtc-${state ?? iceState}`)
                    return
                }
            }
            if (this.videoRenderer && "isPlaybackStalled" in this.videoRenderer && typeof (this.videoRenderer as any).isPlaybackStalled === "function" && (this.videoRenderer as any).isPlaybackStalled()) {
                if ("isTrackEnded" in this.videoRenderer && typeof (this.videoRenderer as any).isTrackEnded === "function" && (this.videoRenderer as any).isTrackEnded()) {
                    this.scheduleAutoReconnect("foreground-track-ended")
                    return
                }
                if ("resumePlayback" in this.videoRenderer && typeof (this.videoRenderer as any).resumePlayback === "function") {
                    (this.videoRenderer as any).resumePlayback(true)
                }
            }
        }, 1500)
    }
    private onError(event: Event) {
        this.debugLog(`Web Socket or WebRtcPeer Error`)

        console.error(`Web Socket or WebRtcPeer Error`, event)
    }

    private sendWsMessage(message: StreamClientMessage) {
        const raw = JSON.stringify(message)
        if (this.ws.readyState == WebSocket.OPEN) {
            this.ws.send(raw)
        } else {
            this.wsSendBuffer.push(raw)
        }
    }
    private onRawWsMessage(event: MessageEvent) {
        const message = event.data
        if (typeof message == "string") {
            const json = JSON.parse(message)

            this.onMessage(json)
        }
    }

    stop(): Promise<boolean> {
        this.manuallyStopped = true
        this.stopQualityMonitoring()
        this.stats.setTransport(null)
        this.clearAutoReconnect()
        if (this.foregroundRecoveryTimer != null) {
            window.clearTimeout(this.foregroundRecoveryTimer)
            this.foregroundRecoveryTimer = null
        }
        if (!this.sendGeneralMessage("Stop")) {
            return Promise.resolve(false)
        }

        // Wait for the message to get sent
        return new Promise((resolve, _reject) => {
            setTimeout(() => resolve(true), 100)
        })
    }

    // -- Class Api
    addInfoListener(listener: InfoEventListener) {
        this.eventTarget.addEventListener("stream-info", listener as EventListenerOrEventListenerObject)
    }
    removeInfoListener(listener: InfoEventListener) {
        this.eventTarget.removeEventListener("stream-info", listener as EventListenerOrEventListenerObject)
    }

    getInput(): StreamInput {
        return this.input
    }
    getStats(): StreamStats {
        return this.stats
    }

    getStreamerSize(): [number, number] {
        return this.streamerSize
    }
}

function createPrettyList(list: Array<string>): string {
    return `[${list.join(", ")}]`
}
