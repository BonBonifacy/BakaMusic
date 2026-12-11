// DOM-media controller regressions; no native render library or output device.
require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const ts = require("typescript");
const filename = path.resolve(__dirname, "../src/renderer/components/Modal/templates/MvPlayer/chromium-video.ts");
const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS } }).outputText;
const controllerModule = new Module(filename, module);
controllerModule.filename = filename;
controllerModule.paths = module.paths;
controllerModule._compile(compiled, filename);
const { ChromiumVideoController } = controllerModule.exports;
class Media extends EventTarget {
    currentTime = 0;
    duration = 120;
    paused = true;
    playbackRate = 1;
    volume = 1;
    muted = false;
    readyState = 0;
    src = "";
    error = null;
    load() {
        this.readyState = 0;
        this.currentTime = 0;
        if (this.src) queueMicrotask(() => {
            this.readyState = 1;
            this.dispatchEvent(new Event("loadedmetadata"));
        });
    }
    removeAttribute(name) { if (name === "src") this.src = ""; }
    async play() { this.paused = false; this.dispatchEvent(new Event("playing")); }
    pause() { this.paused = true; this.dispatchEvent(new Event("pause")); }
    fail(code) { this.error = { code }; this.dispatchEvent(new Event("error")); }
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const fixture = (prepare) => {
    const video = new Media();
    const audio = new Media();
    const released = [];
    const prepared = [];
    const snapshots = [];
    const bridge = {
        async prepareSource(request) { prepared.push(request); return prepare ? prepare(request) : { url: `proxy:${request.url}` }; },
        async releaseSource(id) { released.push(id); },
    };
    const controller = new ChromiumVideoController(video, audio, bridge, "fixture", (snapshot) => snapshots.push(snapshot));
    return { video, audio, released, prepared, snapshots, controller };
};
(async () => {
    const f = fixture();
    await f.controller.load({ url: "high", audioUrl: "audio", headers: { Referer: "https://source.test" } }, false);
    assert.equal(f.video.paused, false);
    assert.equal(f.audio.paused, false);
    assert.equal(f.video.muted, true);
    f.video.currentTime = 42;
    await f.controller.command({ operation: "speed", speed: 1.5 });
    await f.controller.command({ operation: "volume", volume: 0.3 });
    await f.controller.command({ operation: "pause" });
    await f.controller.load({ url: "low", audioUrl: "audio-low" });
    assert.equal(f.video.currentTime, 42, "quality changes retain position");
    assert.equal(f.audio.currentTime, 42);
    assert.equal(f.video.paused, true, "paused quality changes stay paused");
    assert.equal(f.audio.paused, true);
    assert.equal(f.video.playbackRate, 1.5);
    assert.equal(f.audio.volume, 0.3);
    await f.controller.command({ operation: "play" });
    await f.controller.load({ url: "highest" });
    assert.equal(f.video.paused, false, "playing quality changes resume");
    assert.equal(f.video.muted, false, "muxed source restores video audio");
    await f.controller.command({ operation: "seek", seconds: 25 });
    assert.equal(f.video.currentTime, 25);
    await f.controller.dispose();
    assert.equal(f.video.src, "");
    assert.equal(f.audio.src, "");
    assert.ok(f.prepared.every((request) => f.released.includes(request.sourceId)));

    let resolveOld;
    const stale = fixture((request) => request.url === "old" ? new Promise((resolve) => { resolveOld = resolve; }) : { url: request.url });
    const oldLoad = stale.controller.load({ url: "old" }, false);
    await tick();
    await stale.controller.load({ url: "new" });
    resolveOld({ url: "stale-proxy" });
    await oldLoad;
    assert.equal(stale.video.src, "new", "late preparation must not replace active source");
    assert.ok(stale.released.includes(stale.prepared[0].sourceId));
    await stale.controller.dispose();

    let resolveCanceled;
    const canceled = fixture(() => new Promise((resolve) => { resolveCanceled = resolve; }));
    const pending = canceled.controller.load({ url: "canceled" }, false);
    await tick();
    await canceled.controller.dispose();
    resolveCanceled({ url: "canceled-proxy" });
    await pending;
    assert.equal(canceled.video.src, "");
    assert.ok(canceled.released.includes(canceled.prepared[0].sourceId));

    const backup = fixture();
    await backup.controller.load({ url: "primary", backupUrls: ["backup"] }, false);
    backup.video.currentTime = 19;
    backup.video.fail(2);
    await tick();
    assert.equal(backup.video.src, "proxy:backup");
    assert.equal(backup.video.currentTime, 19);
    backup.video.fail(4);
    await tick();
    backup.video.dispatchEvent(new Event("timeupdate"));
    assert.equal(backup.snapshots.at(-1).state, "error");
    assert.match(backup.snapshots.at(-1).error, /cannot decode/);
    assert.equal(backup.video.paused, true);
    assert.ok(backup.prepared.every((request) => backup.released.includes(request.sourceId)), "terminal errors release proxy leases");
    await backup.controller.load({ url: "compatible-quality" });
    assert.equal(backup.video.src, "proxy:compatible-quality", "quality selection recovers from unsupported codecs");
    await backup.controller.dispose();

    const separate = fixture();
    await separate.controller.load({ url: "video", audioUrl: "advanced-audio" }, false);
    separate.audio.fail(4);
    await tick();
    assert.ok(separate.prepared.some((request) => request.url === "advanced-audio" && request.decode === true), "unsupported independent audio requests Rust fallback");
    await separate.controller.dispose();

    const preparation = fixture((request) => {
        if (request.url === "unavailable") throw new Error("upstream unavailable");
        return { url: request.url };
    });
    await preparation.controller.load({ url: "unavailable", backupUrls: ["available"] }, false);
    assert.equal(preparation.video.src, "available", "preparation failures try backup URLs");
    await preparation.controller.dispose();
    const { attachHlsVideo } = require("../src/renderer/components/Modal/templates/MvPlayer/hls-video.ts");
    const originalLoad = Module._load;
    let hls;
    const hlsRequests = [];
    const hlsReleased = [];
    class FakeLoader {
        stats = {};
        load(context, _config, callbacks) {
            hlsRequests.push(context.url);
            callbacks.onSuccess({ url: context.url }, {}, context, { getResponseHeader: () => "https://cdn.test/final/master.m3u8" });
        }
        abort() {}
        destroy() {}
    }
    class FakeHls {
        static isSupported() { return true; }
        constructor(config) { hls = this; this.config = config; }
        on() {}
        attachMedia() {}
        loadSource(url) { this.source = url; }
        destroy() { this.destroyed = true; }
    }
    Module._load = function (name, ...args) {
        return name === "hls.js" ? { __esModule: true, default: FakeHls, XhrLoader: FakeLoader, Events: { ERROR: "error" } } : originalLoad.call(this, name, ...args);
    };
    try {
        const aborter = new AbortController();
        const hlsHeaders = { Referer: "https://media.test" };
        const cleanup = await attachHlsVideo(new Media(), "https://media.test/master.m3u8", hlsHeaders, "hls-fixture", {
            async prepareSource(request) {
                assert.deepEqual(request.headers, hlsHeaders);
                return { url: "proxy:segment" };
            },
            async releaseSource(id) { hlsReleased.push(id); },
        }, aborter.signal, (error) => { throw error; });
        const loader = new hls.config.loader({});
        let responseUrl;
        loader.load({ url: "https://media.test/segment.ts" }, {}, {
            onSuccess(response) { responseUrl = response.url; },
            onError(error) { throw error; }, onTimeout() {},
        });
        await tick();
        assert.deepEqual(hlsRequests, ["proxy:segment"], "HLS child requests use proxy leases");
        assert.equal(responseUrl, "https://cdn.test/final/master.m3u8", "redirected HLS URLs retain the upstream base");
        assert.equal(hlsReleased.length, 1);
        aborter.abort();
        assert.equal(hls.destroyed, true);
        loader.destroy();
        cleanup();
    } finally {
        Module._load = originalLoad;
    }
    const { NativeVideoController } = require("../src/renderer/components/Modal/templates/MvPlayer/native-video.ts");
    const page = new EventTarget();
    page.hidden = false;
    const drawn = [];
    const canvas = { ownerDocument: page, style: {}, width: 0, height: 0, getContext: () => ({ putImageData: (image) => drawn.push(image) }) };
    const nativeAudio = new Media();
    const clocks = [];
    const nativeReleased = [];
    const nativePrepared = [];
    const snapshots = [];
    const originalFetch = global.fetch;
    const originalImageData = global.ImageData;
    const responses = [];
    let wake;
    let reads = 0;
    global.ImageData = class ImageData {
        constructor(data, width, height) { Object.assign(this, { data, width, height }); }
    };
    global.fetch = async (_url, { signal }) => {
        reads++;
        if (!responses.length) await new Promise((resolve, reject) => {
            wake = resolve;
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        return responses.shift();
    };
    const frame = (id, revision, bytes = [255, 0, 0, 255]) => {
        responses.push(new Response(new Uint8Array(bytes), { headers: { "X-Baka-Frame-Id": String(id), "X-Baka-Revision": String(revision), "X-Baka-Width": "1", "X-Baka-Height": "1" } }));
        wake?.();
    };
    const native = new NativeVideoController(nativeAudio, canvas, {
        async prepareSource(request) { nativePrepared.push(request); return { url: "audio-clock" }; },
        async releaseSource(id) { nativeReleased.push(id); },
        async updateVideoClock(clock) { clocks.push(clock); },
        async releaseVideo(id) { nativeReleased.push(id); },
    }, { sourceId: "native", mode: "native", frameUrl: "http://127.0.0.1/frame" }, (snapshot) => snapshots.push(snapshot), "session");
    try {
        await native.load({ url: "verified-dovi", audioUrl: "sound" }, 12, false, 0.4, 1.5);
        assert.equal(nativeAudio.currentTime, 12);
        assert.equal(nativeAudio.paused, true);
        frame(1, 1);
        await tick();
        assert.equal(drawn.length, 1, "RGBA bytes reach canvas ImageData");
        assert.deepEqual([...drawn[0].data], [255, 0, 0, 255]);
        assert.equal(canvas.width, 1);
        await native.command({ operation: "seek", seconds: 37 });
        frame(2, 1);
        await tick();
        assert.equal(drawn.length, 1, "pre-seek frames cannot repaint the canvas");
        frame(3, 2, [0, 255, 0, 255]);
        await tick();
        assert.equal(drawn.length, 2);
        page.hidden = true;
        page.dispatchEvent(new Event("visibilitychange"));
        await tick();
        assert.equal(clocks.at(-1).visible, false);
        assert.equal(clocks.at(-1).currentTime, 37);
        assert.equal(clocks.at(-1).revision, 2);
        assert.equal(clocks.at(-1).speed, 1.5);
        nativeAudio.fail(4);
        await tick();
        assert.ok(nativePrepared.some((request) => request.decode === true), "native picture keeps Chromium audio with Rust decode fallback");
        assert.ok(nativeReleased.includes(nativePrepared[0].sourceId), "replaced Chromium audio lease is retired immediately");
        assert.equal(nativeAudio.currentTime, 37, "audio decoder recovery preserves master-clock position");
        nativeAudio.readyState = 4;
        await native.command({ operation: "play" });
        await tick();
        assert.equal(clocks.at(-1).playing, true);
        await native.command({ operation: "pause" });
        await tick();
        assert.equal(clocks.at(-1).playing, false);
        assert.ok(clocks.every((clock, index) => index === 0 || clock.serial > clocks[index - 1].serial));
        responses.push(new Response(null, { status: 204, headers: { "X-Baka-Eof": "true" } }));
        wake();
        const idleReads = reads;
        await tick();
        assert.equal(reads, idleReads, "EOF replies cannot create an immediate polling loop");
        page.hidden = false;
        await native.command({ operation: "seek", seconds: 3 });
        frame(4, 4);
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(drawn.length, 3, "a seek resumes frame delivery after EOF");
        const attempts = nativePrepared.length;
        nativeAudio.fail(4);
        await tick();
        assert.equal(nativePrepared.length, attempts, "a failing Rust fallback reports failure without reopening forever");
        assert.equal(snapshots.at(-1).state, "error");
        const beforeDispose = reads;
        await native.dispose();
        await tick();
        assert.equal(reads, beforeDispose, "disposing aborts the one in-flight frame read");
        assert.ok(nativeReleased.includes("native"));
        assert.equal(nativeAudio.src, "");
        assert.equal(snapshots.at(-1).sourceId, "session");
        const { VideoController } = require("../src/renderer/components/Modal/templates/MvPlayer/video-controller.ts");
        const hybridVideo = new Media();
        hybridVideo.style = {};
        const hybridAudio = new Media();
        const hybridReleased = [];
        let resolveProbe;
        const hybrid = new VideoController(hybridVideo, hybridAudio, canvas, {
            async prepareVideo(request) {
                if (request.url === "pending") return new Promise((resolve) => { resolveProbe = () => resolve({ sourceId: request.sourceId, mode: "native", frameUrl: "retired" }); });
                return { sourceId: request.sourceId, mode: "chromium" };
            },
            async prepareSource(request) { return { url: request.url }; },
            async releaseSource() {},
            async releaseVideo(id) { hybridReleased.push(id); },
            async updateVideoClock() { throw new Error("Retired native probe must never open"); },
        }, "hybrid", () => {}, () => {});
        const pendingProbe = hybrid.load({ url: "pending" }, false);
        await tick();
        await hybrid.load({ url: "ordinary" }, false);
        resolveProbe();
        await pendingProbe;
        assert.equal(hybridVideo.src, "ordinary", "late native probe cannot replace the newer Chromium quality");
        assert.ok(hybridReleased.includes("hybrid-native-1-0"));
        await hybrid.command({ operation: "pause" });
        await hybrid.command({ operation: "seek", seconds: 44 });
        await hybrid.command({ operation: "speed", speed: 1.25 });
        await hybrid.load({ url: "paused-quality" });
        assert.equal(hybridVideo.paused, true);
        assert.equal(hybridVideo.currentTime, 44);
        assert.equal(hybridVideo.playbackRate, 1.25);
        await hybrid.dispose();
    } finally {
        await native.dispose();
        global.fetch = originalFetch;
        global.ImageData = originalImageData;
    }
    console.log("Chromium video behavior passed: quality, playback, independent audio, stale loads, cancel, backups and errors.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
