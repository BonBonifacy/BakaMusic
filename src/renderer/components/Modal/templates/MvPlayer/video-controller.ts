import type { INativePlaybackSnapshot, NativeVideoCommand } from "@shared/native-playback/common";
import { ChromiumVideoController, type ChromiumVideoSource } from "./chromium-video";
import { NativeVideoController, type NativeVideoBridge } from "./native-video";

/** Routes verified Dolby Vision containers to Rust; ordinary media stays in Chromium. */
export class VideoController {
    private revision = 0;
    private disposed = false;
    private active?: ChromiumVideoController | NativeVideoController;
    private snapshot?: INativePlaybackSnapshot;
    private probeId?: string;
    private playing = true;
    private time = 0;
    private volume = 1;
    private speed = 1;

    constructor(
        private readonly video: HTMLVideoElement,
        private readonly audio: HTMLAudioElement,
        private readonly canvas: HTMLCanvasElement,
        private readonly bridge: NativeVideoBridge,
        private readonly sessionId: string,
        private readonly publish: (snapshot: INativePlaybackSnapshot) => void,
        private readonly output: (label: string) => void,
    ) {}

    async load(source: ChromiumVideoSource, preserve = true) {
        if (this.disposed) return;
        const revision = ++this.revision;
        if (preserve && this.snapshot) {
            this.time = this.snapshot.currentTime;
        } else if (!preserve) {
            this.time = 0;
            this.playing = true;
        }
        const retired = this.active;
        const probeId = this.probeId;
        this.active = undefined;
        this.probeId = undefined;
        await retired?.dispose();
        if (probeId) await this.bridge.releaseVideo(probeId);
        if (!this.current(revision)) return;
        const urls = [source.url, ...source.backupUrls ?? []];
        for (let index = 0; index < urls.length; index++) {
            const sourceId = `${this.sessionId}-native-${revision}-${index}`;
            try {
                const prepared = await this.bridge.prepareVideo({ sourceId, url: urls[index], headers: source.headers });
                if (!this.current(revision)) {
                    await this.bridge.releaseVideo(sourceId);
                    return;
                }
                this.probeId = sourceId;
                let loaded = false;
                let retrying = false;
                const publish = (snapshot: INativePlaybackSnapshot) => {
                    if (!this.current(revision)) return;
                    if (loaded && snapshot.state === "error" && index + 1 < urls.length && !retrying) {
                        retrying = true;
                        this.snapshot = { ...snapshot, state: this.playing ? "playing" : "paused" };
                        void this.load({ ...source, url: urls[index + 1], backupUrls: urls.slice(index + 2) }).catch(() => undefined);
                        return;
                    }
                    this.snapshot = snapshot;
                    if (snapshot.ended) this.playing = false;
                    this.publish(snapshot);
                };
                if (prepared.mode === "native") {
                    this.video.style.display = "none";
                    this.output("Dolby Vision → SDR");
                    const active = new NativeVideoController(this.audio, this.canvas, this.bridge, prepared, publish, this.sessionId);
                    this.active = active;
                    await active.load({ ...source, url: urls[index], backupUrls: urls.slice(index + 1) }, this.time, this.playing, this.volume, this.speed);
                } else {
                    this.canvas.style.display = "none";
                    this.video.style.display = "block";
                    this.output("");
                    const active = new ChromiumVideoController(this.video, this.audio, this.bridge, this.sessionId, publish);
                    this.active = active;
                    await active.command({ operation: "volume", volume: this.volume });
                    await active.command({ operation: "speed", speed: this.speed });
                    // Every replacement URL must pass the container probe too.
                    await active.load({ ...source, url: urls[index], backupUrls: [] }, false, { time: this.time, playing: this.playing });
                }
                loaded = true;
                return;
            } catch (reason) {
                if (!this.current(revision)) return;
                await this.active?.dispose();
                this.active = undefined;
                await this.bridge.releaseVideo(sourceId).catch(() => undefined);
                this.probeId = undefined;
                if (index === urls.length - 1) {
                    this.publish({ sourceId: this.sessionId, currentTime: this.time, duration: 0, volume: this.volume, speed: this.speed, state: "error", error: reason instanceof Error ? reason.message : String(reason) });
                    throw reason;
                }
            }
        }
    }

    private current(revision: number) {
        return !this.disposed && revision === this.revision;
    }

    async command(command: Omit<NativeVideoCommand, "sourceId"> & { seconds?: number; volume?: number; speed?: number }) {
        if (command.operation === "volume") this.volume = command.volume ?? 1;
        else if (command.operation === "speed") this.speed = command.speed ?? 1;
        else if (command.operation === "seek") {
            this.time = command.seconds ?? 0;
            if (this.snapshot) this.snapshot = { ...this.snapshot, currentTime: this.time };
        } else if (command.operation === "play") this.playing = true;
        else if (command.operation === "pause") this.playing = false;
        await this.active?.command(command);
    }

    async dispose() {
        this.disposed = true;
        this.revision += 1;
        const active = this.active;
        this.active = undefined;
        await active?.dispose();
        if (this.probeId) await this.bridge.releaseVideo(this.probeId);
    }
}
