import "./polyfill/index.js"
import { Api, apiGetRole, getApi } from "./api.js";
import { Component } from "./component/index.js";
import { showNotification } from "./component/notification.js";
import { InfoEvent, Stream } from "./stream/index.js"
import { getModalBackground, Modal, showMessage, showModal } from "./component/modal/index.js";
import { getSidebarRoot, isSidebarExtended, setSidebar, setSidebarExtended, setSidebarStyle, Sidebar } from "./component/sidebar/index.js";
import { defaultStreamInputConfig, MouseMode, ScreenKeyboardSetVisibleEvent, StreamInputConfig } from "./stream/input.js";
import { getLocalStreamSettings, setLocalStreamSettings, Settings } from "./component/settings_menu.js";
import { SelectComponent } from "./component/input.js";
import { DetailedRole, LogMessageType, StreamCapabilities, StreamKeys, StreamPermissions } from "./api_bindings.js";
import { KeyboardModeEvent, KeyboardModeWillChangeEvent, ScreenKeyboard, TextEvent } from "./screen_keyboard.js";
import { FormModal } from "./component/modal/form.js";
import { streamStatsToText } from "./stream/stats.js";
import { adoptRoleDefaultLanguage, getCurrentLanguage, getTranslations } from "./i18n.js";
import { requestKeyboardLock } from "./iframe.js";

let I = getTranslations(getCurrentLanguage())

async function startApp() {
    const api = await getApi()

    const bootstrapRole = await apiGetRole(api, { id: null })
    adoptRoleDefaultLanguage(bootstrapRole.role.default_settings)
    I = getTranslations(getCurrentLanguage())

    const rootElement = document.getElementById("root");
    if (rootElement == null) {
        showNotification(I.stream.rootNotFound, "error")
        return;
    }

    // Get Host and App via Query
    const queryParams = new URLSearchParams(location.search)

    const hostIdStr = queryParams.get("hostId")
    const appIdStr = queryParams.get("appId")
    if (hostIdStr == null || appIdStr == null) {
        await showMessage(I.stream.missingHostOrApp)

        window.close()
        return
    }
    const hostId = Number.parseInt(hostIdStr)
    const appId = Number.parseInt(appIdStr)

    // event propagation on overlays
    const sidebarRoot = getSidebarRoot()
    if (sidebarRoot) {
        stopPropagationOn(sidebarRoot)
    }

    const modalBackground = getModalBackground()
    if (modalBackground) {
        stopPropagationOn(modalBackground)
    }

    // Start and Mount App
    const app = new ViewerApp(api, hostId, appId, bootstrapRole.role)
    app.mount(rootElement);

    (window as any)["app"] = app
}

// Prevent starting transition
window.requestAnimationFrame(() => {
    // Note: elements is a live array
    const elements = document.getElementsByClassName("prevent-start-transition")
    while (elements.length > 0) {
        elements.item(0)?.classList.remove("prevent-start-transition")
    }
})

startApp()

class ViewerApp implements Component {
    private api: Api

    private sidebar: ViewerSidebar

    private div = document.createElement("div")

    private statsDiv = document.createElement("div")
    private localTouchCursorDiv = document.createElement("div")
    private stream: Stream

    private inputConfig: StreamInputConfig = defaultStreamInputConfig()
    private previousMouseMode: MouseMode
    private autoEnterFullscreenOnStart: boolean = false
    private pendingAutoFullscreenPrompt: boolean = false
    private fullscreenPromptShown: boolean = false
    private fullscreenOnNextInteractionArmed: boolean = false
    private pendingAutoFullscreenTouchGesture: boolean = false
    private pendingAutoFullscreenMouseGesture: boolean = false
    private manualFullscreenExitRequested: boolean = false
    private toggleFullscreenWithKeybind: boolean = false
    private hasShownFullscreenEscapeWarning = false
    private hasShownImmersiveFullscreenHint = false
    private keyboardViewportBaselineHeight: number | null = null
    private streamVideoTopOffsetPx: number = 0
    private lastForegroundRecoveryAt: number = 0
    private muteClientAudio: boolean = false
    private streamZoom: number = 100
    private streamFillScreen: boolean = false
    private streamPanXRatio: number = 0
    private streamPanYRatio: number = 0
    private streamEffectiveZoom: number = 1

