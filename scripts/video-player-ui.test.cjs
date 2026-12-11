const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const player = read("src/renderer/components/Modal/templates/MvPlayer/index.tsx");
const overlay = read("src/renderer-mv/document/index.tsx");
assert.match(overlay, /<MvPlayer/);
assert.match(overlay, /suspendForVideo: mvOverlay\.suspendAudio/);
assert.match(overlay, /restoreAfterVideo: mvOverlay\.restoreAudio/);
assert.match(player, /<video ref=\{videoRef\}/);
assert.match(player, /<audio ref=\{audioRef\}/);
assert.match(player, /<canvas ref=\{canvasRef\}/);
assert.match(player, /new VideoController/);
assert.match(player, /audioSession\.suspendForVideo/);
assert.match(player, /audioSession\.restoreAfterVideo/);
assert.match(player, /nativePlayback\.beginVideoSession/);
assert.match(player, /nativePlayback\.endVideoSession/);
assert.match(player, /nativePlayback\.publishVideoSnapshot/);
assert.match(player, /nativePlayback\.onVideoCommand/);
assert.match(player, /controllerRef\.current\.load\(source\)/);
assert.match(player, /startMusicVideoDownload/);
assert.match(player, /normalizeVideoUpstreamUrl\(source\.url\)/);
assert.match(player, /dedupeSources\(candidates, initialSource\.key\)/);
assert.match(player, /VIDEO_SPEED_PRESETS = \[2, 1\.5, 1\.25, 1, 0\.75, 0\.5\]/);
assert.match(player, /if \(command\.sourceId !== playbackSessionId \|\| canceled\) return/);
assert.match(player, /if \(canceled\) \{\s*await nativePlayback\.endVideoSession/);
assert.doesNotMatch(player, /libmpv|HWND|prepareVideoOverlay|updateVideoSurface|onVideoFrame|openVideo\(/);
const styles = read("src/renderer/components/Modal/templates/MvPlayer/index.scss");
assert.match(styles, /object-fit: contain/);
assert.match(styles, /mv-player-quality-menu/);
assert.match(styles, /mv-player-close-curtain/);
assert.doesNotMatch(styles, /native-video|native-surface|clip-path: polygon/);
for (const language of ["zh-CN", "zh-TW", "en-US"]) {
    const messages = JSON.parse(read(`res/lang/${language}.json`));
    for (const key of ["video_quality", "loading", "error", "retry", "playback_progress", "playback_speed", "fullscreen", "exit_fullscreen", "download"]) {
        assert.equal(typeof messages.mv_player[key], "string");
    }
}
console.log("Chromium MV overlay UI contract passed.");
