import type { INativePlaybackSnapshot, IPreparedVideoSource, IVideoClockUpdate } from "@shared/native-playback/common";
import type { ChromiumVideoSource, MediaBridge } from "./chromium-video";

export interface NativeVideoBridge extends MediaBridge {
    prepareVideo(request: { sourceId: string; url: string; headers?: Record<string, string> }): Promise<IPreparedVideoSource>;
    updateVideoClock(clock: IVideoClockUpdate): Promise<void>;
    releaseVideo(sourceId: string): Promise<void>;
}

/** Sound remains in Chromium; the Rust decoder follows its clock and supplies SDR RGBA. */
export class NativeVideoController {
    private disposed = false;
    private failed = false;
    private revision = 0;
    private serial = 0;
    private lastFrame = 0;
    private aborter = new AbortController();
    private listeners: Array<() => void> = [];
    private leases = new Set<string>();
    private cancelMetadata?: () => void;
    private clockRunning = false;
    private clockPending = false;
    private interval?: ReturnType<typeof setInterval>;
    private audioAttempt = 0;
    private recoveringAudio = false;
    private rustAudio = false;

    constructor(
        private readonly audio: HTMLAudioElement,
        private readonly canvas: HTMLCanvasElement,
        private readonly bridge: NativeVideoBridge,
        private readonly prepared: IPreparedVideoSource,
        private readonly publish: (snapshot: INativePlaybackSnapshot) => void,
        private readonly sessionId: string,
    ) {}

    async load(source: ChromiumVideoSource, time: number, playing: boolean, volume: number, speed: number) {
        this.canvas.style.display = "block";
        this.canvas.style.visibility = "hidden";
        for (const event of ["playing", "pause", "waiting", "timeupdate", "ended", "ratechange", "seeked"] as const) {
            const listener = () => {
                if (this.disposed || this.failed) return;
                this.snapshot(event === "waiting" ? "buffering" : undefined);
                this.queueClock();
            };
            this.audio.addEventListener(event, listener);
            this.listeners.push(() => this.audio.removeEventListener(event, listener));
        }
        const page = this.canvas.ownerDocument;
        const visibility = () => this.queueClock();
        page.addEventListener("visibilitychange", visibility);
        page.addEventListener("fullscreenchange", visibility);
        this.listeners.push(() => page.removeEventListener("visibilitychange", visibility), () => page.removeEventListener("fullscreenchange", visibility));
        this.snapshot("buffering");
        try {
            await this.loadAudio(source, time);
            if (this.disposed) return;
            this.audio.volume = volume;
            this.audio.playbackRate = speed;
            this.revision += 1;
            await this.sendClock();
            if (this.disposed) return;
            this.interval = setInterval(() => this.queueClock(), 100);
            void this.poll().catch((reason: unknown) => {
                if (!this.disposed && !this.aborter.signal.aborted) this.fail(reason);
            });
            if (playing) {
                try {
                    await this.audio.play();
                } catch {
                    await this.loadAudio(source, time, true);
                    if (!this.disposed) await this.audio.play();
                }
            }
            if (this.disposed) return;
            this.snapshot();
            const error = () => {
                if (this.disposed || this.failed) return;
                if (this.recoveringAudio) return;
                if (this.rustAudio) {
                    this.fail(new Error(this.audio.error?.message || "Rust video audio playback failed"));
                    return;
                }
                this.recoveringAudio = true;
                const time = this.audio.currentTime;
                const playing = !this.audio.paused;
                const speed = this.audio.playbackRate;
                const volume = this.audio.volume;
                void this.loadAudio(source, time, true).then(async () => {
                    if (this.disposed) return;
                    this.audio.playbackRate = speed;
                    this.audio.volume = volume;
                    if (playing) await this.audio.play();
                    this.revision += 1;
                    this.queueClock();
                }).catch((reason: unknown) => this.fail(reason)).finally(() => {
                    this.recoveringAudio = false;
                });
            };
            this.audio.addEventListener("error", error);
            this.listeners.push(() => this.audio.removeEventListener("error", error));
        } catch (reason) {
            if (!this.disposed) this.fail(reason);
            throw reason;
        }
    }