    constructor(api: Api, hostId: number, appId: number, bootstrapRole: DetailedRole) {
        this.api = api

        const settings = getLocalStreamSettings(bootstrapRole.default_settings)
        this.muteClientAudio = Boolean(settings.muteClientAudio)
        try {
            if ("audioSession" in navigator && (navigator as any).audioSession) {
                (navigator as any).audioSession.type = this.muteClientAudio ? "ambient" : "auto"
            }
        } catch (_e) { }
        this.streamZoom = Math.min(200, Math.max(100, Number(settings.streamZoom) || 100))
        this.streamFillScreen = Boolean(settings.streamFillScreen)
        this.streamPanXRatio = 0
        this.streamPanYRatio = 0
        this.streamEffectiveZoom = 1
        Object.assign(this.inputConfig, {
            mouseMode: settings.mouseMode,
            mouseScrollMode: settings.mouseScrollMode,
            touchMode: settings.touchMode,
            localCursorSensitivity: settings.localCursorSensitivity,
            controllerConfig: settings.controllerConfig
        })

        // Configure sidebar
        this.sidebar = new ViewerSidebar(this)
        setSidebar(this.sidebar)

        // Configure stats element
        this.statsDiv.hidden = true
        this.statsDiv.classList.add("video-stats")
        this.localTouchCursorDiv.hidden = true
        this.localTouchCursorDiv.classList.add("local-touch-cursor")

        setInterval(() => {
            // Update stats display every 100ms
            const stats = this.getStream()?.getStats()
            if (stats && stats.isEnabled()) {
                this.statsDiv.hidden = false

                const text = streamStatsToText(stats.getCurrentStats())
                this.statsDiv.innerText = text
            } else {
                this.statsDiv.hidden = true
            }
        }, 100)
        this.div.appendChild(this.statsDiv)
        this.div.appendChild(this.localTouchCursorDiv)

        // Configure stream
        this.previousMouseMode = this.inputConfig.mouseMode

        const dpr = Math.max(1, window.devicePixelRatio || 1)
        const rawWidth = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0)
        const rawHeight = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0)
        const browserWidth = Math.max(2, Math.round((rawWidth * dpr) / 2) * 2)
        const browserHeight = Math.max(2, Math.round((rawHeight * dpr) / 2) * 2)

        this.autoEnterFullscreenOnStart = settings.enterFullscreenOnStreamStart
        this.toggleFullscreenWithKeybind = settings.toggleFullscreenWithKeybind

        this.stream = new Stream(this.api, hostId, appId, settings, [browserWidth, browserHeight], bootstrapRole.permissions)
        this.startStream(hostId, appId, bootstrapRole.permissions, settings, [browserWidth, browserHeight])
        this.updateStreamTransform()

        // Configure input
        const inputElement = document.getElementById("input")
        if (inputElement instanceof HTMLTextAreaElement) {
            this.resetInputTrap(inputElement)
            inputElement.addEventListener("input", () => {
                this.resetInputTrap(inputElement)
            })
        }
        window.addEventListener("keydown", (event) => {
            if (!this.shouldIgnoreGlobalKeyboardEvent(event)) {
                this.onKeyDown(event)
            }
        }, { capture: true, passive: false })
        window.addEventListener("keyup", (event) => {
            if (!this.shouldIgnoreGlobalKeyboardEvent(event)) {
                this.onKeyUp(event)
            }
        }, { capture: true, passive: false })
        window.addEventListener("paste", (event) => {
            if (!this.shouldIgnoreGlobalKeyboardEvent(event)) {
                this.onPaste(event)
            }
        }, { capture: true })

        this.addListeners(document)
        if (inputElement) {
            this.addListeners(inputElement)
        }

        window.addEventListener("blur", () => {
            this.stream.getInput().raiseAllKeys()
        })
        window.addEventListener("focus", () => {
            this.onForegroundReturn()
        })
        window.addEventListener("pageshow", () => {
            this.onForegroundReturn()
        })
        document.addEventListener("focusout", (event) => {
            if (!event.relatedTarget) {
                this.stream.getInput().raiseAllKeys()
            }
        })
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState !== "visible") {
                this.stream.getInput().raiseAllKeys()
            } else {
                this.onForegroundReturn()
            }
        })

        document.addEventListener("pointerlockchange", this.onPointerLockChange.bind(this))
        document.addEventListener("fullscreenchange", this.onFullscreenChange.bind(this))
        document.addEventListener("webkitfullscreenchange", this.onFullscreenChange.bind(this))
        window.addEventListener("resize", () => this.updateStreamTransform())
        window.addEventListener("orientationchange", () => window.setTimeout(() => this.updateStreamTransform(), 100))
        if (window.visualViewport) {
            window.visualViewport.addEventListener("resize", () => this.updateStreamTransform())
        }

        window.addEventListener("gamepadconnected", this.onGamepadConnect.bind(this))
        window.addEventListener("gamepaddisconnected", this.onGamepadDisconnect.bind(this))
        // Connect all gamepads
        for (const gamepad of navigator.getGamepads()) {
            if (gamepad != null) {
                this.onGamepadAdd(gamepad)
            }
        }
    }
    private addListeners(element: GlobalEventHandlers) {
        element.addEventListener("mousedown", this.onMouseButtonDown.bind(this), { passive: false })
        element.addEventListener("mouseup", this.onMouseButtonUp.bind(this), { passive: false })
        element.addEventListener("mousemove", this.onMouseMove.bind(this), { passive: false })
        element.addEventListener("wheel", this.onMouseWheel.bind(this), { passive: false })
        element.addEventListener("contextmenu", this.onContextMenu.bind(this), { passive: false })

        element.addEventListener("touchstart", this.onTouchStart.bind(this), { passive: false })
        element.addEventListener("touchend", this.onTouchEnd.bind(this), { passive: false })
        element.addEventListener("touchcancel", this.onTouchCancel.bind(this), { passive: false })
        element.addEventListener("touchmove", this.onTouchMove.bind(this), { passive: false })
    }

    private async startStream(hostId: number, appId: number, permissions: StreamPermissions, settings: Settings, browserSize: [number, number]) {
        setSidebarStyle({
            edge: settings.sidebarEdge,
        })

        // Add app info listener
        this.stream.addInfoListener(this.onInfo.bind(this))

        // Create connection info modal
        const connectionInfo = new ConnectionInfoModal()
        const connectionInfoListener = connectionInfo.onInfo.bind(connectionInfo)
        this.stream.addInfoListener(connectionInfoListener)
        void showModal(connectionInfo).then(async () => {
            this.stream.removeInfoListener(connectionInfoListener)
            if (this.autoEnterFullscreenOnStart && this.pendingAutoFullscreenPrompt && !this.fullscreenPromptShown && !this.isFullscreen() && !this.isStandaloneMode()) {
                this.fullscreenPromptShown = true
                this.pendingAutoFullscreenPrompt = false
                this.armFullscreenOnNextInteraction()
            }
        })

        // Start animation frame loop
        this.onTouchUpdate()
        this.onGamepadUpdate()

        this.stream.getInput().addScreenKeyboardVisibleEvent(this.onScreenKeyboardSetVisible.bind(this))

        this.stream.mount(this.div)

        if (this.autoEnterFullscreenOnStart && !this.isStandaloneMode()) {
            this.pendingAutoFullscreenPrompt = true
        }
    }

    private async onInfo(event: InfoEvent) {
        const data = event.detail

        if (data.type == "app") {
            const app = data.app

            document.title = `Stream: ${app.title}`
        } else if (data.type == "connectionComplete") {
            this.sidebar.onCapabilitiesChange(data.capabilities)
            this.updateStreamTransform()
        } else if (data.type == "videoReady") {
            this.updateStreamTransform()
        } else if (data.type == "reconnecting") {
            showNotification(I.stream.reconnecting, "info")
        }
    }

    private onForegroundReturn() {
        if (document.visibilityState === "hidden") {
            return
        }
        const now = performance.now()
        if (now - this.lastForegroundRecoveryAt < 250) {
            return
        }
        this.lastForegroundRecoveryAt = now
        this.stream.getInput().raiseAllKeys()
        this.stream.handleForegroundReturn()
    }

    private resetInputTrap(inputElement: HTMLTextAreaElement) {
        const sentinel = " \n \n "
        if (inputElement.value !== sentinel) {
            inputElement.value = sentinel
        }
        try {
            inputElement.setSelectionRange(2, 2)
        } catch (_e) { }
    }

    private shouldIgnoreGlobalKeyboardEvent(event: Event): boolean {
        const modalOverlay = getModalBackground()
        if (modalOverlay && !modalOverlay.classList.contains("modal-disabled")) {
            return true
        }
        const sidebarRoot = getSidebarRoot()
        if (isSidebarExtended() && sidebarRoot && event.target instanceof Node && sidebarRoot.contains(event.target)) {
            return true
        }
        if (this.sidebar.getScreenKeyboard().isVisible() && event.target === this.sidebar.getScreenKeyboard().getHiddenElement()) {
            return true
        }
        return false
    }

    focusInput() {
        if (this.stream.getInput().getCurrentPredictedTouchAction() != "screenKeyboard" && !this.sidebar.getScreenKeyboard().isVisible()) {
            const inputElement = document.getElementById("input")
            if (inputElement instanceof HTMLElement) {
                if (document.activeElement !== inputElement) {
                    inputElement.focus({ preventScroll: true })
                }
                if (inputElement instanceof HTMLTextAreaElement) {
                    this.resetInputTrap(inputElement)
                }
            }
        }
    }

    onUserInteraction() {
        this.focusInput()

        this.stream.getVideoRenderer()?.onUserInteraction()
        this.stream.getAudioPlayer()?.onUserInteraction()
    }
    private armFullscreenOnNextInteraction() {
        if (this.autoEnterFullscreenOnStart) {
            this.fullscreenOnNextInteractionArmed = true
        }
    }
    private consumeAutoFullscreenInteraction(): boolean {
        if (!this.fullscreenOnNextInteractionArmed || this.isFullscreen()) {
            return false
        }

        this.fullscreenOnNextInteractionArmed = false
        void this.requestFullscreen().then(() => {
            if (!this.isFullscreen()) {
                this.armFullscreenOnNextInteraction()
            }
        })
        return true
    }
    private beginAutoFullscreenTouchGesture(): boolean {
        if (!this.fullscreenOnNextInteractionArmed || this.isFullscreen()) {
            return false
        }

        this.pendingAutoFullscreenTouchGesture = true
        return true
    }
    private consumeAutoFullscreenTouchGesture(): boolean {
        if (!this.pendingAutoFullscreenTouchGesture) {
            return false
        }

        this.pendingAutoFullscreenTouchGesture = false
        return this.consumeAutoFullscreenInteraction()
    }
    private onScreenKeyboardSetVisible(event: ScreenKeyboardSetVisibleEvent) {
        console.info(event.detail)
        const screenKeyboard = this.sidebar.getScreenKeyboard()

        const newShown = event.detail.visible
        if (newShown != screenKeyboard.isVisible()) {
            if (newShown) {
                screenKeyboard.show()
            } else {
                screenKeyboard.hide()
            }
        }
    }

    // Input
    getInputConfig(): StreamInputConfig {
        return this.inputConfig
    }
    setInputConfig(config: StreamInputConfig) {
        Object.assign(this.inputConfig, config)

        this.stream.getInput().setConfig(this.inputConfig)
        this.renderLocalTouchCursor()
    }

    // Keyboard
    onKeyDown(event: KeyboardEvent) {
        this.onUserInteraction()

        console.debug(event)
        if (event.shiftKey && event.ctrlKey && event.code == "KeyV") {
            // We are likely pasting -> don't send keys
        } else if (event.code == "F11") {
            // Allow manual fullscreen
        } else {
            event.preventDefault()
            this.stream.getInput().onKeyDown(event)
        }

        event.stopPropagation()
    }

    private isTogglingFullscreenWithKeybind: "waitForCtrl" | "makingFullscreen" | "none" = "none"
    onKeyUp(event: KeyboardEvent) {
        this.onUserInteraction()

        event.preventDefault()
        this.stream.getInput().onKeyUp(event)
        event.stopPropagation()

        if (this.toggleFullscreenWithKeybind && this.isTogglingFullscreenWithKeybind == "none" && event.ctrlKey && event.shiftKey && event.code == "KeyI") {
            this.isTogglingFullscreenWithKeybind = "waitForCtrl"
        }
        if (this.isTogglingFullscreenWithKeybind == "waitForCtrl" && (event.code == "ControlRight" || event.code == "ControlLeft")) {
            this.isTogglingFullscreenWithKeybind = "makingFullscreen";

            (async () => {
                if (this.isFullscreen()) {
                    await this.exitPointerLock()
                    await this.exitFullscreen()
                } else {
                    await this.requestFullscreen()
                    await this.requestPointerLock()
                }

                this.isTogglingFullscreenWithKeybind = "none"
            })()
        }
    }

    onPaste(event: ClipboardEvent) {
        this.onUserInteraction()

        this.stream.getInput().onPaste(event)

        event.stopPropagation()
    }

    // Mouse
    onMouseButtonDown(event: MouseEvent) {
        if (this.consumeAutoFullscreenInteraction()) {
            this.pendingAutoFullscreenMouseGesture = true
            event.preventDefault()
            event.stopPropagation()
            return
        }

        this.onUserInteraction()

        event.preventDefault()
        this.stream.getInput().onMouseDown(event, this.getStreamRect());

        event.stopPropagation()
    }
    onMouseButtonUp(event: MouseEvent) {
        if (this.pendingAutoFullscreenMouseGesture) {
            this.pendingAutoFullscreenMouseGesture = false
            event.preventDefault()
            event.stopPropagation()
            return
        }

        this.onUserInteraction()

        event.preventDefault()
        this.stream.getInput().onMouseUp(event)

        event.stopPropagation()
    }
    onMouseMove(event: MouseEvent) {
        if (this.pendingAutoFullscreenMouseGesture) {
            event.preventDefault()
            event.stopPropagation()
            return
        }

        event.preventDefault()
        this.stream.getInput().onMouseMove(event, this.getStreamRect())

        event.stopPropagation()
    }
    onMouseWheel(event: WheelEvent) {
        event.preventDefault()
        this.stream.getInput().onMouseWheel(event)

        event.stopPropagation()
    }
    onContextMenu(event: MouseEvent) {
        event.preventDefault()

        event.stopPropagation()
    }

    // Touch
    onTouchStart(event: TouchEvent) {
        if (this.beginAutoFullscreenTouchGesture()) {
            event.preventDefault()
            event.stopPropagation()
            return
        }

        this.onUserInteraction()

        event.preventDefault()
        this.stream.getInput().onTouchStart(event, this.getStreamRect())

        event.stopPropagation()
    }
    onTouchEnd(event: TouchEvent) {
        if (this.consumeAutoFullscreenTouchGesture()) {
            event.preventDefault()
            event.stopPropagation()
            return
        }

        this.onUserInteraction()

        event.preventDefault()
        this.stream.getInput().onTouchEnd(event, this.getStreamRect())

        event.stopPropagation()
    }
    onTouchCancel(event: TouchEvent) {
        if (this.pendingAutoFullscreenTouchGesture) {
            this.pendingAutoFullscreenTouchGesture = false
            event.preventDefault()
            event.stopPropagation()
            return
        }

        this.pendingAutoFullscreenTouchGesture = false

        this.onUserInteraction()

        event?.preventDefault()
        this.stream.getInput().onTouchCancel(event, this.getStreamRect())

        event.stopPropagation()
    }
    onTouchUpdate() {
        this.stream.getInput().onTouchUpdate(this.getStreamRect())
        this.updateKeyboardViewportVideoOffset()
        this.renderLocalTouchCursor()

        window.requestAnimationFrame(this.onTouchUpdate.bind(this))
    }
    onTouchMove(event: TouchEvent) {
        if (this.pendingAutoFullscreenTouchGesture) {
            event.preventDefault()
            event.stopPropagation()
            return
        }

        event.preventDefault()
        this.stream.getInput().onTouchMove(event, this.getStreamRect())

        event.stopPropagation()
    }

    // Gamepad
    onGamepadConnect(event: GamepadEvent) {
        this.onGamepadAdd(event.gamepad)
    }
    onGamepadAdd(gamepad: Gamepad) {
        this.stream.getInput().onGamepadConnect(gamepad)
    }
    onGamepadDisconnect(event: GamepadEvent) {
        this.stream.getInput().onGamepadDisconnect(event)
    }
    onGamepadUpdate() {
        this.stream.getInput().onGamepadUpdate()

        window.requestAnimationFrame(this.onGamepadUpdate.bind(this))
    }

    // Fullscreen
    isStandaloneMode(): boolean {
        return window.matchMedia("(display-mode: standalone)").matches || (navigator as any).standalone === true
    }
    private getFullscreenElement(): Element | null {
        return document.fullscreenElement || (document as any).webkitFullscreenElement || null
    }
    private isNativeFullscreen(): boolean {
        return Boolean(this.getFullscreenElement())
    }
    private isImmersiveFullscreen(): boolean {
        return document.documentElement.classList.contains("stream-immersive")
    }
    private tryEnterNativeFullscreen(): Promise<boolean> {
        const targets = [document.documentElement, document.body].filter(Boolean) as Array<HTMLElement>
        for (const target of targets) {
            if (typeof target.requestFullscreen === "function") {
                try {
                    return Promise.resolve(target.requestFullscreen({ navigationUI: "hide" }))
                        .then(() => Boolean(this.getFullscreenElement()))
                        .catch(() => {
                            try {
                                return Promise.resolve(target.requestFullscreen())
                                    .then(() => Boolean(this.getFullscreenElement()))
                                    .catch(() => false)
                            } catch (_e) {
                                return false
                            }
                        })
                } catch (_e) { }
            }
            if (typeof (target as any).webkitRequestFullscreen === "function") {
                try {
                    (target as any).webkitRequestFullscreen()
                    return new Promise<boolean>((resolve) => {
                        window.setTimeout(() => resolve(Boolean(this.getFullscreenElement())), 120)
                    })
                } catch (_e) { }
            }
        }
        return Promise.resolve(false)
    }
    private async promptAutoFullscreen() {
        await showModal(new AutoFullscreenModal(this.requestFullscreen.bind(this)))
    }
    async requestFullscreen(showEscapeWarning: boolean = true) {
        const nativePromise = !this.isNativeFullscreen() ? this.tryEnterNativeFullscreen() : Promise.resolve(true)
        this.focusInput()
        const nativeEntered = await nativePromise
        if (!nativeEntered) {
            document.documentElement.classList.add("stream-immersive")
            window.scrollTo(0, 1)
            if (!this.hasShownImmersiveFullscreenHint) {
                this.hasShownImmersiveFullscreenHint = true
                if (this.isStandaloneMode()) {
                    showNotification(I.stream.fullscreenStandaloneHint, "info")
                } else {
                    showNotification(I.stream.fullscreenImmersiveHint, "info")
                }
            }
        } else {
            document.documentElement.classList.remove("stream-immersive")
            try {
                await requestKeyboardLock()
                if (showEscapeWarning && !this.hasShownFullscreenEscapeWarning) {
                    showNotification(I.stream.fullscreenEscapeHint, "info")
                    this.hasShownFullscreenEscapeWarning = true
                }
            } catch (e) {
                console.warn("Keyboard lock failed, skipping notification.", e)
            }
        }

        if (this.getStream()?.getInput().getConfig().mouseMode == "relative") {
            await this.requestPointerLock()
        }

        try {
            if (screen && "orientation" in screen) {
                const orientation = screen.orientation

                if ("lock" in orientation && typeof orientation.lock == "function") {
                    await (orientation as any).lock("landscape")
                }
            }
        } catch (e) {
            console.warn("failed to set orientation to landscape", e)
        }
        this.updateStreamTransform()
        this.sidebar.updateFullscreenButton()
    }
    async exitFullscreen() {
        document.documentElement.classList.remove("stream-immersive")
        if ("keyboard" in navigator && navigator.keyboard && "unlock" in navigator.keyboard) {
            await navigator.keyboard.unlock()
        }

        if (this.getFullscreenElement()) {
            if ("exitFullscreen" in document && typeof document.exitFullscreen == "function") {
                await document.exitFullscreen()
            } else if ("webkitExitFullscreen" in document && typeof (document as any).webkitExitFullscreen == "function") {
                (document as any).webkitExitFullscreen()
            }
        }
        this.updateStreamTransform()
        this.sidebar.updateFullscreenButton()
    }
    isFullscreen(): boolean {
        return this.isNativeFullscreen() || this.isImmersiveFullscreen()
    }
    private async onFullscreenChange() {
        if (this.isFullscreen()) {
            this.fullscreenOnNextInteractionArmed = false
            this.pendingAutoFullscreenTouchGesture = false
            this.pendingAutoFullscreenMouseGesture = false
            this.manualFullscreenExitRequested = false
        } else {
            const manualExit = this.manualFullscreenExitRequested
            this.manualFullscreenExitRequested = false

            if (this.autoEnterFullscreenOnStart && !manualExit && !this.isStandaloneMode()) {
                this.armFullscreenOnNextInteraction()
            }
        }

        this.checkFullyImmersed()
        this.updateStreamTransform()
        this.sidebar.updateFullscreenButton()
    }
    markManualFullscreenExitRequested() {
        this.manualFullscreenExitRequested = true
    }

    // Pointer Lock
    async requestPointerLock(errorIfNotFound: boolean = false) {
        this.previousMouseMode = this.inputConfig.mouseMode

        const inputElement = document.getElementById("input") as HTMLDivElement

        if (inputElement && "requestPointerLock" in inputElement && typeof inputElement.requestPointerLock == "function") {
            this.focusInput()

            this.inputConfig.mouseMode = "relative"
            this.setInputConfig(this.inputConfig)

            setSidebarExtended(false)

            const onLockError = () => {
                document.removeEventListener("pointerlockerror", onLockError)

                // Fallback: try to request pointer lock without options
                inputElement.requestPointerLock()
            }

            document.addEventListener("pointerlockerror", onLockError, { once: true })

            try {
                let promise = inputElement.requestPointerLock({
                    unadjustedMovement: true
                })

                if (promise) {
                    await promise
                } else {
                    inputElement.requestPointerLock()
                }
            } catch (error) {
                // Some platforms do not support unadjusted movement. If you
                // would like PointerLock anyway, request again.
                if (error instanceof Error && error.name == "NotSupportedError") {
                    inputElement.requestPointerLock()
                } else {
                    throw error
                }
            } finally {
                document.removeEventListener("pointerlockerror", onLockError)
            }

        } else if (errorIfNotFound) {
            await showMessage(I.stream.pointerLockUnsupported)
        }
    }
    async exitPointerLock() {
        if ("exitPointerLock" in document && typeof document.exitPointerLock == "function") {
            document.exitPointerLock()
        }
    }
    private onPointerLockChange() {
        this.checkFullyImmersed()

        if (!document.pointerLockElement) {
            this.inputConfig.mouseMode = this.previousMouseMode
            this.setInputConfig(this.inputConfig)
        }
    }

    // -- Fully immersed Fullscreen -> Fullscreen API + Pointer Lock
    private checkFullyImmersed() {
        if ("pointerLockElement" in document && document.pointerLockElement &&
            this.getFullscreenElement()) {
            // We're fully immersed -> remove sidebar
            setSidebar(null)
        } else {
            setSidebar(this.sidebar)
        }
    }
    // -- Stream Display Zoom & Pan
    getStreamZoom(): number {
        return this.streamZoom
    }
    isStreamFillScreen(): boolean {
        return this.streamFillScreen
    }
    getStreamPan(): { x: number, y: number } {
        return { x: this.streamPanXRatio, y: this.streamPanYRatio }
    }
    getStreamEffectiveZoom(): number {
        return this.streamEffectiveZoom
    }
    setStreamZoom(zoomPercent: number, persist: boolean = true) {
        const parsed = Number(zoomPercent)
        this.streamZoom = Number.isFinite(parsed) ? Math.min(200, Math.max(100, Math.round(parsed))) : 100
        this.updateStreamTransform()
        if (persist) {
            this.persistDisplaySettings()
        }
    }
    setStreamFillScreen(fill: boolean, persist: boolean = true) {
        this.streamFillScreen = Boolean(fill)
        this.updateStreamTransform()
        if (persist) {
            this.persistDisplaySettings()
        }
    }
    setStreamPan(xRatio: number, yRatio: number) {
        this.streamPanXRatio = Math.min(1, Math.max(-1, Number(xRatio) || 0))
        this.streamPanYRatio = Math.min(1, Math.max(-1, Number(yRatio) || 0))
        this.updateStreamTransform()
    }
    resetStreamDisplay(persist: boolean = true) {
        this.streamZoom = 100
        this.streamFillScreen = false
        this.streamPanXRatio = 0
        this.streamPanYRatio = 0
        this.updateStreamTransform()
        if (persist) {
            this.persistDisplaySettings()
        }
    }
    private persistDisplaySettings() {
        try {
            const raw = localStorage.getItem("mlSettings")
            const current = raw ? JSON.parse(raw) : {}
            current.streamZoom = this.streamZoom
            current.streamFillScreen = this.streamFillScreen
            current._displayPersistFixed = true
            setLocalStreamSettings(current)
        } catch (_e) { }
    }
    isClientAudioMuted(): boolean {
        return this.muteClientAudio
    }
    setClientAudioMuted(muted: boolean) {
        const nextMuted = Boolean(muted)
        this.muteClientAudio = nextMuted
        this.persistClientAudioSetting(nextMuted)
        const result = this.stream ? this.stream.setClientAudioMuted(nextMuted) : { needsReload: false }
        if (result.needsReload) {
            showNotification(I.stream.browserAudioReloadHint, "info")
        }
        this.sidebar.updateAudioMuteButton()
    }
    private persistClientAudioSetting(muted: boolean) {
        try {
            const raw = localStorage.getItem("mlSettings")
            const current = raw ? JSON.parse(raw) : {}
            current.muteClientAudio = Boolean(muted)
            setLocalStreamSettings(current)
        } catch (_e) { }
    }
    private getVideoDimensions(): [number, number] {
        const renderer = this.stream?.getVideoRenderer()
        if (renderer && "getEffectiveVideoSize" in renderer && typeof (renderer as any).getEffectiveVideoSize === "function") {
            const size = (renderer as any).getEffectiveVideoSize()
            if (size && size[0] > 0 && size[1] > 0) {
                return size
            }
        }
        const fallback = this.stream?.getStreamerSize()
        if (fallback && fallback[0] > 0 && fallback[1] > 0) {
            return fallback
        }
        return [16, 9]
    }
    updateStreamTransform() {
        const vv = window.visualViewport
        const vw = vv ? vv.width : (document.documentElement.clientWidth || window.innerWidth || 0)
        const vh = vv ? vv.height : (document.documentElement.clientHeight || window.innerHeight || 0)
        const [videoW, videoH] = this.getVideoDimensions()
        let coverMultiplier = 1
        let baseW = vw
        let baseH = vh
        if (vw > 0 && vh > 0 && videoW > 0 && videoH > 0) {
            const containScale = Math.min(vw / videoW, vh / videoH)
            const coverScale = Math.max(vw / videoW, vh / videoH)
            baseW = videoW * containScale
            baseH = videoH * containScale
            if (this.streamFillScreen && containScale > 0) {
                coverMultiplier = coverScale / containScale
            }
        }
        const userZoom = Math.min(2, Math.max(1, this.streamZoom / 100))
        const effectiveZoom = coverMultiplier * userZoom
        this.streamEffectiveZoom = effectiveZoom
        const scaledW = baseW * effectiveZoom
        const scaledH = baseH * effectiveZoom
        const maxPanX = Math.max(0, (scaledW - vw) / 2)
        const maxPanY = Math.max(0, (scaledH - vh) / 2)
        if (maxPanX <= 0.5 && this.streamPanXRatio !== 0) {
            this.streamPanXRatio = 0
        }
        if (maxPanY <= 0.5 && this.streamPanYRatio !== 0) {
            this.streamPanYRatio = 0
        }
        const panPxX = maxPanX > 0.5 ? -this.streamPanXRatio * maxPanX : 0
        const panPxY = maxPanY > 0.5 ? -this.streamPanYRatio * maxPanY : 0
        document.documentElement.style.setProperty("--stream-zoom", effectiveZoom.toFixed(4))
        document.documentElement.style.setProperty("--stream-pan-x", `${panPxX.toFixed(1)}px`)
        document.documentElement.style.setProperty("--stream-pan-y", `${panPxY.toFixed(1)}px`)
        this.renderLocalTouchCursor()
        this.sidebar?.syncZoomControls(maxPanX > 1, maxPanY > 1)
    }

    private renderLocalTouchCursor() {
        const localCursorState = this.stream.getInput().getLocalCursorState()
        if (!localCursorState?.visible) {
            this.localTouchCursorDiv.hidden = true
            return
        }

        const rect = this.getStreamRect()
        if (rect.width <= 0 || rect.height <= 0) {
            this.localTouchCursorDiv.hidden = true
            return
        }

        this.localTouchCursorDiv.hidden = false
        this.localTouchCursorDiv.style.left = `${rect.left + localCursorState.x * rect.width}px`
        this.localTouchCursorDiv.style.top = `${rect.top + localCursorState.y * rect.height}px`
    }

    onScreenKeyboardModeWillChange(event: KeyboardModeWillChangeEvent) {
        if (event.detail.enabled) {
            this.captureKeyboardViewportBaseline()
        }
    }

    private captureKeyboardViewportBaseline() {
        this.keyboardViewportBaselineHeight = window.visualViewport?.height ?? null
        this.streamVideoTopOffsetPx = 0
        this.applyStreamVideoTopOffset()
        this.updateKeyboardFloatingButtonPosition()
    }
    resetKeyboardViewportVideoOffset() {
        this.keyboardViewportBaselineHeight = null
        this.streamVideoTopOffsetPx = 0
        this.applyStreamVideoTopOffset()
        this.resetKeyboardFloatingButtonPosition()
    }
    private updateKeyboardViewportVideoOffset() {
        this.updateKeyboardFloatingButtonPosition()

        const screenKeyboard = this.sidebar.getScreenKeyboard()
        const visualViewport = window.visualViewport
        const baselineHeight = this.keyboardViewportBaselineHeight
        const localCursorState = this.stream.getInput().getLocalCursorState()

        if (!screenKeyboard.isVisible() || !visualViewport || baselineHeight == null) {
            if (this.streamVideoTopOffsetPx != 0 && !screenKeyboard.isVisible()) {
                this.resetKeyboardViewportVideoOffset()
            }
            return
        }

        const viewportShrink = baselineHeight - visualViewport.height
        if (viewportShrink < 80) {
            if (this.streamVideoTopOffsetPx != 0) {
                this.streamVideoTopOffsetPx = 0
                this.applyStreamVideoTopOffset()
            }
            return
        }

        const streamRect = this.getStreamRect()
        if (streamRect.width <= 0 || streamRect.height <= 0) {
            return
        }

        const visibleTop = visualViewport.offsetTop
        const visibleBottom = visualViewport.offsetTop + visualViewport.height

        let newTopOffsetPx = this.streamVideoTopOffsetPx
        if (localCursorState.visible) {
            let delta = 0

            const safeMargin = Math.min(100, visualViewport.height * 0.25)
            const cursorY = streamRect.top + localCursorState.y * streamRect.height

            if (cursorY < visibleTop + safeMargin) {
                delta = visibleTop + safeMargin - cursorY
            } else if (cursorY > visibleBottom - safeMargin) {
                delta = visibleBottom - safeMargin - cursorY
            }

            newTopOffsetPx += delta
        } else {
            const screenTopToVideoTop = visualViewport.height - streamRect.height
            if (screenTopToVideoTop > 0) {
                newTopOffsetPx = visibleTop - screenTopToVideoTop
            }
        }

        if (Math.abs(newTopOffsetPx - this.streamVideoTopOffsetPx) >= 1) {
            this.streamVideoTopOffsetPx = newTopOffsetPx
            this.applyStreamVideoTopOffset()
        }
    }
    private applyStreamVideoTopOffset() {
        if (Math.abs(this.streamVideoTopOffsetPx) < 0.5) {
            document.documentElement.style.removeProperty("--stream-video-top")
            return
        }

        document.documentElement.style.setProperty("--stream-video-top", `calc(50% + ${this.streamVideoTopOffsetPx}px)`)
    }
    private updateKeyboardFloatingButtonPosition() {
        const screenKeyboard = this.sidebar.getScreenKeyboard()
        const visualViewport = window.visualViewport
        if (!screenKeyboard.isVisible() || !visualViewport) {
            this.resetKeyboardFloatingButtonPosition()
            return
        }

        const bottomInset = Math.min(16, visualViewport.height * 0.08)
        const buttonTop = visualViewport.offsetTop + visualViewport.height - bottomInset
        document.documentElement.style.setProperty("--stream-keyboard-button-top", `${buttonTop}px`)
    }
    private resetKeyboardFloatingButtonPosition() {
        document.documentElement.style.removeProperty("--stream-keyboard-button-top")
    }

    mount(parent: HTMLElement): void {
        parent.appendChild(this.div)
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.div)
    }

    getStreamRect(): DOMRect {
        // The bounding rect of the videoElement or canvasElement can be bigger than the actual video
        // -> We need to correct for this when sending positions, else positions are wrong
        return this.stream.getVideoRenderer()?.getStreamRect() ?? new DOMRect()
    }
    getStream(): Stream | null {
        return this.stream
    }
}

