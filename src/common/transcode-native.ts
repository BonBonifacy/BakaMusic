import { pathToFileURL } from "url";
import { AudioRuntimeClient } from "./audio-runtime-client";
import type { IDownloadTranscodeOptions, IDownloadTranscodeResult } from "./audio-transcode";

let client: AudioRuntimeClient | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let activeRequests = 0;

async function request<T>(method: "audio.probe" | "audio.transcode", params: object, timeoutMs: number) {
    const executable = process.env.BAKA_AUDIO_RUNTIME_PATH;
    if (!executable) throw new Error("Rust audio runtime path is missing");
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    client ??= new AudioRuntimeClient(executable);
    activeRequests++;
    try {
        return await client.call<T>(method, params, timeoutMs);
    } finally {
        activeRequests--;
        if (activeRequests === 0) {
            idleTimer = setTimeout(() => {
                client?.dispose();
                client = null;
                idleTimer = null;
            }, 10_000);
            idleTimer.unref();
        }
    }
}

export async function probeAudioCodecRust(inputPath: string) {
    const result = await request<{ codec: string }>("audio.probe", { url: pathToFileURL(inputPath).href }, 30_000);
    return result.codec;
}

/** Rust publishes atomically; the caller validates output before deleting source. */
export function transcodeRust(inputPath: string, options: IDownloadTranscodeOptions) {
    return request<IDownloadTranscodeResult>("audio.transcode", {
        input: inputPath,
        options: { ...options, deleteSource: false },
    }, 15 * 60 * 1000);
}
