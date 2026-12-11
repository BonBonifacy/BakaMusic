import type { INativePlaybackSnapshot, NativeVideoCommand } from "@shared/native-playback/common";
import { attachHlsVideo } from "./hls-video";

export interface ChromiumVideoSource {
    url: string;
    backupUrls?: string[];
    headers?: Record<string, string>;
    audioUrl?: string;
    audioHeaders?: Record<string, string>;
    audioBackupUrls?: string[];
    mimeType?: string;
}

export interface MediaBridge {
    prepareSource(request: { sourceId: string; url: string; headers?: Record<string, string>; decode?: boolean }): Promise<{ url: string }>;
    releaseSource(sourceId: string): Promise<void>;
}

/** Owns DOM media and the exact proxy leases belonging to each load revision. */
export class ChromiumVideoController {
    private revision = 0;
    private disposed = false;
    private failed = false;
    private leases = new Set<string>();
    private cancelLoad?: () => void;
    private source?: ChromiumVideoSource;
    private backupIndex = 0;
    private audioBackupIndex = 0;
    private decodedAudio = false;
    private desiredPlaying = false;
    private pendingTime = 0;
    private readonly listeners: Array<() => void> = [];
    private hlsAborter = new AbortController();

    constructor(
        private readonly video: HTMLVideoElement,
        private readonly audio: HTMLAudioElement,
        private readonly bridge: MediaBridge,
        private readonly sourceId: string,
        private readonly publish: (snapshot: INativePlaybackSnapshot) => void,
    ) {
        for (const event of ["playing", "pause", "waiting", "timeupdate", "durationchange", "ended", "volumechange", "ratechange"] as const) {
            const listener = () => {
                if (this.disposed || this.failed || !this.source) return;
                if (event === "waiting") this.audio.pause();
                if (event === "playing" && this.source.audioUrl && this.desiredPlaying) {
                    const revision = this.revision;
                    this.syncAudio();
                    void this.audio.play().catch((error: unknown) => {
                        if (this.current(revision)) this.fail(error);
                    });
                }
                if (event === "pause" || event === "ended") this.audio.pause();
                if (event === "ended") this.desiredPlaying = false;
                if (event === "timeupdate") this.syncAudio();
                this.snapshot(event === "waiting" ? "buffering" : undefined, undefined, event === "ended");
            };
            video.addEventListener(event, listener);
            this.listeners.push(() => video.removeEventListener(event, listener));
        }
        const videoError = () => this.retry(false);
        const audioError = () => this.retry(true);
        video.addEventListener("error", videoError);
        audio.addEventListener("error", audioError);
        this.listeners.push(() => video.removeEventListener("error", videoError), () => audio.removeEventListener("error", audioError));
    }

    async load(source: ChromiumVideoSource, preserve = true, initial?: { time: number; playing: boolean }): Promise<void> {
        if (this.disposed) return;
        this.pendingTime = preserve ? this.video.currentTime || this.pendingTime : 0;
        if (!preserve) this.desiredPlaying = true;
        if (initial) {
            this.pendingTime = initial.time;
            this.desiredPlaying = initial.playing;
        }
        this.source = source;
        this.backupIndex = 0;
        this.audioBackupIndex = 0;
        this.decodedAudio = false;
        await this.loadRevision();
    }

