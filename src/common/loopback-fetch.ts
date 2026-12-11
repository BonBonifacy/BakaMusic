import http from "http";
import { Readable } from "stream";

const agent = new http.Agent({ keepAlive: true, maxSockets: 8, maxTotalSockets: 8, maxFreeSockets: 2, proxyEnv: {} });

/** Internal media capabilities must never leave the machine through a system proxy. */
export function fetchLoopback(url: string, options: { method?: string; headers?: Headers; signal: AbortSignal }): Promise<Response> {
    const endpoint = new URL(url);
    if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.username || endpoint.password) {
        return Promise.reject(new Error("Invalid internal media endpoint"));
    }
    if (options.signal.aborted) return Promise.reject(options.signal.reason);
    return new Promise((resolve, reject) => {
        const request = http.request(endpoint, { method: options.method ?? "GET", headers: Object.fromEntries(options.headers ?? []),
            agent, signal: options.signal }, (incoming) => {
            clearTimeout(timer);
            const status = incoming.statusCode ?? 502;
            const headers = new Headers();
            for (const [name, value] of Object.entries(incoming.headers)) {
                if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
            }
            const empty = options.method === "HEAD" || status === 204 || status === 304;
            if (empty) incoming.resume();
            resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers }));
        });
        const timer = setTimeout(() => request.destroy(new Error("Internal media response timed out")), 30_000);
        request.once("error", reject);
        request.once("close", () => clearTimeout(timer));
        request.end();
    });
}