class ConnectionInfoModal implements Modal<void> {

    private eventTarget = new EventTarget()

    private root = document.createElement("div")

    private textTy: LogMessageType | null = null
    private text = document.createElement("p")

    private options = document.createElement("div")
    private debugDetailButton = document.createElement("button")
    private closeButton = document.createElement("button")

    private debugDetail = "" // We store this seperate because line breaks don't work when the element is not mounted on the dom
    private debugDetailDisplay = document.createElement("div")

    constructor() {
        this.root.classList.add("modal-video-connect")

        this.text.innerText = I.stream.connecting
        this.root.appendChild(this.text)

        this.root.appendChild(this.options)
        this.options.classList.add("modal-video-connect-options")

        this.debugDetailButton.innerText = I.stream.showLogs
        this.debugDetailButton.addEventListener("click", this.onDebugDetailClick.bind(this))
        this.options.appendChild(this.debugDetailButton)

        this.closeButton.innerText = I.stream.close
        this.closeButton.addEventListener("click", this.onClose.bind(this))
        this.options.appendChild(this.closeButton)

        this.debugDetailDisplay.classList.add("textlike")
        this.debugDetailDisplay.classList.add("modal-video-connect-debug")
    }

    private onDebugDetailClick() {
        let debugDetailCurrentlyShown = this.root.contains(this.debugDetailDisplay)

        if (debugDetailCurrentlyShown) {
            this.debugDetailButton.innerText = I.stream.showLogs
            this.root.removeChild(this.debugDetailDisplay)
        } else {
            this.debugDetailButton.innerText = I.stream.hideLogs
            this.root.appendChild(this.debugDetailDisplay)
            this.debugDetailDisplay.innerText = this.debugDetail
        }
    }

