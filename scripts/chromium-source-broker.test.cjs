const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const http = require("node:http");
const { once } = require("node:events");
const local = require("../src/shared/local-media/common.ts");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "baka-stream-"));
const media = path.join(directory, "sample.wav");
fs.writeFileSync(media, Buffer.from("0123456789"));
let granted = true;
let fetchImpl = fetch;
const security = {
    assertString(value, name, max, empty = false) { assert.equal(typeof value, "string", name); assert.ok(value.length <= max && (empty || value.trim()), name); },
    assertPlainObject(value) { assert.equal(Object.getPrototypeOf(value), Object.prototype); },
    assertPathAccess(value) { assert.ok(granted && fs.realpathSync.native(value).toLowerCase() === fs.realpathSync.native(media).toLowerCase(), "File grant required"); return value; },
    assertUrl(value, protocols, _max, options = {}) { const url = new URL(value); assert.ok(protocols.includes(url.protocol)); assert.ok(options.allowCredentials || !url.username && !url.password); return url; },
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "electron") return { net: { fetch: (...args) => fetchImpl(...args) } };
    if (request === "@/common/loopback-fetch") return { fetchLoopback: (...args) => fetchImpl(...args) };
    if (request === "@/common/constant") return { supportLocalMediaType: [".wav"] };
    if (request === "@/common/audio-runtime-client") return {};
    if (request === "@shared/ipc-security/main") return security;
    if (request === "@shared/local-media/common") return local;
    if (request === "@shared/service-manager/main") return { __esModule: true, default: { resolveManagedMediaProxyUrl: () => null } };
    return originalLoad.call(this, request, parent, isMain);
};
const { PlaybackSourceBroker, validateMediaHeaders } = require("../src/shared/native-playback/source-broker.ts");
Module._load = originalLoad;
const closed = [];
let open = async () => ({ token: "decoder-token", url: "http://127.0.0.1:4567/audio/decoder-token", duration: 2 });
const decoder = { call: (method, params) => method === "audio.open" ? open(params) : Promise.resolve(closed.push(params.token)), dispose() {} };
const broker = new PlaybackSourceBroker(decoder);
let server;

async function run() {
    for (const headers of [{ Host: "host" }, { Range: "bytes=0-1" }, { "Proxy-Authorization": "secret" }, { x: "bad\r\nheader" }]) assert.throws(() => validateMediaHeaders(headers));
    assert.deepEqual(validateMediaHeaders({ "User-Agent": "Baka", Authorization: "Bearer token" }), { "user-agent": "Baka", authorization: "Bearer token" });
    await assert.rejects(broker.prepare(1, { sourceId: "bad/id", url: local.createLocalMediaUrl(media) }));
    const prepared = await broker.prepare(1, { sourceId: "local", url: local.createLocalMediaUrl(media) });
    let response = await broker.handle(new Request(prepared.url, { headers: { Range: "bytes=2-4" } }));
    assert.equal(response.status, 206); assert.equal(response.headers.get("content-range"), "bytes 2-4/10"); assert.equal(await response.text(), "234");
    response = await broker.handle(new Request(prepared.url, { method: "HEAD" }));
    assert.equal(response.headers.get("content-length"), "10"); assert.equal(await response.text(), "");
    response = await broker.handle(new Request(prepared.url, { headers: { Range: "bytes=20-" } })); assert.equal(response.status, 416);
    granted = false; assert.equal((await broker.handle(new Request(prepared.url))).status, 502); granted = true;
    await broker.release(2, "local"); assert.equal(broker.has(1, "local"), true);
    await broker.release(1, "local"); assert.equal((await broker.handle(new Request(prepared.url))).status, 404);

    const requests = [];
    server = http.createServer((req, res) => {
        requests.push({ url: req.url, headers: req.headers });
        if (req.url === "/redirect") { res.writeHead(302, { Location: `http://localhost:${server.address().port}/final` }); res.end(); }
        else { res.writeHead(206, { "Content-Type": "audio/wav", "Content-Range": "bytes 2-4/10" }); res.end("234"); }
    });
    server.listen(0, "::"); await once(server, "listening");
    const remote = await broker.prepare(3, { sourceId: "remote", url: `http://user:password@127.0.0.1:${server.address().port}/redirect`, headers: { Cookie: "private=1", "User-Agent": "Baka-Test" } });
    response = await broker.handle(new Request(remote.url, { headers: { Range: "bytes=2-4" } }));
    assert.equal(await response.text(), "234");
    assert.equal(requests[0].headers.authorization, "Basic dXNlcjpwYXNzd29yZA==");
    assert.equal(requests[0].headers.cookie, "private=1");
    assert.equal(requests[1].headers.authorization, undefined); assert.equal(requests[1].headers.cookie, undefined);
    assert.equal(requests[1].headers.range, "bytes=2-4"); assert.equal(requests[1].headers["user-agent"], "Baka-Test");
    assert.equal(response.headers.get("x-baka-upstream-url"), `http://localhost:${server.address().port}/final`);

    let finish;
    open = () => new Promise((resolve) => { finish = resolve; });
    const stale = broker.prepare(4, { sourceId: "race", url: local.createLocalMediaUrl(media), decode: true });
    await new Promise(setImmediate);
    const fresh = await broker.prepare(4, { sourceId: "race", url: local.createLocalMediaUrl(media) });
    finish({ token: "old-token", url: "http://127.0.0.1:4567/audio/old-token", duration: 1 });
    await assert.rejects(stale, /superseded/);
    assert.ok(closed.includes("old-token")); assert.equal(await (await broker.handle(new Request(fresh.url))).text(), "0123456789");
    open = async () => ({ token: "invalid-token", url: "https://attacker.invalid/audio", duration: 1 });
    await assert.rejects(broker.prepare(5, { sourceId: "invalid", url: local.createLocalMediaUrl(media), decode: true }), /endpoint/);
    assert.ok(closed.includes("invalid-token"));
    const concurrent = await Promise.allSettled([broker.prepare(6, { sourceId: "same", url: local.createLocalMediaUrl(media) }), broker.prepare(6, { sourceId: "same", url: local.createLocalMediaUrl(media) })]);
    assert.equal(concurrent[0].status, "rejected"); assert.equal(concurrent[1].status, "fulfilled");
    for (let index = 0; index < 64; index++) await broker.prepare(7, { sourceId: `bounded-${index}`, url: local.createLocalMediaUrl(media) });
    await assert.rejects(broker.prepare(7, { sourceId: "overflow", url: local.createLocalMediaUrl(media) }), /Too many/);
    const aborter = new AbortController();
    fetchImpl = async (_url, options) => { aborter.abort(); throw options.signal.reason ?? Error("aborted"); };
    assert.equal((await broker.handle(new Request(remote.url, { signal: aborter.signal }))).status, 410);
    console.log("Chromium source broker: authorization, ranges, redirects, cancellation and session bounds passed");
}
run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    broker.dispose(); server?.close(); fs.rmSync(directory, { recursive: true, force: true });
});
