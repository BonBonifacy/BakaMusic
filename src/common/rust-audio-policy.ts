/** Select by actual codec, independently of source names and quality labels. */
export function requiresRustAudio(source: { url?: string; audioInfo?: { codec?: string } }): boolean {
    const codec = typeof source.audioInfo?.codec === "string" ? source.audioInfo.codec.toLowerCase().replace(/[-_\s.]/g, "") : "";
    if (["eac3", "ec3", "ac4", "av3a"].includes(codec)) return true;
    try {
        return /\.(?:eac3|ec3|ac4|av3a)$/i.test(new URL(source.url ?? "").pathname);
    } catch {
        return false;
    }
}