    private debugLog(line: string) {
        this.debugDetail += `${line}\n`
        this.debugDetailDisplay.innerText = this.debugDetail
        console.info(`[Stream]: ${line}`)
    }

    onInfo(event: InfoEvent) {
        const data = event.detail

        if (data.type == "connectionComplete") {
            const text = I.stream.connectionComplete
            this.text.innerText = text
            this.debugLog(text)
        } else if (data.type == "videoReady") {

            this.eventTarget.dispatchEvent(new Event("ml-connected"))
        } else if (data.type == "addDebugLine") {
            const message = data.line.trim()
            if (message) {
                this.debugLog(message)

                if (!this.textTy) {
                    this.text.innerText = message
                    this.textTy = data.additional?.type ?? null
                } else if (data.additional?.type == "fatalDescription" || data.additional?.type == "ifErrorDescription") {
                    if (this.text.innerText) {
                        this.text.innerText += "\n" + message
                    } else {
                        this.text.innerText = message
                    }
                    this.textTy = data.additional.type
                }
            }

            if (data.additional?.type == "fatal" || data.additional?.type == "fatalDescription") {
                showModal(this)
            } else if (data.additional?.type == "informError") {
                showNotification(data.line)
            }
        } else if (data.type == "serverMessage") {
            const text = I.stream.serverMessage(data.message)
            this.text.innerText = text
            this.debugLog(text)
        }
    }

