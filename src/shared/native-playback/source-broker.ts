import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { Readable } from "stream";
import { net } from "electron";
import { supportLocalMediaType } from "@/common/constant";
import { AudioRuntimeClient } from "@/common/audio-runtime-client";
import { fetchLoopback } from "@/common/loopback-fetch";
import { assertPathAccess, assertPlainObject, assertString, assertUrl } from "@shared/ipc-security/main";
import { parseLocalMediaUrl, resolveLocalMediaByteRange } from "@shared/local-media/common";
import ServiceManager from "@shared/service-manager/main";
import type { IPreparedPlaybackSource, IPreparePlaybackSource } from "./common";

export const PLAYBACK_STREAM_PROTOCOL = "bakamusic-stream";
const forbiddenHeaders = new Set(["connection", "content-length", "host", "range", "accept-encoding", "te", "trailer", "transfer-encoding", "upgrade"]);

export function validateMediaSourceId(value: unknown): string {
    assertString(value, "media source id", 128);
    if (!/^[A-Za-z0-9._:-]+$/.test(value)) throw new Error("Invalid media source id");
    return value;
}

export function validateMediaHeaders(value: unknown): Record<string, string> {
    if (value === undefined) return {};
    assertPlainObject(value, "media headers");
    if (Object.keys(value).length > 64) throw new Error("Too many media headers");
    return Object.fromEntries(Object.entries(value).map(([name, text]) => {
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/.test(name)
            || forbiddenHeaders.has(name.toLowerCase()) || /^(?:proxy-|sec-)/i.test(name)
            || typeof text !== "string" || text.length > 8192 || /[\r\n\0]/.test(text)) {
            throw new Error("Media header is not accepted");
        }
        return [name.toLowerCase(), text];
    }));
}

export function resolvePlaybackSource(value: unknown) {
    assertString(value, "media URL", 32_768);
    const managed = ServiceManager.resolveManagedMediaProxyUrl(value);
    if (managed) return { url: managed, local: false };
    if (/^https?:/.test(value)) {
        return { url: assertUrl(value, ["https:", "http:"], 32_768, { allowCredentials: true }).toString(), local: false };
    }
    const requested = parseLocalMediaUrl(value);
    const granted = assertPathAccess(requested, { extensions: supportLocalMediaType });
    const real = fs.realpathSync.native(granted);
    assertPathAccess(real, { extensions: supportLocalMediaType });
    if (!fs.statSync(real).isFile()) throw new Error("Media source is not a regular file");
    return { url: real, local: true };
}

interface Source {
    owner: number;
    sourceId: string;
    url: string;
    local: boolean;
    headers: Record<string, string>;
    aborter: AbortController;
    decoderToken?: string;
}
interface DecodedSource {
    token: string;
    url: string;
    duration: number | null;
}

const mimeTypes: Record<string, string> = {
    ".mp3": "audio/mpeg", ".flac": "audio/flac", ".wav": "audio/wav", ".ogg": "audio/ogg",
    ".opus": "audio/ogg", ".m4a": "audio/mp4", ".mp4": "video/mp4", ".webm": "video/webm",
    ".aac": "audio/aac", ".m3u8": "application/vnd.apple.mpegurl",
};

export class PlaybackSourceBroker {
    private sources = new Map<string, Source>();
    constructor(private readonly decoder: AudioRuntimeClient) {}

    async prepare(owner: number, input: IPreparePlaybackSource): Promise<IPreparedPlaybackSource> {
        assertPlainObject(input, "playback source");
        const sourceId = validateMediaSourceId(input.sourceId);
        if (input.decode !== undefined && typeof input.decode !== "boolean") throw new Error("Invalid decode selection");
        const resolved = resolvePlaybackSource(input.url);
        const headers = validateMediaHeaders(input.headers);
        if (!resolved.local) {
            const target = new URL(resolved.url);
            if (target.username || target.password) {
                headers.authorization ??= `Basic ${Buffer.from(`${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`).toString("base64")}`;
                target.username = "";
                target.password = "";
                resolved.url = target.toString();
            }
        }
        const previous = this.release(owner, sourceId);
        if ([...this.sources.values()].filter((source) => source.owner === owner).length >= 64) throw new Error("Too many active media sources");
        const token = randomBytes(24).toString("hex");
        const source: Source = { owner, sourceId, ...resolved, headers, aborter: new AbortController() };
        this.sources.set(token, source);
        try {
            await previous;
            if (source.aborter.signal.aborted) throw new Error("Media source was superseded");
            if (input.decode) {
                const decoded = await this.decoder.call<DecodedSource>("audio.open", { url: resolved.url, headers }, 600_000, source.aborter.signal);
                if (typeof decoded.token !== "string" || !decoded.token) throw new Error("Invalid Rust decoder token");
                source.decoderToken = decoded.token;
                if (source.aborter.signal.aborted) {
                    await this.decoder.call("audio.close", { token: decoded.token });
                    source.decoderToken = undefined;
                    throw new Error("Media source was superseded");
                }
                const endpoint = new URL(decoded.url);
                if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.username || endpoint.password
                    || endpoint.pathname !== `/audio/${decoded.token}` || endpoint.search || endpoint.hash) throw new Error("Invalid Rust decoder endpoint");
                source.url = decoded.url;
                source.local = false;
                source.headers = {};
                return { url: `${PLAYBACK_STREAM_PROTOCOL}://media/${token}`, mode: "rust",
                    ...(typeof decoded.duration === "number" && decoded.duration > 0 ? { duration: decoded.duration } : {}) };
            }
            return { url: `${PLAYBACK_STREAM_PROTOCOL}://media/${token}`, mode: "chromium" };
        } catch (error) {
            if (this.sources.get(token) === source) {
                this.sources.delete(token);
                source.aborter.abort();
            }
            if (source.decoderToken) await this.decoder.call("audio.close", { token: source.decoderToken }).catch(() => undefined);
            throw error;
        }
    }