    private async loadRevision(): Promise<void> {
        const source = this.source;
        if (!source || this.disposed) return;
        const revision = ++this.revision;
        this.failed = false;
        this.cancelLoad?.();
        this.cancelLoad = undefined;
        this.hlsAborter.abort();
        this.hlsAborter = new AbortController();
        this.video.pause();
        this.audio.pause();
        this.detachMedia();
        await this.releaseLeases();
        if (!this.current(revision)) return;
        this.snapshot("buffering");
        const leaseIds: string[] = [];
        let preparing: "video" | "audio" | undefined = "video";
        const prepare = async (kind: string, url: string, headers?: Record<string, string>, decode?: boolean) => {
            const sourceId = `${this.sourceId}-${revision}-${kind}`;
            leaseIds.push(sourceId);
            this.leases.add(sourceId);
            const prepared = await this.bridge.prepareSource({ sourceId, url, headers, decode });
            if (!this.current(revision)) {
                this.leases.delete(sourceId);
                await this.bridge.releaseSource(sourceId);
                throw new DOMException("Retired video source", "AbortError");
            }
            return prepared.url;
        };
        try {
            const videoUrl = await prepare("video", [source.url, ...source.backupUrls ?? []][this.backupIndex], source.headers);
            preparing = "audio";
            const audioUrl = source.audioUrl ? await prepare("audio", [source.audioUrl, ...source.audioBackupUrls ?? []][this.audioBackupIndex], source.audioHeaders ?? source.headers, this.decodedAudio) : "";
            preparing = undefined;
            if (!this.current(revision)) return;
            this.video.muted = Boolean(audioUrl);
            const upstreamVideo = [source.url, ...source.backupUrls ?? []][this.backupIndex];
            const ready = [this.waitForMetadata(this.video, videoUrl, upstreamVideo, source.headers, source.mimeType)];
            if (audioUrl) ready.push(this.waitForMetadata(this.audio, audioUrl, this.decodedAudio ? undefined : [source.audioUrl ?? "", ...source.audioBackupUrls ?? []][this.audioBackupIndex], source.audioHeaders ?? source.headers));
            await Promise.all(ready);
            if (!this.current(revision)) return;
            this.video.currentTime = Math.max(0, Math.min(this.pendingTime, Number.isFinite(this.video.duration) ? this.video.duration : this.pendingTime));
            this.syncAudio(true);
            if (this.desiredPlaying) await this.play();
            else this.snapshot("paused");
        } catch (error) {
            if (this.current(revision) && !(error instanceof DOMException && error.name === "AbortError")) {
                if (preparing === "video" && this.backupIndex < (source.backupUrls?.length ?? 0)) {
                    this.backupIndex += 1;
                    await this.loadRevision();
                    return;
                }
                if (preparing === "audio" && this.audioBackupIndex < (source.audioBackupUrls?.length ?? 0)) {
                    this.audioBackupIndex += 1;
                    this.decodedAudio = false;
                    await this.loadRevision();
                    return;
                }
                this.fail(error);
                throw error;
            }
        } finally {
            if (!this.current(revision)) {
                await Promise.all(leaseIds.map((id) => this.bridge.releaseSource(id).catch(() => undefined)));
            }
        }
    }

    private waitForMetadata(media: HTMLMediaElement, url: string, upstream?: string, headers?: Record<string, string>, mimeType = "") {
        const previousCancel = this.cancelLoad;
        const revision = this.revision;
        return new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                media.removeEventListener("loadedmetadata", ready);
                media.removeEventListener("error", failed);
                clearTimeout(timeout);
            };
            const ready = () => {
                cleanup();
                resolve();
            };
            const failed = () => {
                cleanup();
                reject(new Error(this.mediaError(media)));
            };
            const timeout = setTimeout(() => {
                cleanup();
                reject(new Error("Video source timed out"));
            }, 30_000);
            this.cancelLoad = () => {
                previousCancel?.();
                cleanup();
                reject(new DOMException("Retired video source", "AbortError"));
            };
            media.addEventListener("loadedmetadata", ready);
            media.addEventListener("error", failed);
            if (upstream && (/\.m3u8(?:[?#]|$)/i.test(upstream) || /mpegurl/i.test(mimeType))) {
                void attachHlsVideo(media, upstream, headers, `${this.sourceId}-${revision}-${media === this.audio ? "audio" : "video"}`, this.bridge, this.hlsAborter.signal, (reason) => {
                    if (this.current(revision)) {
                        this.retry(media === this.audio, reason);
                    }
                }).catch((reason: unknown) => {
                    cleanup();
                    reject(reason);
                });
            } else {
                media.src = url;
                media.load();
            }
        });
    }