    onClose() {
        showModal(null)
    }

    onFinish(abort: AbortSignal): Promise<void> {
        return new Promise((resolve, reject) => {
            this.eventTarget.addEventListener("ml-connected", () => resolve(), { once: true, signal: abort })
        })
    }

    mount(parent: HTMLElement): void {
        parent.appendChild(this.root)
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.root)
    }
}

class AutoFullscreenModal implements Component, Modal<void> {
    private message = document.createElement("p")
    private root = document.createElement("div")
    private okButton = document.createElement("button")
    private cancelButton = document.createElement("button")
    private onConfirm: () => Promise<void>

    constructor(onConfirm: () => Promise<void>) {
        this.onConfirm = onConfirm
        this.message.innerText = I.stream.autoFullscreenPrompt
        this.okButton.innerText = I.modal.ok
        this.cancelButton.innerText = I.modal.cancel
    }

    mount(parent: HTMLElement): void {
        this.root.appendChild(this.message)
        this.root.appendChild(this.okButton)
        this.root.appendChild(this.cancelButton)
        parent.appendChild(this.root)
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.root)
    }

    onFinish(abort: AbortSignal): Promise<void> {
        return new Promise((resolve) => {
            this.okButton.addEventListener("click", async () => {
                await this.onConfirm()
                resolve()
            }, { once: true, signal: abort })

            this.cancelButton.addEventListener("click", () => {
                resolve()
            }, { once: true, signal: abort })
        })
    }
}

