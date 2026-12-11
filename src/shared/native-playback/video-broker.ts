import { randomBytes } from "crypto";
import { AudioRuntimeClient } from "@/common/audio-runtime-client";
import { fetchLoopback } from "@/common/loopback-fetch";
import { assertFiniteNumber, assertPlainObject } from "@shared/ipc-security/main";
import type { IPreparedVideoSource, IPrepareVideoSource, IVideoClockUpdate } from "./common";
import { PLAYBACK_STREAM_PROTOCOL, resolvePlaybackSource, validateMediaHeaders, validateMediaSourceId } from "./source-broker";

interface VideoSource {
    owner: number;
    sourceId: string;
    aborter: AbortController;
    token?: string;
    endpoint?: string;
    polling: boolean;
    serial: number;
    revision: number;
}
interface VideoProbe {
    supported: boolean;
}
interface OpenedVideo {
    token: string;
    url: string;
    width: number;
    height: number;
    duration: number;
    profile: number;
}

/** Renderer receives a revocable capability, never a native decoder URL or file path. */
export class VideoSourceBroker {
    private sources = new Map<string, VideoSource>();
    constructor(private readonly runtime: AudioRuntimeClient) {}

    async prepare(owner: number, input: IPrepareVideoSource): Promise<IPreparedVideoSource> {
        assertPlainObject(input, "video source");
        const sourceId = validateMediaSourceId(input.sourceId);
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
        if (this.sources.size >= 2) throw new Error("Too many native video sessions");
        const capability = randomBytes(24).toString("hex");
        const source: VideoSource = { owner, sourceId, aborter: new AbortController(), polling: false, serial: -1, revision: 0 };
        this.sources.set(capability, source);
        try {
            await previous;
            const params = { url: resolved.url, headers };
            const probe = await this.runtime.call<VideoProbe>("video.probe", params, 65_000, source.aborter.signal);
            if (source.aborter.signal.aborted) throw new Error("Video source was superseded");
            if (!probe.supported) {
                this.sources.delete(capability);
                source.aborter.abort();
                return { sourceId, mode: "chromium" };
            }
            const opened = await this.runtime.call<OpenedVideo>("video.open", params, 65_000, source.aborter.signal);
            if (typeof opened.token !== "string" || !/^[a-f0-9]{48}$/.test(opened.token)) throw new Error("Invalid video decoder token");
            source.token = opened.token;
            if (source.aborter.signal.aborted) throw new Error("Video source was superseded");
            const endpoint = new URL(opened.url);
            if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port
                || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== `/${opened.token}`) {
                throw new Error("Invalid native video endpoint");
            }
            assertFiniteNumber(opened.width, "video width", 1, 4096);
            assertFiniteNumber(opened.height, "video height", 1, 2160);
            assertFiniteNumber(opened.duration, "video duration", 0, 1e9);
            assertFiniteNumber(opened.profile, "Dolby Vision profile", 5, 8);
            source.endpoint = opened.url;
            return { sourceId, mode: "native", frameUrl: `${PLAYBACK_STREAM_PROTOCOL}://video/${capability}`,
                width: opened.width, height: opened.height, duration: opened.duration, profile: opened.profile, outputDynamicRange: "sdr" };
        } catch (error) {
            if (this.sources.get(capability) === source) this.sources.delete(capability);
            source.aborter.abort();
            if (source.token) await this.runtime.call("video.close", { token: source.token }).catch(() => undefined);
            throw error;
        }
    }

    async update(owner: number, value: IVideoClockUpdate) {
        assertPlainObject(value, "video clock");
        const sourceId = validateMediaSourceId(value.sourceId);
        assertFiniteNumber(value.currentTime, "video position", 0, 1e9);
        assertFiniteNumber(value.speed, "video speed", 0.25, 4);
        for (const field of ["revision", "serial"] as const) {
            assertFiniteNumber(value[field], field, 0, Number.MAX_SAFE_INTEGER);
            if (!Number.isSafeInteger(value[field])) throw new Error(`Invalid video ${field}`);
        }
        if (typeof value.playing !== "boolean" || typeof value.visible !== "boolean") throw new Error("Invalid video clock state");
        const source = [...this.sources.values()].find((item) => item.owner === owner && item.sourceId === sourceId);
        if (!source?.token || value.serial <= source.serial || value.revision < source.revision) return;
        source.serial = value.serial;
        source.revision = value.revision;
        await this.runtime.call("video.control", { token: source.token, currentTime: value.currentTime, playing: value.playing,
            speed: value.speed, revision: value.revision, serial: value.serial, visible: value.visible });
    }

    async release(owner: number, sourceId?: string) {
        const closing: Promise<unknown>[] = [];
        for (const [capability, source] of this.sources) {
            if (source.owner !== owner || sourceId !== undefined && source.sourceId !== sourceId) continue;
            this.sources.delete(capability);
            source.aborter.abort();
            if (source.token) closing.push(this.runtime.call("video.close", { token: source.token }));
        }
        await Promise.all(closing);
    }

    async handle(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const capability = url.pathname.slice(1);
        const source = url.protocol === `${PLAYBACK_STREAM_PROTOCOL}:` && url.hostname === "video" && !url.port
            && !url.username && !url.password && !url.hash && /^[a-f0-9]{48}$/.test(capability) ? this.sources.get(capability) : undefined;
        if (!source?.endpoint) return new Response(null, { status: 404 });
        if (request.method !== "GET") return new Response(null, { status: 405 });
        const after = url.searchParams.get("after") ?? "0";
        if (!/^\d{1,16}$/.test(after) || !Number.isSafeInteger(Number(after))
            || [...url.searchParams.keys()].some((name) => name !== "after") || url.searchParams.getAll("after").length > 1) {
            return new Response(null, { status: 400 });
        }
        if (source.polling) return new Response(null, { status: 429 });
        source.polling = true;
        try {
            const signal = AbortSignal.any([request.signal, source.aborter.signal, AbortSignal.timeout(25_000)]);
            const response = await fetchLoopback(`${source.endpoint}?after=${after}`, { signal });
            const headers = new Headers({ "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
            for (const name of ["content-type", "content-length", "x-baka-frame-id", "x-baka-width", "x-baka-height", "x-baka-time", "x-baka-revision", "x-baka-eof"]) {
                const value = response.headers.get(name);
                if (value) headers.set(name, value);
            }
            headers.set("Access-Control-Expose-Headers", "X-Baka-Frame-Id,X-Baka-Width,X-Baka-Height,X-Baka-Time,X-Baka-Revision,X-Baka-Eof");
            if (response.status === 200) {
                const width = Number(headers.get("x-baka-width"));
                const height = Number(headers.get("x-baka-height"));
                const length = Number(headers.get("content-length"));
                if (!Number.isInteger(width) || width < 1 || width > 4096 || !Number.isInteger(height) || height < 1 || height > 2160
                    || length !== width * height * 4) {
                    void response.body?.cancel();
                    throw new Error("Invalid native video frame dimensions");
                }
                // Keep the in-flight guard through the bounded body read.
                const bytes = await response.arrayBuffer();
                if (bytes.byteLength !== length) throw new Error("Incomplete native video frame");
                return new Response(bytes, { headers });
            }
            if (response.status === 204) return new Response(null, { status: 204, headers });
            const message = (await response.text()).slice(0, 4096);
            return new Response(message, { status: response.status === 410 ? 410 : 422, headers });
        } catch (error) {
            if (source.aborter.signal.aborted || request.signal.aborted) return new Response(null, { status: 410 });
            return new Response(error instanceof Error ? error.message : "Native video frame failed", { status: 502 });
        } finally {
            source.polling = false;
        }
    }

    dispose() {
        for (const source of this.sources.values()) source.aborter.abort();
        this.sources.clear();
        this.runtime.dispose();
    }
}
