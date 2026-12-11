const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { fetchLoopback } = require("../src/common/loopback-fetch.ts");
async function main() {
    let streamClosed;
    const closed = new Promise((resolve) => { streamClosed = resolve; });
    const server = http.createServer((request, response) => {
        if (request.url === "/idle") return;
        if (request.url === "/stream") {
            response.writeHead(200); response.write(Buffer.alloc(1024));
            response.once("close", streamClosed); return;
        }
        if (request.url === "/empty") { response.writeHead(204); response.end(); return; }
        assert.equal(request.headers.range, "bytes=1-3");
        response.writeHead(206, { "Content-Length": "3", "Content-Range": "bytes 1-3/10" });
        response.end("123");
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    const previous = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    let step = "range";
    try {
        const signal = new AbortController().signal;
        const result = await fetchLoopback(base, { signal, headers: new Headers({ range: "bytes=1-3" }) });
        assert.equal(result.status, 206); assert.equal(await result.text(), "123");
        step = "HEAD";
        const head = await fetchLoopback(base, { signal, method: "HEAD", headers: new Headers({ range: "bytes=1-3" }) });
        assert.equal(await head.text(), ""); assert.equal(head.headers.get("content-length"), "3");
        step = "empty";
        assert.equal((await fetchLoopback(base + "/empty", { signal })).status, 204);
        await assert.rejects(fetchLoopback("https://example.invalid/", { signal }), /endpoint/);
        step = "cancellation";
        const aborter = new AbortController();
        const pending = fetchLoopback(base + "/idle", { signal: aborter.signal });
        aborter.abort(); await assert.rejects(pending);
        step = "body cancellation";
        const bodyAborter = new AbortController();
        const streaming = await fetchLoopback(base + "/stream", { signal: bodyAborter.signal });
        const reader = streaming.body.getReader();
        assert.equal((await reader.read()).value.byteLength, 1024);
        bodyAborter.abort(); await assert.rejects(reader.read());
        await closed;
        console.log("Internal media HTTP: direct loopback, ranges, HEAD, empty response and cancellation passed");
    } catch (error) {
        throw new Error(`Internal HTTP ${step}: ${error.message}`, { cause: error });
    } finally {
        if (previous === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = previous;
        server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