class ViewerSidebar implements Component, Sidebar {
    private app: ViewerApp

    private div = document.createElement("div")

    private buttonDiv = document.createElement("div")

    private sendKeycodeButton = document.createElement("button")

    private keyboardButton = document.createElement("button")
    private floatingKeyboardButton = document.createElement("button")
    private screenKeyboard = new ScreenKeyboard()

    private lockMouseButton = document.createElement("button")
    private fullscreenButton = document.createElement("button")

    private statsButton = document.createElement("button")
    private exitStreamButton = document.createElement("button")

    private mouseMode: SelectComponent
    private touchMode: SelectComponent
    private zoomPanel: HTMLDivElement
    private zoomValueLabel: HTMLSpanElement
    private fitPresetButton: HTMLButtonElement
    private fillPresetButton: HTMLButtonElement
    private zoom125Button: HTMLButtonElement
    private zoom150Button: HTMLButtonElement
    private zoomSlider: HTMLInputElement
    private panXRow: HTMLDivElement
    private panXSlider: HTMLInputElement
    private panYRow: HTMLDivElement
    private panYSlider: HTMLInputElement
    private zoomResetButton: HTMLButtonElement
    private touchSupported: boolean = true
    private bottomActionsDiv: HTMLDivElement
    private audioMuteButton: HTMLButtonElement
    private touchQuickButton: HTMLButtonElement
    private reconnectButton: HTMLButtonElement