    has(owner: number, sourceId: string) {
        return [...this.sources.values()].some((source) => source.owner === owner && source.sourceId === sourceId);
    }

    async release(owner: number, sourceId?: string) {
        const closing: Promise<unknown>[] = [];
        for (const [token, source] of this.sources) {
            if (source.owner !== owner || sourceId !== undefined && source.sourceId !== sourceId) continue;
            this.sources.delete(token);
            source.aborter.abort();
            if (source.decoderToken) closing.push(this.decoder.call("audio.close", { token: source.decoderToken }));
        }
        await Promise.all(closing);
    }

    async handle(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const token = url.pathname.slice(1);
        const source = url.protocol === `${PLAYBACK_STREAM_PROTOCOL}:` && url.hostname === "media" && !url.port && !url.username && !url.password
            && !url.search && !url.hash && /^[a-f0-9]{48}$/.test(token) ? this.sources.get(token) : undefined;
        if (!source) return new Response("Media session expired", { status: 404 });
        if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
        try {
            return source.local ? this.localResponse(source, request) : await this.remoteResponse(source, request);
        } catch (error) {
            if (source.aborter.signal.aborted || request.signal.aborted) return new Response(null, { status: 410 });
            return new Response(error instanceof Error ? error.message : "Media stream failed", { status: 502 });
        }
    }

    private localResponse(source: Source, request: Request) {
        const real = fs.realpathSync.native(assertPathAccess(source.url, { extensions: supportLocalMediaType }));
        if (real !== source.url) throw new Error("Media path changed after authorization");
        const stat = fs.statSync(real);
        if (!stat.isFile()) throw new Error("Media source is not a regular file");
        const size = stat.size;
        const headers = new Headers({ "Content-Type": mimeTypes[path.extname(real).toLowerCase()] ?? "application/octet-stream",
            "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
        let range;
        try {
            range = resolveLocalMediaByteRange(request.headers.get("range"), size);
        } catch {
            headers.set("Content-Range", `bytes */${size}`); return new Response(null, { status: 416, headers });
        }
        headers.set("Content-Length", String(range ? range.end - range.start + 1 : size));
        if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
        if (request.method === "HEAD" || size === 0) return new Response(null, { status: range ? 206 : 200, headers });
        const fd = fs.openSync(real, fs.constants.O_RDONLY);
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
            fs.closeSync(fd);
            throw new Error("Media file changed while opening");
        }
        const stream = fs.createReadStream(real, { ...range, fd, autoClose: true });
        const abort = () => stream.destroy();
        const signal = AbortSignal.any([request.signal, source.aborter.signal]);
        signal.addEventListener("abort", abort, { once: true });
        stream.once("close", () => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: range ? 206 : 200, headers });
    }

    private async remoteResponse(source: Source, request: Request) {
        let target = new URL(source.url);
        const headers = new Headers(source.headers);
        headers.set("Accept-Encoding", "identity");
        for (const name of ["range", "if-range"]) {
            const value = request.headers.get(name);
            if (value) headers.set(name, value);
        }
        const signal = AbortSignal.any([request.signal, source.aborter.signal]);
        for (let redirects = 0; redirects <= 5; redirects++) {
            const headerTimeout = new AbortController();
            const timer = setTimeout(() => headerTimeout.abort(), 30_000);
            let response: Response;
            try {
                const requestSignal = AbortSignal.any([signal, headerTimeout.signal]);
                response = source.decoderToken
                    ? await fetchLoopback(target.toString(), { method: request.method, headers, signal: requestSignal })
                    : await net.fetch(target.toString(), { method: request.method, headers,
                        redirect: "manual", credentials: "omit", signal: requestSignal });
            } finally {
                clearTimeout(timer);
            }
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get("location");
                void response.body?.cancel();
                if (!location || redirects === 5) throw new Error("Media redirect limit reached");
                const next = new URL(location, target);
                assertUrl(next.toString(), ["http:", "https:"], 32_768);
                if (next.origin !== target.origin) {
                    headers.delete("authorization"); headers.delete("cookie");
                }
                target = next;
                continue;
            }
            const output = new Headers({ "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "X-Baka-Upstream-Url,Content-Range,Accept-Ranges",
                "X-Baka-Upstream-Url": target.toString(), "Cache-Control": "no-store" });
            const encoded = response.headers.get("content-encoding");
            for (const name of ["content-type", "content-range", "accept-ranges", "etag", "last-modified"]) {
                const value = response.headers.get(name);
                if (value) output.set(name, value);
            }
            if (!encoded || encoded === "identity") {
                const length = response.headers.get("content-length");
                if (length) output.set("content-length", length);
            } else if (request.headers.has("range")) {
                void response.body?.cancel();
                throw new Error("Upstream returned compressed byte ranges");
            }
            return new Response(request.method === "HEAD" || response.status === 204 || response.status === 304 ? null : response.body,
                { status: response.status, headers: output });
        }
        throw new Error("Media redirect limit reached");
    }

    dispose() {
        for (const source of this.sources.values()) source.aborter.abort();
        this.sources.clear();
        this.decoder.dispose();
    }
}
