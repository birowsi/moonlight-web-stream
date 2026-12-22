import assert from "node:assert/strict";
import test from "node:test";
import { AdaptiveQuality, measureStreamConnection } from "../web/stream/adaptive_quality.ts";
import { preferOpusStereo } from "../web/stream/transport/opus_sdp.ts";

test("selects a higher bitrate on a fast link within the resolution and role limits", () => {
    const quality = new AdaptiveQuality(1920, 1080, 60);
    assert.equal(quality.select({ throughputKbps: 60_000, latencyMs: 15 }, 10_000), 18_000);
    assert.equal(quality.select({ throughputKbps: 8_000, latencyMs: 150 }, 10_000), 4_300);
    assert.equal(quality.select(null, 10_000), 10_000);
    assert.equal(new AdaptiveQuality(3840, 2160, 60, 800).select(null, 10_000), 800);
});

test("requires sustained congestion and does not lower again during cooldown", () => {
    const quality = new AdaptiveQuality(1920, 1080, 60);
    const loss = { lossRatio: 0.08, rttMs: 30 };
    assert.equal(quality.observe(loss, 18_000, 2500), null);
    assert.equal(quality.observe({}, 18_000, 5000), null);
    assert.equal(quality.observe(loss, 18_000, 7500), null);
    assert.equal(quality.observe(loss, 18_000, 10_000), null);
    assert.equal(quality.observe(loss, 18_000, 12_500), 12_200);
    assert.equal(quality.select({ throughputKbps: 60_000, latencyMs: 15 }, 10_000), 12_200);
    for (const now of [15_000, 17_500, 20_000]) {
        assert.equal(quality.observe(loss, 12_200, now), null);
    }
    quality.resetRecovery();
    assert.equal(quality.select({ throughputKbps: 60_000, latencyMs: 15 }, 10_000), 18_000);
});

test("stable long-distance RTT does not cause a reconnect, but growing queue delay can", () => {
    const quality = new AdaptiveQuality(1920, 1080, 60);
    for (const now of [2500, 5000, 7500, 10_000]) {
        assert.equal(quality.observe({ rttMs: 160 }, 18_000, now), null);
    }
    assert.equal(quality.observe({ rttMs: 275 }, 18_000, 12_500), null);
    assert.equal(quality.observe({ rttMs: 275 }, 18_000, 15_000), null);
    assert.equal(quality.observe({ rttMs: 275 }, 18_000, 17_500), 12_200);
});

test("measures a complete probe and falls back for unsupported or incomplete replies", async () => {
    const headers = { "Content-Type": "application/octet-stream" };
    const complete = await measureStreamConnection(() => Promise.resolve(
        new Response(new Uint8Array(512 * 1024), { headers })
    ));
    assert.ok(complete?.throughputKbps > 0);
    assert.equal(await measureStreamConnection(() => Promise.resolve(new Response(null, { status: 404 }))), null);
    assert.equal(await measureStreamConnection(() => Promise.resolve(new Response(new Uint8Array(32), { headers }))), null);
});

test("preserves the high-quality audio threshold on small streams only when bandwidth permits", () => {
    const quality = new AdaptiveQuality(1280, 720, 30);
    assert.equal(quality.select({ throughputKbps: 40_000, latencyMs: 20 }, 10_000), 15_000);
    assert.ok(quality.select({ throughputKbps: 8_000, latencyMs: 30 }, 10_000) < 15_000);
    const muted = new AdaptiveQuality(1280, 720, 30, undefined, false);
    assert.ok(muted.select({ throughputKbps: 40_000, latencyMs: 20 }, 10_000) < 15_000);
});

test("requests stereo on active Opus sections and preserves unrelated SDP", () => {
    const audio = "m=audio 9 UDP/TLS/RTP/SAVPF 111 9\r\na=recvonly\r\na=rtpmap:111 opus/48000/2\r\n";
    const video = "m=video 9 UDP/TLS/RTP/SAVPF 111\r\na=fmtp:111 profile-id=0\r\n";
    const existing = `${audio}a=fmtp:111 minptime=10; stereo=0;useinbandfec=1\r\n${video}`;
    const result = `${audio}a=fmtp:111 minptime=10;useinbandfec=1;stereo=1\r\n${video}`;
    assert.equal(preferOpusStereo(existing), result);
    assert.equal(preferOpusStereo(result), result);
    assert.equal(preferOpusStereo(audio), `${audio}a=fmtp:111 stereo=1\r\n`);
    const muted = audio.replace("a=recvonly", "a=inactive");
    assert.equal(preferOpusStereo(muted), muted);
});
