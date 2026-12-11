import fs from "fs/promises";
import { availableParallelism, totalmem } from "os";
import path from "path";
import {
    type IDownloadTranscodeOptions,
    type IDownloadTranscodeResult,
    isTranscodableContainer,
    resolveNativeTranscodeConcurrency,
} from "@/common/audio-transcode";
import { probeAudioCodecRust, transcodeRust } from "@/common/transcode-native";

export const probeAudioCodec = probeAudioCodecRust;

// The control client allows sixteen requests; keep queued work outside the RPC.
const transcodeConcurrency = Math.min(16, resolveNativeTranscodeConcurrency(availableParallelism(), totalmem()));
const pendingTranscodes: Array<() => void> = [];
let activeTranscodes = 0;

function enqueue<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const run = () => {
            activeTranscodes++;
            void task().then(resolve, reject).finally(() => {
                activeTranscodes--;
                pendingTranscodes.shift()?.();
            });
        };
        if (activeTranscodes < transcodeConcurrency) run();
        else pendingTranscodes.push(run);
    });
}

/** Conversion failures preserve the downloaded file and remain visible to callers. */
export async function transcodeDownloadedFile(filePath: string, options: IDownloadTranscodeOptions): Promise<IDownloadTranscodeResult> {
    if (options.mode !== "auto" || !isTranscodableContainer(filePath)) {
        return { filePath, transcoded: false };
    }
    return enqueue(async () => {
        try {
            const original = await fs.stat(filePath);
            const result = await transcodeRust(filePath, options);
            if (result.error || !result.transcoded) {
                return { ...result, filePath, transcoded: false };
            }
            const output = path.resolve(result.filePath);
            const input = path.resolve(filePath);
            if ((result.format !== "mp3" && result.format !== "flac")
                || path.extname(output).toLowerCase() !== `.${result.format}`
                || output === input || path.dirname(output) !== path.dirname(input)) {
                throw new Error("Rust transcoder returned an invalid output path");
            }
            const converted = await fs.stat(output);
            if (!converted.isFile() || converted.size <= 0) throw new Error("Transcoded file is empty or invalid");
            if (options.deleteSource) {
                const current = await fs.stat(filePath);
                if (current.size !== original.size || current.mtimeMs !== original.mtimeMs
                    || current.ino !== original.ino || current.dev !== original.dev) {
                    return { ...result, error: "Source changed during conversion; original file was retained" };
                }
                await fs.unlink(filePath);
            }
            return result;
        } catch (error) {
            return { filePath, transcoded: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
}