    constructor(app: ViewerApp) {
        this.app = app

        // Configure divs
        this.div.classList.add("sidebar-stream")

        this.buttonDiv.classList.add("sidebar-stream-buttons")
        this.div.appendChild(this.buttonDiv)

        // Send keycode
        this.sendKeycodeButton.innerText = I.stream.sendKeycode
        this.sendKeycodeButton.addEventListener("click", async () => {
            const key = await showModal(new SendKeycodeModal())

            if (key == null) {
                return
            }

            this.app.getStream()?.getInput().sendKey(true, key, 0)
            this.app.getStream()?.getInput().sendKey(false, key, 0)
        })
        this.buttonDiv.appendChild(this.sendKeycodeButton)

        // Pointer Lock
        this.lockMouseButton.innerText = I.stream.lockMouse
        this.lockMouseButton.addEventListener("click", async () => {
            await this.app.requestPointerLock(true)
        })
        this.buttonDiv.appendChild(this.lockMouseButton)

        // Pop up keyboard
        this.keyboardButton.innerText = I.stream.keyboard
        this.keyboardButton.addEventListener("click", async () => {
            setSidebarExtended(false)
            this.screenKeyboard.show()
        })
        this.buttonDiv.appendChild(this.keyboardButton)

        this.floatingKeyboardButton.innerText = "⌨×"
        this.floatingKeyboardButton.title = I.stream.hideKeyboard
        this.floatingKeyboardButton.ariaLabel = I.stream.hideKeyboard
        this.floatingKeyboardButton.classList.add("stream-keyboard-floating-button")
        this.floatingKeyboardButton.addEventListener("click", event => {
            event.preventDefault()
            event.stopPropagation()
            this.screenKeyboard.hide()
        })
        stopPropagationOn(this.floatingKeyboardButton)
        this.screenKeyboard.addKeyDownListener(this.onKeyDown.bind(this))
        this.screenKeyboard.addKeyUpListener(this.onKeyUp.bind(this))
        this.screenKeyboard.addTextListener(this.onText.bind(this))
        this.screenKeyboard.addKeyboardModeWillChangeListener(this.app.onScreenKeyboardModeWillChange.bind(this.app))
        this.screenKeyboard.addKeyboardModeListener(this.onKeyboardModeChange.bind(this))
        this.div.appendChild(this.screenKeyboard.getHiddenElement())


        // Fullscreen
        this.updateFullscreenButton()
        this.fullscreenButton.addEventListener("click", async () => {
            if (this.app.isFullscreen()) {
                this.app.markManualFullscreenExitRequested()
                await this.app.exitFullscreen()
            } else {
                await this.app.requestFullscreen()
            }
        })
        this.buttonDiv.appendChild(this.fullscreenButton)

        // Stats
        this.statsButton.innerText = I.stream.stats
        this.statsButton.addEventListener("click", () => {
            const stats = this.app.getStream()?.getStats()
            if (stats) {
                stats.toggle()
            }
        })
        this.buttonDiv.appendChild(this.statsButton)

        // Close stream
        this.exitStreamButton.innerText = I.stream.exit
        this.exitStreamButton.addEventListener("click", async () => {
            const stream = this.app.getStream()
            if (stream) {
                const success = await stream.stop()
                if (!success) {
                    console.debug("Failed to close stream correctly")
                }
            }

            if (this.app.isStandaloneMode()) {
                history.back()
            } else {
                window.close()
            }

        })
        this.buttonDiv.appendChild(this.exitStreamButton)

        // Display Zoom & Fill Panel
        this.zoomPanel = document.createElement("div")
        this.zoomPanel.classList.add("sidebar-zoom-panel")
        const zoomHeader = document.createElement("div")
        zoomHeader.classList.add("sidebar-zoom-header")
        const zoomTitle = document.createElement("span")
        zoomTitle.innerText = I.stream.streamZoom
        this.zoomValueLabel = document.createElement("span")
        zoomHeader.appendChild(zoomTitle)
        zoomHeader.appendChild(this.zoomValueLabel)
        this.zoomPanel.appendChild(zoomHeader)

        const presetsRow = document.createElement("div")
        presetsRow.classList.add("sidebar-zoom-presets")
        this.fitPresetButton = document.createElement("button")
        this.fitPresetButton.classList.add("sidebar-zoom-button")
        this.fitPresetButton.innerText = I.stream.streamFitScreen
        this.fitPresetButton.addEventListener("click", () => {
            this.app.resetStreamDisplay()
        })
        this.fillPresetButton = document.createElement("button")
        this.fillPresetButton.classList.add("sidebar-zoom-button")
        this.fillPresetButton.innerText = I.stream.streamFillScreen
        this.fillPresetButton.addEventListener("click", () => {
            this.app.setStreamFillScreen(!this.app.isStreamFillScreen())
        })
        this.zoom125Button = document.createElement("button")
        this.zoom125Button.classList.add("sidebar-zoom-button")
        this.zoom125Button.innerText = "125%"
        this.zoom125Button.addEventListener("click", () => {
            this.app.setStreamZoom(125)
        })
        this.zoom150Button = document.createElement("button")
        this.zoom150Button.classList.add("sidebar-zoom-button")
        this.zoom150Button.innerText = "150%"
        this.zoom150Button.addEventListener("click", () => {
            this.app.setStreamZoom(150)
        })
        presetsRow.appendChild(this.fitPresetButton)
        presetsRow.appendChild(this.fillPresetButton)
        presetsRow.appendChild(this.zoom125Button)
        presetsRow.appendChild(this.zoom150Button)
        this.zoomPanel.appendChild(presetsRow)

        const zoomSliderRow = document.createElement("div")
        zoomSliderRow.classList.add("sidebar-zoom-slider-row")
        const zoomLabel = document.createElement("label")
        zoomLabel.innerText = "%"
        this.zoomSlider = document.createElement("input")
        this.zoomSlider.type = "range"
        this.zoomSlider.min = "100"
        this.zoomSlider.max = "200"
        this.zoomSlider.step = "5"
        this.zoomSlider.addEventListener("input", () => {
            this.app.setStreamZoom(Number(this.zoomSlider.value), false)
        })
        this.zoomSlider.addEventListener("change", () => {
            this.app.setStreamZoom(Number(this.zoomSlider.value), true)
        })
        zoomSliderRow.appendChild(zoomLabel)
        zoomSliderRow.appendChild(this.zoomSlider)
        this.zoomPanel.appendChild(zoomSliderRow)

        this.panXRow = document.createElement("div")
        this.panXRow.classList.add("sidebar-zoom-slider-row")
        const panXLabel = document.createElement("label")
        panXLabel.innerText = I.stream.streamPanX
        this.panXSlider = document.createElement("input")
        this.panXSlider.type = "range"
        this.panXSlider.min = "-100"
        this.panXSlider.max = "100"
        this.panXSlider.step = "2"
        this.panXSlider.addEventListener("input", () => {
            this.app.setStreamPan(Number(this.panXSlider.value) / 100, this.app.getStreamPan().y)
        })
        this.panXRow.appendChild(panXLabel)
        this.panXRow.appendChild(this.panXSlider)
        this.zoomPanel.appendChild(this.panXRow)

        this.panYRow = document.createElement("div")
        this.panYRow.classList.add("sidebar-zoom-slider-row")
        const panYLabel = document.createElement("label")
        panYLabel.innerText = I.stream.streamPanY
        this.panYSlider = document.createElement("input")
        this.panYSlider.type = "range"
        this.panYSlider.min = "-100"
        this.panYSlider.max = "100"
        this.panYSlider.step = "2"
        this.panYSlider.addEventListener("input", () => {
            this.app.setStreamPan(this.app.getStreamPan().x, Number(this.panYSlider.value) / 100)
        })
        this.panYRow.appendChild(panYLabel)
        this.panYRow.appendChild(this.panYSlider)
        this.zoomPanel.appendChild(this.panYRow)

        this.zoomResetButton = document.createElement("button")
        this.zoomResetButton.classList.add("sidebar-zoom-button")
        this.zoomResetButton.innerText = I.stream.streamZoomReset
        this.zoomResetButton.addEventListener("click", () => {
            this.app.resetStreamDisplay()
        })
        this.zoomPanel.appendChild(this.zoomResetButton)
        this.div.appendChild(this.zoomPanel)
        this.syncZoomControls(false, false)

        // Select Mouse Mode
        this.mouseMode = new SelectComponent("mouseMode", [
            { value: "relative", name: I.stream.relative },
            { value: "follow", name: I.stream.follow },
            { value: "localCursor", name: I.stream.localCursor },
            { value: "pointAndDrag", name: I.stream.pointAndDrag }
        ], {
            displayName: I.stream.mouseMode,
            preSelectedOption: this.app.getInputConfig().mouseMode
        })
        this.mouseMode.addChangeListener(this.onMouseModeChange.bind(this))
        this.mouseMode.mount(this.div)

        // Select Touch Mode
        this.touchMode = new SelectComponent("touchMode", [
            { value: "touch", name: I.stream.touch },
            { value: "mouseRelative", name: I.stream.relative },
            { value: "localCursor", name: I.stream.localCursor },
            { value: "pointAndDrag", name: I.stream.pointAndDrag }
        ], {
            displayName: I.stream.touchMode,
            preSelectedOption: this.app.getInputConfig().touchMode
        })
        this.touchMode.addChangeListener(this.onTouchModeChange.bind(this))
        this.touchMode.mount(this.div)

        // Bottom quick toggles
        this.bottomActionsDiv = document.createElement("div")
        this.bottomActionsDiv.classList.add("sidebar-bottom-actions")

        this.audioMuteButton = document.createElement("button")
        this.audioMuteButton.classList.add("sidebar-quick-toggle")
        this.audioMuteButton.addEventListener("click", () => {
            this.app.setClientAudioMuted(!this.app.isClientAudioMuted())
        })
        this.bottomActionsDiv.appendChild(this.audioMuteButton)

        this.touchQuickButton = document.createElement("button")
        this.touchQuickButton.classList.add("sidebar-quick-toggle")
        this.touchQuickButton.addEventListener("click", () => {
            this.toggleQuickTouchMode()
        })
        this.bottomActionsDiv.appendChild(this.touchQuickButton)

        this.reconnectButton = document.createElement("button")
        this.reconnectButton.classList.add("sidebar-quick-toggle")
        this.reconnectButton.innerText = I.stream.reconnect
        this.reconnectButton.addEventListener("click", () => {
            setSidebarExtended(false)
            void this.app.getStream()?.reconnect("manual")
        })
        this.bottomActionsDiv.appendChild(this.reconnectButton)

        this.div.appendChild(this.bottomActionsDiv)
        this.updateAudioMuteButton()
        this.updateTouchQuickButton()
    }

