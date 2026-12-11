const assert = require("node:assert/strict");
const Module = require("node:module");
const load = Module._load;
const security = {
    assertPlainObject(value) { assert.equal(Object.getPrototypeOf(value), Object.prototype); },
    assertFiniteNumber(value, _name, min, max) { assert.ok(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max); },
};
let fetchFrame = async () => new Response(new Uint8Array(16), { headers: {
    "content-length": "16", "x-baka-width": "2", "x-baka-height": "2", "x-baka-frame-id": "1", "x-baka-revision": "0",
} });
Module._load = function (request, parent, main) {
    if (request === "electron") return { net: { fetch: (...args) => fetchFrame(...args) } };
    if (request === "@/common/loopback-fetch") return { fetchLoopback: (...args) => fetchFrame(...args) };
    if (request === "@/common/audio-runtime-client") return {};
    if (request === "@shared/ipc-security/main") return security;
    if (request === "./source-broker" && parent.filename.endsWith("video-broker.ts")) return {
        PLAYBACK_STREAM_PROTOCOL: "bakamusic-stream",
        resolvePlaybackSource(url) { assert.ok(/^https:\/\//.test(url)); return { url, local: false }; },
        validateMediaSourceId(id) { assert.match(id, /^[a-z0-9-]+$/); return id; },
        validateMediaHeaders(headers) { return headers ?? {}; },
    };
    return load.call(this, request, parent, main);
};
const { VideoSourceBroker } = require("../src/shared/native-playback/video-broker.ts");
Module._load = load;
const { requiresRustAudio } = require("../src/common/rust-audio-policy.ts");
const closed = [], controls = [];
let supported = true, sequence = 0, finishOpen;
let opening = async () => {
    const token = (++sequence).toString(16).padStart(48, "0");
    return { token, url: `http://127.0.0.1:1234/${token}`, width: 2, height: 2, duration: 10, profile: 5 };
};
const broker = new VideoSourceBroker({
    call: async (method, input) => {
        if (method === "video.probe") return { supported };
        if (method === "video.open") return opening();
        if (method === "video.close") closed.push(input.token);
        if (method === "video.control") controls.push(input);
    },
    dispose() {},
});
const input = (sourceId) => ({ sourceId, url: "https://example.invalid/mv.mp4" });
async function run() {
    for (const codec of ["eac3", "E-AC-3", "ec-3", "ac4", "AV3A"]) assert.equal(requiresRustAudio({ audioInfo: { codec } }), true);
    for (const codec of ["aac", "alac", "dolby", "dts"]) assert.equal(requiresRustAudio({ audioInfo: { codec } }), false);
    assert.equal(requiresRustAudio({ url: "https://example.invalid/audio.av3a?token=x" }), true);
    supported = false;
    assert.deepEqual(await broker.prepare(1, input("ordinary")), { sourceId: "ordinary", mode: "chromium" });
    supported = true;
    const prepared = await broker.prepare(1, input("native"));
    assert.equal(prepared.outputDynamicRange, "sdr");
    assert.ok(prepared.frameUrl.startsWith("bakamusic-stream://video/"));
    let response = await broker.handle(new Request(prepared.frameUrl + "?after=0"));
    assert.equal(response.status, 200);
    assert.equal((await response.arrayBuffer()).byteLength, 16);
    assert.equal((await broker.handle(new Request(prepared.frameUrl + "?after=0&after=1"))).status, 400);
    assert.equal((await broker.handle(new Request(prepared.frameUrl + "?other=0"))).status, 400);
    const clock = { sourceId: "native", currentTime: 2, playing: true, speed: 1, visible: true, revision: 1, serial: 2 };
    await broker.update(2, clock); assert.equal(controls.length, 0);
    await broker.update(1, clock); assert.equal(controls.length, 1);
    await broker.update(1, { ...clock, serial: 1 });
    await broker.update(1, { ...clock, serial: 3, revision: 0 }); assert.equal(controls.length, 1);
    await assert.rejects(broker.update(1, { ...clock, serial: 4, currentTime: Infinity }));
    await broker.release(2, "native"); assert.equal(closed.length, 0);
    await broker.release(1, "native"); assert.equal(closed.length, 1);
    assert.equal((await broker.handle(new Request(prepared.frameUrl))).status, 404);

    opening = () => new Promise((resolve) => { finishOpen = resolve; });
    const stale = broker.prepare(1, input("race"));
    await new Promise(setImmediate);
    supported = false;
    await broker.prepare(1, input("race"));
    const staleToken = "f".repeat(48);
    finishOpen({ token: staleToken, url: `http://127.0.0.1:1234/${staleToken}`, width: 2, height: 2, duration: 10, profile: 5 });
    await assert.rejects(stale, /superseded/); assert.ok(closed.includes(staleToken));
    supported = true;
    opening = async () => ({ token: staleToken, url: "https://example.invalid/frame", width: 2, height: 2, duration: 10, profile: 5 });
    await assert.rejects(broker.prepare(1, input("endpoint")), /endpoint/);

    opening = async () => ({ token: staleToken, url: `http://127.0.0.1:1234/${staleToken}`, width: 2, height: 2, duration: 10, profile: 5 });
    const frame = await broker.prepare(1, input("frame"));
    fetchFrame = async () => new Response(new Uint8Array(16), { headers: { "content-length": "16", "x-baka-width": "4097", "x-baka-height": "2" } });
    assert.equal((await broker.handle(new Request(frame.frameUrl))).status, 502);
    let finishFetch;
    fetchFrame = () => new Promise((resolve) => { finishFetch = resolve; });
    const polling = broker.handle(new Request(frame.frameUrl));
    assert.equal((await broker.handle(new Request(frame.frameUrl))).status, 429);
    finishFetch(new Response(null, { status: 204, headers: { "x-baka-eof": "true" } }));
    assert.equal((await polling).headers.get("x-baka-eof"), "true");
    console.log("Native video broker: owner isolation, revisions, bounded frames, cancellation races and codec policy passed");
}
run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => broker.dispose());
