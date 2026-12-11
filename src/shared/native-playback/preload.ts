import { ipcRenderer } from "electron";
import exposeInMainWorld from "@/preload/expose-in-main-world";
import type { INativePlaybackCapabilities, INativePlaybackSnapshot, IPreparePlaybackSource, IPreparedPlaybackSource } from "./common";

export const mod = {
    getCapabilities: (): Promise<INativePlaybackCapabilities> => ipcRenderer.invoke("@shared/native-playback/capabilities"),
    prepareSource: (value: IPreparePlaybackSource): Promise<IPreparedPlaybackSource> => ipcRenderer.invoke("@shared/native-playback/prepare-source", value),
    releaseSource: async (sourceId: string): Promise<void> => {
        await ipcRenderer.invoke("@shared/native-playback/release-source", sourceId);
    },
    publishSnapshot: async (value: INativePlaybackSnapshot): Promise<void> => {
        await ipcRenderer.invoke("@shared/native-playback/publish-snapshot", value);
    },
    onSnapshot(callback: (snapshot: INativePlaybackSnapshot) => void) {
        const listener = (_event: Electron.IpcRendererEvent, value: INativePlaybackSnapshot) => callback(value);
        ipcRenderer.on("@shared/native-playback/snapshot", listener);
        return () => ipcRenderer.removeListener("@shared/native-playback/snapshot", listener);
    },
};
exposeInMainWorld("@shared/native-playback", mod);
