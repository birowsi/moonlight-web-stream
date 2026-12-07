import { Pipe } from "../pipeline/index.js";
import { addPipePassthrough } from "../pipeline/pipes.js";
import { AudioPlayerSetup, TrackAudioPlayer } from "./index.js";

export class DisabledAudioPlayer implements TrackAudioPlayer {
    static readonly type = "audiotrack"

    readonly implementationName = "disabled_muted"
    private track: MediaStreamTrack | null = null

    constructor() {
        addPipePassthrough(this)
    }

    setup(_setup: AudioPlayerSetup): boolean {
        return true
    }

    cleanup(): void {
        this.track = null
    }

    setTrack(track: MediaStreamTrack): void {
        this.track = track
        if (this.track) {
            this.track.enabled = false
        }
    }

    submitPacket(_data: ArrayBuffer): void {
        // Intentionally dropped while client audio is muted.
    }

    setMuted(_muted: boolean): void {
        if (this.track) {
            this.track.enabled = false
        }
    }

    onUserInteraction(): void {
        // Keep silent while client audio is muted.
    }

    mount(_parent: HTMLElement): void { }
    unmount(_parent: HTMLElement): void { }

    getBase(): Pipe | null {
        return null
    }
}
