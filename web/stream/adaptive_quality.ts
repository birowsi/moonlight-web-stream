const PROBE_BYTES = 512 * 1024
const PROBE_TIMEOUT_MS = 1600
const DEFAULT_BITRATE_KBPS = 10_000
const MIN_BITRATE_KBPS = 1_000
// The Moonlight stereo session requests Sunshine's high-quality Opus mode at 15 Mbps.
const HIGH_QUALITY_AUDIO_THRESHOLD_KBPS = 15_000

export type QualityProbe = { throughputKbps: number, latencyMs: number }
export type QualitySample = { rttMs?: number, lossRatio?: number, jitterMs?: number }

export async function measureStreamConnection(fetchProbe: (signal: AbortSignal) => Promise<Response>): Promise<QualityProbe | null> {
    const controller = new AbortController()
    const start = performance.now()
    const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
    let latencyMs = 0
    let bytes = 0
    let responded = false
    try {
        const response = await fetchProbe(controller.signal)
        if (!response.ok || !response.body || response.headers.get("Content-Type") !== "application/octet-stream") return null
        responded = true
        latencyMs = performance.now() - start
        const reader = response.body.getReader()
        while (bytes < PROBE_BYTES) {
            const { value, done } = await reader.read()
            if (done) break
            bytes += value.byteLength
        }
        if (bytes !== PROBE_BYTES) return null
    } catch {
        if (!controller.signal.aborted || !responded) return null
    } finally {
        clearTimeout(timeout)
        controller.abort()
    }

    // Keep slow-start and first-byte time in the calculation on short transfers.
    const elapsed = Math.max(20, performance.now() - start)
    return { throughputKbps: bytes * 8 / elapsed, latencyMs }
}

export class AdaptiveQuality {
    private readonly ceiling: number
    private readonly floor: number
    private recoveryCeiling = Infinity
    private congestionSamples = 0
    private baselineRtt = Infinity
    private adjustedAt = -Infinity

    constructor(width: number, height: number, fps: number, roleLimit: number | null | undefined, preferHighQualityAudio = true) {
        const pixelsPerSecond = Math.max(1, width * height * fps)
        const usefulBitrate = 18_000 * (pixelsPerSecond / (1920 * 1080 * 60)) ** 0.75
        const minimumTarget = preferHighQualityAudio ? HIGH_QUALITY_AUDIO_THRESHOLD_KBPS : 6_000
        this.ceiling = Math.max(1, Math.min(100_000, Math.max(minimumTarget, Math.round(usefulBitrate)), roleLimit ?? Infinity))
        this.floor = Math.min(this.ceiling, MIN_BITRATE_KBPS)
    }

    select(probe: QualityProbe | null, fallbackKbps: number): number {
        const fallback = Number.isFinite(fallbackKbps) && fallbackKbps > 0 ? fallbackKbps : DEFAULT_BITRATE_KBPS
        const estimated = probe ? Math.floor(probe.throughputKbps * (probe.latencyMs > 120 ? 0.64 : 0.76) - 750) : fallback
        const bounded = Math.min(this.ceiling, this.recoveryCeiling, Math.max(this.floor, estimated))
        return Math.max(this.floor, Math.floor(bounded / 100) * 100)
    }

    resetMeasurements(): void {
        this.congestionSamples = 0
        this.baselineRtt = Infinity
    }

    resetRecovery(): void {
        this.recoveryCeiling = Infinity
        this.adjustedAt = -Infinity
        this.resetMeasurements()
    }

    observe(sample: QualitySample, bitrateKbps: number, now: number): number | null {
        const rtt = sample.rttMs
        if (rtt !== undefined && rtt > 0) this.baselineRtt = Math.min(this.baselineRtt, rtt)
        const queueDelay = rtt !== undefined ? rtt - this.baselineRtt : 0
        const congested = (sample.lossRatio ?? 0) >= 0.035 || queueDelay > 95 ||
            ((sample.jitterMs ?? 0) > 35 && queueDelay > 45)
        this.congestionSamples = congested ? this.congestionSamples + 1 : 0
        if (this.congestionSamples < 3 || now - this.adjustedAt < 30_000 || bitrateKbps <= Math.max(this.floor, 1500)) return null

        const lower = Math.max(this.floor, Math.floor(bitrateKbps * 0.68 / 100) * 100)
        this.recoveryCeiling = Math.min(this.recoveryCeiling, lower)
        this.adjustedAt = now
        this.resetMeasurements()
        return lower
    }
}
