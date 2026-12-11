export type NativePlaybackState =
    | "none"
    | "buffering"
    | "playing"
    | "paused"
    | "error";

/**
 * Why an `error` snapshot happened.
 * `audio-device` means the output endpoint went away (unplugged headphones,
 * disabled device); the media itself is still fine and must not be skipped.
 */
export type NativePlaybackErrorKind = "playback" | "audio-device";

export interface INativePlaybackSnapshot {
    sourceId: string;
    state: NativePlaybackState;
    currentTime: number;
    duration: number;
    volume: number;
    speed: number;
    ended?: boolean;
    error?: string;
    /** Only meaningful when `state` is `error`. Defaults to `playback`. */
    errorKind?: NativePlaybackErrorKind;
    /** One-shot: an audio output device disappeared since the previous snapshot. */
    audioDeviceRemoved?: boolean;
    /** One-shot: an audio output device appeared since the previous snapshot. */
    audioDeviceAdded?: boolean;
}

export interface INativePlaybackCapabilities {
    available: boolean;
    engine: "chromium-rust";
    rustDecoderAvailable?: boolean;
    systemMediaControls?: boolean;
    systemMediaControlsActive?: boolean;
    version?: string;
    clientApiVersion?: string;
    mediaBackend?: string;
    decoders?: string[];
    protocols?: string[];
}

export interface IPreparePlaybackSource {
    sourceId: string;
    url: string;
    headers?: Record<string, string>;
    decode?: boolean;
}

export interface IPreparedPlaybackSource {
    url: string;
    mode: "chromium" | "rust";
    duration?: number;
}

export interface IPrepareVideoSource {
    sourceId: string;
    url: string;
    headers?: Record<string, string>;
}

export interface IPreparedVideoSource {
    sourceId: string;
    mode: "chromium" | "native";
    frameUrl?: string;
    width?: number;
    height?: number;
    duration?: number;
    profile?: number;
    outputDynamicRange?: "sdr";
}

export interface IVideoClockUpdate {
    sourceId: string;
    currentTime: number;
    playing: boolean;
    speed: number;
    revision: number;
    serial: number;
    visible: boolean;
}

export interface IVideoPlaybackSession {
    sourceId: string;
    title: string;
    artist: string;
    album: string;
    artwork: string;
    appMediaId: string;
}

export interface INativeVideoSource {
    key: string;
    label: string;
    url: string;
    backupUrls?: string[];
    headers?: Record<string, string>;
    width?: number;
    height?: number;
    dynamicRange?: IPlugin.VideoDynamicRange;
}

export type NativeVideoCommand =
    | { operation: "play"; sourceId: string }
    | { operation: "pause"; sourceId: string }
    | { operation: "seek"; sourceId: string; seconds: number }
    | { operation: "volume"; sourceId: string; volume: number }
    | { operation: "speed"; sourceId: string; speed: number };