    onCapabilitiesChange(capabilities: StreamCapabilities) {
        this.touchSupported = Boolean(capabilities.touch)
        this.touchMode.setOptionEnabled("touch", capabilities.touch)
        this.updateTouchQuickButton()
    }

    updateFullscreenButton() {
        this.fullscreenButton.innerText = this.app.isFullscreen() ? I.stream.fullscreenExit : I.stream.fullscreen
    }

    syncZoomControls(canPanX: boolean, canPanY: boolean) {
        const zoom = this.app.getStreamZoom()
        const fill = this.app.isStreamFillScreen()
        const effectivePercent = Math.round(this.app.getStreamEffectiveZoom() * 100)
        const pan = this.app.getStreamPan()
        this.zoomSlider.value = `${zoom}`
        this.zoomValueLabel.innerText = fill && effectivePercent !== zoom ? `${effectivePercent}% (${zoom}%)` : `${zoom}%`
        this.fitPresetButton.classList.toggle("active", !fill && zoom === 100)
        this.fillPresetButton.classList.toggle("active", fill)
        this.zoom125Button.classList.toggle("active", zoom === 125)
        this.zoom150Button.classList.toggle("active", zoom === 150)
        this.panXRow.style.display = canPanX ? "flex" : "none"
        this.panYRow.style.display = canPanY ? "flex" : "none"
        this.panXSlider.value = `${Math.round(pan.x * 100)}`
        this.panYSlider.value = `${Math.round(pan.y * 100)}`
        this.zoomResetButton.style.display = (fill || zoom !== 100 || Math.abs(pan.x) > 0.01 || Math.abs(pan.y) > 0.01) ? "block" : "none"
    }

    getScreenKeyboard(): ScreenKeyboard {
        return this.screenKeyboard
    }

    // -- Keyboard
    private onText(event: TextEvent) {
        this.app.getStream()?.getInput().sendText(event.detail.text)
    }
    private onKeyDown(event: KeyboardEvent) {
        this.app.getStream()?.getInput().onKeyDown(event)
    }
    private onKeyUp(event: KeyboardEvent) {
        this.app.getStream()?.getInput().onKeyUp(event)
    }
    private onKeyboardModeChange(event: KeyboardModeEvent) {
        if (event.detail.enabled) {
            this.floatingKeyboardButton.classList.add("visible")
        } else {
            this.floatingKeyboardButton.classList.remove("visible")
            this.app.resetKeyboardViewportVideoOffset()
        }
    }

    // -- Mouse Mode
    private onMouseModeChange() {
        const config = this.app.getInputConfig()
        config.mouseMode = this.mouseMode.getValue() as any
        this.app.setInputConfig(config)
    }

    // -- Touch Mode
    private onTouchModeChange() {
        const config = this.app.getInputConfig()
        config.touchMode = this.touchMode.getValue() as any
        this.app.setInputConfig(config)
        this.updateTouchQuickButton()
    }

    private toggleQuickTouchMode() {
        const config = this.app.getInputConfig()
        let nextMode: "touch" | "pointAndDrag"
        if (config.touchMode === "touch") {
            nextMode = "pointAndDrag"
        } else if (!this.touchSupported) {
            showNotification(I.stream.touchUnsupported, "info")
            nextMode = "pointAndDrag"
        } else {
            nextMode = "touch"
        }
        config.touchMode = nextMode
        this.touchMode.setValue(nextMode)
        this.app.setInputConfig(config)
        this.updateTouchQuickButton()
    }

    updateTouchQuickButton() {
        const mode = this.app.getInputConfig().touchMode
        let modeLabel: string
        if (mode === "touch") {
            modeLabel = I.stream.touch
        } else if (mode === "pointAndDrag") {
            modeLabel = I.stream.pointAndDrag
        } else if (mode === "mouseRelative") {
            modeLabel = I.stream.relative
        } else {
            modeLabel = I.stream.localCursor
        }
        this.touchQuickButton.innerText = I.stream.touchQuickToggle(modeLabel)
        this.touchQuickButton.classList.toggle("active", mode === "touch")
    }

    updateAudioMuteButton() {
        const muted = this.app.isClientAudioMuted()
        this.audioMuteButton.innerText = muted ? I.stream.browserAudioMuted : I.stream.browserAudioOn
        this.audioMuteButton.classList.toggle("active", muted)
    }

    extended(): void {

    }
    unextend(): void {
        this.app.focusInput()
    }

    mount(parent: HTMLElement): void {
        parent.appendChild(this.div)
        const appRoot = document.getElementById("root")
            ; (appRoot ?? document.body).appendChild(this.floatingKeyboardButton)
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.div)
        if (this.floatingKeyboardButton.parentElement) {
            this.floatingKeyboardButton.parentElement.removeChild(this.floatingKeyboardButton)
        }
    }
}

class SendKeycodeModal extends FormModal<number> {

    private dropdownSearch: SelectComponent

    constructor() {
        super()

        const keyList = []
        for (const keyNameRaw in StreamKeys) {
            const keyName = keyNameRaw as keyof typeof StreamKeys
            const keyValue = StreamKeys[keyName]

            const PREFIX = "VK_"

            let name: string = keyName
            if (name.startsWith(PREFIX)) {
                name = name.slice(PREFIX.length)
            }

            keyList.push({
                value: keyValue.toString(),
                name
            })
        }

        this.dropdownSearch = new SelectComponent("winKeycode", keyList, {
            hasSearch: true,
            displayName: I.stream.selectKeycode
        })
    }

    mountForm(form: HTMLFormElement): void {
        this.dropdownSearch.mount(form)
    }


    reset(): void {
        this.dropdownSearch.reset()
    }

    submit(): number | null {
        const keyString = this.dropdownSearch.getValue()
        if (keyString == null) {
            return null
        }

        return parseInt(keyString)
    }
}

// Stop propagation so the stream doesn't get it
function stopPropagationOn(element: HTMLElement) {
    element.addEventListener("keydown", onStopPropagation)
    element.addEventListener("keyup", onStopPropagation)
    element.addEventListener("keypress", onStopPropagation)
    element.addEventListener("click", onStopPropagation)
    element.addEventListener("mousedown", onStopPropagation)
    element.addEventListener("mouseup", onStopPropagation)
    element.addEventListener("mousemove", onStopPropagation)
    element.addEventListener("wheel", onStopPropagation)
    element.addEventListener("contextmenu", onStopPropagation)
    element.addEventListener("touchstart", onStopPropagation)
    element.addEventListener("touchmove", onStopPropagation)
    element.addEventListener("touchend", onStopPropagation)
    element.addEventListener("touchcancel", onStopPropagation)
}
function onStopPropagation(event: Event) {
    event.stopPropagation()
}
