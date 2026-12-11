import type { HlsConfig, LoaderCallbacks, LoaderConfiguration, LoaderContext } from "hls.js";
import type { MediaBridge } from "./chromium-video";

/** Proxy every playlist, key and segment with the same scoped source headers. */
export async function attachHlsVideo(
    media: HTMLMediaElement,
    url: string,
    headers: Record<string, string> | undefined,
    sourceId: string,
    bridge: MediaBridge,
    signal: AbortSignal,
    onFatal: (reason: Error) => void,
): Promise<() => void> {
    const { default: Hls, XhrLoader, Events } = await import("hls.js");
    if (signal.aborted) return () => undefined;
    if (!Hls.isSupported()) throw new Error("Chromium HLS playback is unavailable for this codec");
    let sequence = 0;
    class ScopedLoader extends XhrLoader {
        private lease = "";
        private canceled = false;
        private generation = 0;
        private readonly onAbort = () => this.abort();
        constructor(config: HlsConfig) {
            super(config);
            signal.addEventListener("abort", this.onAbort, { once: true });
        }
        private release(lease = this.lease) {
            if (lease === this.lease) this.lease = "";
            if (lease) void bridge.releaseSource(lease).catch(() => undefined);
        }
        load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>) {
            this.canceled = false;
            const generation = ++this.generation;
            const lease = `${sourceId}-hls-${++sequence}`;
            this.lease = lease;
            void bridge.prepareSource({ sourceId: lease, url: context.url, headers }).then((source) => {
                if (this.canceled || signal.aborted || generation !== this.generation) {
                    void bridge.releaseSource(lease).catch(() => undefined);
                    return;
                }
                super.load({ ...context, url: source.url }, config, {
                    ...callbacks,
                    onSuccess: (response, stats, _context, details) => {
                        // Relative segment URLs resolve against the final upstream
                        // manifest, never against the opaque local token URL.
                        response.url = details?.getResponseHeader?.("x-baka-upstream-url") || context.url;
                        this.release(lease);
                        callbacks.onSuccess(response, stats, context, details);
                    },
                    onError: (error, _context, details, stats) => {
                        this.release(lease);
                        callbacks.onError(error, context, details, stats);
                    },
                    onTimeout: (stats, _context, details) => {
                        this.release(lease);
                        callbacks.onTimeout(stats, context, details);
                    },
                    onProgress: (stats, _context, data, details) => callbacks.onProgress?.(stats, context, data, details),
                });
            }).catch(() => {
                this.release(lease);
                if (!this.canceled && !signal.aborted && generation === this.generation) callbacks.onError({ code: 0, text: "HLS source request failed" }, context, null, this.stats);
            });
        }
        abort() {
            this.canceled = true;
            this.generation += 1;
            super.abort();
            this.release();
        }
        destroy() {
            this.canceled = true;
            this.generation += 1;
            signal.removeEventListener("abort", this.onAbort);
            super.destroy();
            this.release();
        }
    }
    const hls = new Hls({ loader: ScopedLoader, enableWorker: true });
    const dispose = () => hls.destroy();
    signal.addEventListener("abort", dispose, { once: true });
    hls.on(Events.ERROR, (_event, error) => {
        if (!signal.aborted && error.fatal) onFatal(new Error(`Chromium HLS playback failed (${error.details}). Choose another quality or source.`));
    });
    hls.attachMedia(media);
    hls.loadSource(url);
    return () => {
        signal.removeEventListener("abort", dispose);
        dispose();
    };
}