    private async loadAudio(source: ChromiumVideoSource, time: number, forceDecode = false) {
        const urls = source.audioUrl ? [source.audioUrl, ...source.audioBackupUrls ?? []] : [source.url, ...source.backupUrls ?? []];
        let failure: unknown = new Error("Video audio unavailable");
        for (const url of urls) {
            for (const decode of forceDecode ? [true] : [false, true]) {
                if (this.disposed) return;
                const id = `${this.prepared.sourceId}-audio-${++this.audioAttempt}`;
                this.leases.add(id);
                try {
                    const prepared = await this.bridge.prepareSource({ sourceId: id, url, headers: source.audioHeaders ?? source.headers, decode });
                    if (this.disposed) {
                        await this.bridge.releaseSource(id);
                        return;
                    }
                    await this.metadata(prepared.url);
                    if (this.disposed) return;
                    this.audio.currentTime = Math.min(time, Number.isFinite(this.audio.duration) ? this.audio.duration : time);
                    this.rustAudio = decode;
                    const replaced = [...this.leases].filter((lease) => lease !== id);
                    for (const lease of replaced) this.leases.delete(lease);
                    await Promise.all(replaced.map((lease) => this.bridge.releaseSource(lease)));
                    return;
                } catch (reason) {
                    failure = reason;
                    this.leases.delete(id);
                    await this.bridge.releaseSource(id).catch(() => undefined);
                }
            }
        }
        throw failure;
    }