    private retry(audio: boolean, reason?: Error) {
        if (this.disposed || !this.source) return;
        const media = audio ? this.audio : this.video;
        // Preserve the requested time while metadata is still loading.
        if (this.video.readyState > 0) this.pendingTime = this.video.currentTime;
        if (audio && !this.decodedAudio && media.error?.code === 4) {
            this.decodedAudio = true;
        } else if (audio && this.audioBackupIndex < (this.source.audioBackupUrls?.length ?? 0)) {
            this.audioBackupIndex += 1;
            this.decodedAudio = false;
        } else if (!audio && this.backupIndex < (this.source.backupUrls?.length ?? 0)) {
            this.backupIndex += 1;
        } else {
            this.cancelLoad?.();
            this.fail(reason ?? new Error(this.mediaError(media)));
            return;
        }
        void this.loadRevision().catch(() => undefined);
    }

    private mediaError(media: HTMLMediaElement) {
        return media.error?.code === 3 || media.error?.code === 4
            ? "Chromium cannot decode this video/audio codec. Choose another quality or source."
            : media.error?.message || "Video source could not be loaded";
    }

    private current(revision: number) {
        return !this.disposed && revision === this.revision;
    }

    private syncAudio(force = false) {
        if (!this.source?.audioUrl || this.audio.readyState === 0) return;
        if (force || Math.abs(this.audio.currentTime - this.video.currentTime) > 0.25) this.audio.currentTime = this.video.currentTime;
        this.audio.playbackRate = this.video.playbackRate;
        this.audio.volume = this.video.volume;
    }

    private async play() {
        if (this.failed) return;
        const revision = this.revision;
        this.desiredPlaying = true;
        this.syncAudio(true);
        await this.video.play();
        if (!this.current(revision) || !this.desiredPlaying) return;
        if (this.source?.audioUrl) await this.audio.play();
    }

    async command(command: Omit<NativeVideoCommand, "sourceId"> & { seconds?: number; volume?: number; speed?: number }) {
        if (this.disposed) return;
        if (command.operation === "play") await this.play();
        else if (command.operation === "pause") {
            this.desiredPlaying = false;
            this.video.pause();
            this.audio.pause();
        } else if (command.operation === "seek") {
            this.pendingTime = Math.max(0, command.seconds ?? 0);
            if (this.video.readyState > 0) this.video.currentTime = this.pendingTime;
            this.syncAudio(true);
        } else if (command.operation === "volume") {
            this.video.volume = Math.max(0, Math.min(1, command.volume ?? 1));
            this.audio.volume = this.video.volume;
        } else if (command.operation === "speed") {
            this.video.playbackRate = command.speed ?? 1;
            this.audio.playbackRate = this.video.playbackRate;
        }
        this.snapshot();
    }

    private snapshot(state?: INativePlaybackSnapshot["state"], error?: string, ended = false) {
        if (this.disposed || (this.failed && state !== "error")) return;
        this.publish({ sourceId: this.sourceId, state: state ?? (this.video.paused ? "paused" : "playing"), currentTime: this.video.currentTime || 0, duration: Number.isFinite(this.video.duration) ? this.video.duration : 0, volume: this.video.volume, speed: this.video.playbackRate, ended, error });
    }

    private fail(error: unknown) {
        if (this.disposed) return;
        this.failed = true;
        this.video.pause();
        this.audio.pause();
        this.snapshot("error", error instanceof Error ? error.message : String(error));
        this.hlsAborter.abort();
        void this.releaseLeases();
    }

    private detachMedia() {
        for (const media of [this.video, this.audio]) {
            media.removeAttribute("src");
            media.load();
        }
    }

    private async releaseLeases() {
        const leases = [...this.leases];
        this.leases.clear();
        await Promise.all(leases.map((id) => this.bridge.releaseSource(id).catch(() => undefined)));
    }

    async dispose() {
        this.disposed = true;
        this.revision += 1;
        this.cancelLoad?.();
        this.hlsAborter.abort();
        for (const remove of this.listeners) remove();
        this.video.pause();
        this.audio.pause();
        this.detachMedia();
        await this.releaseLeases();
    }
}
