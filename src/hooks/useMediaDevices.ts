import { useCallback, useEffect, useState } from "react";

/** Chromium output device IDs stored in playback preferences. */
export type IOutputAudioDeviceOption = MediaDeviceInfo | {
    deviceId: string;
    label: string;
    kind: "audiooutput";
    groupId: string;
    toJSON: () => {
        deviceId: string;
        label: string;
        kind: "audiooutput";
        groupId: string;
    };
};

function createOutputDeviceOption(
    deviceId: string,
    label: string,
): IOutputAudioDeviceOption {
    const normalizedLabel = label || deviceId || "Default";
    const payload = {
        deviceId: deviceId || "auto",
        label: normalizedLabel,
        kind: "audiooutput" as const,
        groupId: "",
    };
    return {
        ...payload,
        toJSON: () => payload,
    };
}

function fromChromiumDevices(devices: MediaDeviceInfo[]): IOutputAudioDeviceOption[] {
    const outputs = devices.filter((item) => item.kind === "audiooutput");
    if (!outputs.length) {
        return [createOutputDeviceOption("auto", "Default")];
    }
    const mapped = outputs.map((item) =>
        createOutputDeviceOption(
            item.deviceId || "auto",
            item.label || item.deviceId || "Audio output",
        ),
    );
    if (!mapped.some((item) => item.deviceId === "auto" || item.deviceId === "default")) {
        mapped.unshift(createOutputDeviceOption("auto", "Default"));
    }
    return mapped;
}

/** Audio output devices available to Chromium playback. */
export function useOutputAudioDevices(): IOutputAudioDeviceOption[] | null {
    const [devices, setDevices] = useState<IOutputAudioDeviceOption[] | null>(null);

    const refresh = useCallback(async () => {
        try {
            if (!navigator.mediaDevices?.enumerateDevices) {
                setDevices([createOutputDeviceOption("auto", "Default")]);
                return;
            }
            const mediaDevices = await navigator.mediaDevices.enumerateDevices();
            setDevices(fromChromiumDevices(mediaDevices));
        } catch {
            setDevices([createOutputDeviceOption("auto", "Default")]);
        }
    }, []);

    useEffect(() => {
        void refresh();

        const media = navigator.mediaDevices;
        if (!media) {
            return;
        }

        const onDeviceChange = () => {
            void refresh();
        };
        media.addEventListener?.("devicechange", onDeviceChange);
        // Older Chromium also supports the ondevicechange property.
        if (!media.addEventListener && "ondevicechange" in media) {
            media.ondevicechange = onDeviceChange;
        }
        return () => {
            media.removeEventListener?.("devicechange", onDeviceChange);
            if (!media.addEventListener && media.ondevicechange === onDeviceChange) {
                media.ondevicechange = null;
            }
        };
    }, [refresh]);

    return devices;
}