    private metadata(url: string) {
        return new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                this.audio.removeEventListener("loadedmetadata", ready);
                this.audio.removeEventListener("error", error);
                clearTimeout(timer);
                this.cancelMetadata = undefined;
            };
            const ready = () => {
                cleanup(); resolve();
            };
            const error = () => {
                cleanup(); reject(new Error(this.audio.error?.message || "Chromium cannot decode video audio"));
            };
            const timer = setTimeout(error, 30_000);
            this.cancelMetadata = () => {
                cleanup(); reject(new DOMException("Retired video audio", "AbortError"));
            };
            this.audio.addEventListener("loadedmetadata", ready);
            this.audio.addEventListener("error", error);
            this.audio.src = url;
            this.audio.load();
        });
    }

    private clock(): IVideoClockUpdate {
        return { sourceId: this.prepared.sourceId, currentTime: this.audio.currentTime || 0, playing: !this.audio.paused && !this.audio.ended && this.audio.readyState >= 3, speed: this.audio.playbackRate, revision: this.revision, serial: ++this.serial, visible: !this.canvas.ownerDocument.hidden };
    }

    private async sendClock() {
        if (!this.disposed && !this.failed) await this.bridge.updateVideoClock(this.clock());
    }

    private queueClock() {
        if (this.disposed || this.failed) return;
        this.clockPending = true;
        if (this.clockRunning) return;
        this.clockRunning = true;
        void (async () => {
            while (this.clockPending && !this.disposed && !this.failed) {
                this.clockPending = false;
                await this.sendClock();
            }
        })().catch((reason: unknown) => this.fail(reason)).finally(() => {
            this.clockRunning = false;
        });
    }

    private async poll() {
        if (!this.prepared.frameUrl) throw new Error("Native video frame transport is missing");
        while (!this.disposed && !this.failed) {
            const response = await fetch(`${this.prepared.frameUrl}?after=${this.lastFrame}`, { signal: this.aborter.signal, cache: "no-store" });
            if (this.disposed) return;
            if (response.status === 204) {
                // EOF can reply immediately. Bound idle reads while retaining seek liveness.
                await new Promise<void>((resolve) => {
                    const finish = () => {
                        clearTimeout(timer);
                        this.aborter.signal.removeEventListener("abort", finish);
                        resolve();
                    };
                    const timer = setTimeout(finish, 100);
                    this.aborter.signal.addEventListener("abort", finish, { once: true });
                    if (this.aborter.signal.aborted) finish();
                });
                continue;
            }
            if (!response.ok) throw new Error(`Native video: ${await response.text() || response.status}`);
            const header = (name: string) => {
                const value = response.headers.get(name === "Id" ? "X-Baka-Frame-Id" : `X-Baka-${name}`);
                if (!value || !/^\d+$/.test(value)) throw new Error("Native video frame header is invalid");
                return Number(value);
            };
            const id = header("Id");
            const width = header("Width");
            const height = header("Height");
            const revision = header("Revision");
            if (![id, width, height, revision].every(Number.isSafeInteger) || id <= this.lastFrame || width <= 0 || height <= 0 || width * height > 4096 * 2160) throw new Error("Native video frame metadata is invalid");
            const bytes = await response.arrayBuffer();
            if (this.disposed) return;
            if (bytes.byteLength !== width * height * 4) throw new Error("Native video frame size is invalid");
            this.lastFrame = id;
            if (revision !== this.revision || this.canvas.ownerDocument.hidden) continue;
            const context = this.canvas.getContext("2d", { alpha: false });
            if (!context) throw new Error("Native video canvas is unavailable");
            if (this.canvas.width !== width) this.canvas.width = width;
            if (this.canvas.height !== height) this.canvas.height = height;
            context.putImageData(new ImageData(new Uint8ClampedArray(bytes), width, height), 0, 0);
            this.canvas.style.visibility = "visible";
        }
    }

    async command(command: { operation: string; seconds?: number; volume?: number; speed?: number }) {
        if (this.disposed || this.failed) return;
        if (command.operation === "play") await this.audio.play();
        else if (command.operation === "pause") this.audio.pause();
        else if (command.operation === "seek") {
            this.revision += 1;
            this.canvas.style.visibility = "hidden";
            this.audio.currentTime = Math.max(0, command.seconds ?? 0);
        } else if (command.operation === "volume") this.audio.volume = command.volume ?? 1;
        else if (command.operation === "speed") this.audio.playbackRate = command.speed ?? 1;
        this.queueClock();
        this.snapshot();
    }

    private snapshot(state?: INativePlaybackSnapshot["state"], error?: string) {
        if (this.disposed || (this.failed && state !== "error")) return;
        this.publish({ sourceId: this.sessionId, state: state ?? (this.audio.paused ? "paused" : "playing"), currentTime: this.audio.currentTime || 0, duration: Number.isFinite(this.audio.duration) ? this.audio.duration : this.prepared.duration ?? 0, volume: this.audio.volume, speed: this.audio.playbackRate, ended: this.audio.ended, error });
    }

    private fail(reason: unknown) {
        if (this.disposed || this.failed) return;
        this.failed = true;
        this.audio.pause();
        this.aborter.abort();
        if (this.interval) clearInterval(this.interval);
        this.snapshot("error", reason instanceof Error ? reason.message : String(reason));
        const leases = [...this.leases];
        this.leases.clear();
        void Promise.all(leases.map((id) => this.bridge.releaseSource(id).catch(() => undefined)));
        void this.bridge.releaseVideo(this.prepared.sourceId).catch(() => undefined);
    }

    async dispose() {
        this.disposed = true;
        this.aborter.abort();
        this.cancelMetadata?.();
        if (this.interval) clearInterval(this.interval);
        for (const remove of this.listeners) remove();
        this.audio.pause();
        this.audio.removeAttribute("src");
        this.audio.load();
        this.canvas.style.display = "none";
        await Promise.all([this.bridge.releaseVideo(this.prepared.sourceId), ...[...this.leases].map((id) => this.bridge.releaseSource(id))]);
    }
}
