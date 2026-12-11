const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
    LOCAL_MEDIA_PROTOCOL,
    createLocalMediaUrl,
    parseLocalMediaUrl,
    resolveLocalMediaByteRange,
} = require("../src/shared/local-media/common.ts");
const { supportLocalMediaType } = require("../src/common/constant.ts");
const { autoDecryptLyric } = require(
    "../src/shared/plugin-manager/main/lyric-decrypt.ts",
);
const pako = require("pako");
const {
    getManagedMediaProxyServiceName,
    resolveManagedMediaProxyUrl,
    ServiceName,
} = require("../src/shared/service-manager/common.ts");

const projectRoot = path.resolve(__dirname, "..");

function read(relativePath) {
    return fs.readFileSync(path.join(projectRoot, relativePath), "utf8");
}

function testLocalMediaUrlContract() {
    for (const extension of [
        ".ape",
        ".dff",
        ".dsf",
        ".tak",
        ".tta",
        ".wv",
    ]) {
        assert.ok(supportLocalMediaType.includes(extension), extension);
    }
    const paths = [
        "C:\\Music\\Baka 音乐\\song.flac",
        "/home/music/Baka Music/song.ogg",
    ];
    for (const filePath of paths) {
        const mediaUrl = createLocalMediaUrl(filePath);
        assert.equal(new URL(mediaUrl).protocol, `${LOCAL_MEDIA_PROTOCOL}:`);
        assert.equal(parseLocalMediaUrl(mediaUrl), filePath);
    }

    assert.throws(
        () => parseLocalMediaUrl(`${LOCAL_MEDIA_PROTOCOL}://other/?path=test.mp3`),
        /invalid/,
    );
    assert.throws(
        () => parseLocalMediaUrl(
            `${LOCAL_MEDIA_PROTOCOL}://local/?path=a.mp3&path=b.mp3`,
        ),
        /invalid/,
    );
    assert.throws(
        () => parseLocalMediaUrl(
            `${LOCAL_MEDIA_PROTOCOL}://local/?path=a.mp3&extra=1`,
        ),
        /invalid/,
    );
}

function testLocalMediaRanges() {
    assert.equal(resolveLocalMediaByteRange(null, 100), null);
    assert.deepEqual(resolveLocalMediaByteRange("bytes=0-9", 100), {
        start: 0,
        end: 9,
    });
    assert.deepEqual(resolveLocalMediaByteRange("bytes=90-", 100), {
        start: 90,
        end: 99,
    });
    assert.deepEqual(resolveLocalMediaByteRange("bytes=-10", 100), {
        start: 90,
        end: 99,
    });
    assert.deepEqual(resolveLocalMediaByteRange("bytes=95-999", 100), {
        start: 95,
        end: 99,
    });
    for (const value of [
        "bytes=",
        "bytes=100-101",
        "bytes=20-10",
        "bytes=0-1,4-5",
        "items=0-1",
    ]) {
        assert.throws(
            () => resolveLocalMediaByteRange(value, 100),
            RangeError,
            value,
        );
    }
}

function testLocalFormatCoverage() {
    assert.equal(new Set(supportLocalMediaType).size, supportLocalMediaType.length);
    for (const extension of [
        ".aac", ".ac4", ".aiff", ".alac", ".ape", ".dff", ".dsf",
        ".dts", ".flac", ".m4a", ".mka", ".mp3", ".ogg", ".opus",
        ".tak", ".tta", ".wav", ".webm", ".wma", ".wv", ".xm",
    ]) {
        assert.ok(supportLocalMediaType.includes(extension), extension);
    }
}

function testLyricDecryptionCompatibility() {
    const syntheticQrc = "0C8D67DD3E549974B64ED2680459F13881AA15D10DB4CC8"
        + "324B86311D0D741BD6AF5D8724F2B7571B2B2BF976BE395E454A23CCB367E4"
        + "64B1DDFE92F44E29E20B5B9888F05C4C7375AC4DF56E28BDD11D00B7DF26D"
        + "990E9DBFB633EE400E1AB9387CEE7E713A899BDC25C77C4C74C6CC";
    assert.equal(
        autoDecryptLyric(syntheticQrc),
        "[0,1000]测(0,500)试(500,500)",
    );

    const compressed = pako.deflate("KRC 文本");
    assert.equal(new TextDecoder().decode(pako.inflate(compressed)), "KRC 文本");
    assert.ok(pako.inflate(compressed) instanceof Uint8Array);
}

function testManagedMediaProxyRouting() {
    const token = "d300e9c5c4a5e53b2289a0c4f9cce2b6";
    const hosts = {
        [ServiceName.MflacProxy]: "http://127.0.0.1:21868",
        [ServiceName.LunaProxy]: "http://127.0.0.1:21869",
    };
    const mflacUrl = `${hosts[ServiceName.MflacProxy]}/m/${token}.mp4`;
    const lunaUrl = `${hosts[ServiceName.LunaProxy]}/l/${token}.m4a`;
    assert.equal(
        getManagedMediaProxyServiceName(mflacUrl),
        ServiceName.MflacProxy,
    );
    assert.equal(
        getManagedMediaProxyServiceName(lunaUrl),
        ServiceName.LunaProxy,
    );
    assert.equal(resolveManagedMediaProxyUrl(mflacUrl, hosts), mflacUrl);
    assert.equal(
        resolveManagedMediaProxyUrl(
            `http://127.0.0.1:21870/m/${token}.mp4`,
            hosts,
        ),
        null,
    );
    for (const invalidUrl of [
        `http://localhost:21868/m/${token}.mp4`,
        `http://127.0.0.1:21868/m/${token}.mp4?redirect=1`,
        `http://127.0.0.1:21868/other/${token}.mp4`,
    ]) {
        assert.equal(getManagedMediaProxyServiceName(invalidUrl), null);
    }
}

function testPlaybackBoundaryIntegration() {
    assert.equal(fs.existsSync(path.join(
        projectRoot,
        "src/shared/local-media/alac-transcoder.ts",
    )), false);

    const forgeSource = read("forge.config.ts");
    assert.match(forgeSource, /extraResource: \[path\.resolve\(__dirname, "res"\)\]/);
    const nativeMain = read("src/shared/native-playback/main.ts");
    assert.match(nativeMain, /class ChromiumPlaybackManager/);
    assert.match(nativeMain, /protocol\.handle\(PLAYBACK_STREAM_PROTOCOL/);
    assert.match(nativeMain, /assertIpcSender\(event, \["main", "mv"\]\)/);
    assert.match(nativeMain, /systemMediaControls\.setPlaybackSnapshot\(snapshot\)/);
    assert.match(nativeMain, /systemMediaControls\.beginVideo\(/);
    assert.match(nativeMain, /systemMediaControls\.setVideoPlaybackSnapshot\(snapshot\)/);
    assert.match(nativeMain, /systemMediaControls\.endVideo\(\)/);
    assert.match(nativeMain, /messageBus\.sendCommand\("ResumePlayback"\)/);
    assert.match(nativeMain, /messageBus\.sendCommand\("PausePlayback"\)/);
    assert.match(nativeMain, /messageBus\.sendCommand\("SeekPlayback", event\.position\)/);
    assert.doesNotMatch(nativeMain, /utilityProcess\.fork|libmpv|koffi/);

    const broker = read("src/shared/native-playback/source-broker.ts");
    assert.match(broker, /resolveManagedMediaProxyUrl/);
    assert.match(broker, /fs\.realpathSync\.native/);
    assert.match(broker, /assertPathAccess\(real/);
    assert.match(broker, /validateMediaHeaders/);
    assert.match(broker, /resolveLocalMediaByteRange/);
    assert.match(broker, /Access-Control-Expose-Headers/);
    assert.match(broker, /audio\.open/);
    assert.match(broker, /audio\.close/);
    assert.match(broker, /AbortController/);

    const controller = read("src/renderer/core/track-player/controller/audio-controller.ts");
    assert.match(controller, /new Audio\(\)/);
    assert.match(controller, /nativePlayback\.prepareSource/);
    assert.match(controller, /nativePlayback\.releaseSource/);
    assert.match(controller, /nativePlayback\.publishSnapshot/);
    assert.match(controller, /fallbackAttempted/);
    assert.match(controller, /audioWorklet\.addModule/);
    assert.match(controller, /preservesPitch = true/);
    assert.match(controller, /headers\[name\] = trackSource\.userAgent/);
    assert.equal(fs.existsSync(path.join(projectRoot, "src/renderer/core/track-player/controller/libmpv-audio-controller.ts")), false);
    assert.equal(fs.existsSync(path.join(projectRoot, "src/shared/native-playback/utility/native-playback-host.ts")), false);
    const systemMediaControls = read(
        "src/shared/native-playback/system-media-controls.ts",
    );
    assert.match(systemMediaControls, /window\.getNativeWindowHandle\(\)/);
    assert.match(systemMediaControls, /\.service", "native", "smtc\.node"/);
    assert.match(systemMediaControls, /binding\.initialize/);
    assert.match(systemMediaControls, /binding\.update/);
    assert.match(systemMediaControls, /mediaType: "music" \| "video"/);
    assert.match(systemMediaControls, /nextEnabled: descriptor\.nextEnabled/);
    assert.match(systemMediaControls, /previousEnabled: descriptor\.previousEnabled/);
    assert.match(systemMediaControls, /resetMedia\(\)/);
    assert.match(systemMediaControls, /this\.sessionActive = true/);
    assert.match(systemMediaControls, /\["win32", "darwin", "linux"\]/);
    assert.match(
        systemMediaControls,
        /process\.platform === "linux"\s*\? createMprisBinding\(\)/,
    );

    const messageBusTypes = read("src/shared/message-bus/type.d.ts");
    assert.match(messageBusTypes, /ResumePlayback: void/);
    assert.match(messageBusTypes, /PausePlayback: void/);
    assert.match(messageBusTypes, /SeekPlayback: number/);
    assert.match(messageBusTypes, /SetPlaybackVolume: number/);
    assert.match(messageBusTypes, /SetPlaybackRate: number/);

    const rendererBootstrap = read("src/renderer/document/bootstrap.ts");
    assert.match(rendererBootstrap, /onCommand\("ResumePlayback"/);
    assert.match(rendererBootstrap, /onCommand\("PausePlayback"/);
    assert.match(rendererBootstrap, /onCommand\("SeekPlayback"/);
    assert.match(rendererBootstrap, /onCommand\("SetPlaybackVolume"/);
    assert.match(rendererBootstrap, /onCommand\("SetPlaybackRate"/);

    const mainEntry = read("src/main/index.ts");
    assert.match(mainEntry, /app\.setAppUserModelId\(WINDOWS_APP_USER_MODEL_ID\)/);
    assert.match(mainEntry, /WINDOWS_APP_USER_MODEL_ID = "com\.zencok\.bakamusic"/);

    const forgeConfig = read("forge.config.ts");
    assert.match(forgeConfig, /appId: "com\.zencok\.bakamusic"/);

    const pluginHost = read("src/shared/plugin-manager/main/plugin-host-client.ts");
    const environmentSource = pluginHost.slice(
        pluginHost.indexOf("function nativeEnvironment"),
        pluginHost.indexOf("/** Transport only"),
    );
    assert.match(environmentSource, /"SystemRoot"/);
    assert.match(environmentSource, /"WINDIR"/);

    const localPlugin = read(
        "src/shared/plugin-manager/main/internal-plugins/local-plugin.ts",
    );
    assert.match(localPlugin, /assertLocalSourceAccess\(localFilePath\)/);
    assert.doesNotMatch(localPlugin, /grantPathAccess\(localFilePath\)/);
    const sourceAccess = read("src/shared/plugin-manager/main/internal-plugins/local-file-access.ts");
    assert.match(sourceAccess, /const approvedPath = assertPathAccess\(sourcePath/);
    assert.match(sourceAccess, /identity\(currentRoot\) !== identity\(record.realPath\)/);

    const securitySource = read("src/main/electron-security.ts");
    assert.doesNotMatch(securitySource, /bakamusic-media:/);
    assert.match(securitySource, /details\.resourceType !== "image"/);
    assert.match(securitySource, /"Access-Control-Allow-Origin", \["\*"\]/);

    assert.doesNotMatch(forgeSource, /bakamusic-media:/);

    const mySheetsSource = read(
        "src/renderer/pages/main-page/components/SideBar/widgets/MySheets/index.tsx",
    );
    const matchSource = mySheetsSource.slice(
        mySheetsSource.indexOf("const sheetIdMatch"),
        mySheetsSource.indexOf("const currentSheetId"),
    );
    assert.match(matchSource, /\$\{localPluginName\}/);
    assert.doesNotMatch(matchSource, /encodeURIComponent/);
}

function testPlaybackRecoveryContract() {
    const trackPlayer = read("src/renderer/core/track-player/index.ts");
    // 上次载入失败后控制器没有 source，同曲快捷路径必须回退到完整载入，
    // 否则 seekTo/play 都是空操作，再点同一首歌毫无反应。
    const sameMediaStart = trackPlayer.indexOf("// 2. same media");
    const sameMediaBranch = trackPlayer.slice(
        sameMediaStart,
        trackPlayer.indexOf("this.beginMediaLoad();", sameMediaStart),
    );
    assert.match(sameMediaBranch, /&& this\.audioController\.hasSource/);
    // 切歌缓冲期间切音质不得沿用上一首的进度。
    assert.match(
        trackPlayer,
        /seekTo: this\.audioController\.hasSource\s*\?\s*this\.progress\.currentTime \?\? 0\s*:\s*0,/,
    );

    // Renderer navigation/crashes retire source registrations and system metadata.
    const nativePlayback = read("src/shared/native-playback/main.ts");
    assert.match(nativePlayback, /this\.broker\.release\(owner\)/);
    assert.match(nativePlayback, /systemMediaControls\.resetMedia\(\)/);
    assert.match(nativePlayback, /webContents\.on\("did-start-navigation"/);
    assert.match(nativePlayback, /if \(isMainFrame && !isInPlace\) release\(\)/);
    assert.match(nativePlayback, /webContents\.on\("render-process-gone"/);
    assert.match(nativePlayback, /browserWindow\.once\("closed", release\)/);

    // Canonical V2 identities retain JSON ID types; legacy/local queues remain compatible.
    const { createIndexMap } = require("../src/common/index-map.ts");
    const numeric = { platform: "org.example.music", id: 42 };
    const textual = { platform: "org.example.music", id: "42" };
    const typedIndex = createIndexMap([numeric, textual]);
    assert.equal(typedIndex.indexOf(numeric), 0);
    assert.equal(typedIndex.indexOf(textual), 1);
    const oldIndex = createIndexMap([{ platform: "Old platform", id: 42 }]);
    assert.equal(oldIndex.indexOf({ platform: "Old platform", id: "42" }), 0);

    // 歌单关系行的 position 只保序、不再密集重排。
    const repository = read("src/renderer/core/music-sheet/repository.ts");
    assert.match(repository, /async function getSheetBoundaryRelation/);
    assert.match(repository, /boundaryRelation\.position - addedMusicItems\.length/);
    const removeBlock = repository.slice(
        repository.indexOf("export async function removeMusicFromSheet"),
    );
    assert.doesNotMatch(
        removeBlock.slice(0, removeBlock.indexOf("nextArtwork = await getRelationArtwork")),
        /relation\.position = retainedRelations\.length/,
    );
}

function testAudioDeviceLossContract() {
    const controller = read("src/renderer/core/track-player/controller/audio-controller.ts");
    assert.match(controller, /enumerateDevices\(\)/);
    assert.match(controller, /addEventListener\("devicechange"/);
    assert.match(controller, /removeEventListener\("devicechange"/);
    assert.match(controller, /onAudioDevicesChanged\?\.\(\{ removed, added \}\)/);
    assert.match(controller, /reloadTrack\(options: \{ seekTo\?: number; autoPlay\?: boolean \}/);
    assert.match(controller, /options\.autoPlay \?\? this\.playRequested/);
    assert.match(controller, /setAudioContextSinkId\(deviceId\)/);
    assert.doesNotMatch(controller, /audio-exclusive|libmpv|wasapi/i);

    const trackPlayer = read("src/renderer/core/track-player/index.ts");
    const onErrorBlock = trackPlayer.slice(
        trackPlayer.indexOf("audioController.onError = "),
        trackPlayer.indexOf("audioController.onAudioDevicesChanged = "),
    );
    assert.match(onErrorBlock, /type === ErrorReason\.AudioDeviceUnavailable/);
    assert.ok(onErrorBlock.indexOf("handleAudioDeviceLoss") < onErrorBlock.indexOf("this.ee.emit(PlayerEvents.Error"));
    assert.match(trackPlayer, /playMusic\.whenDeviceRemoved"\) !== "pause"/);
    assert.match(trackPlayer, /const AUDIO_DEVICE_LOSS_GUARD_MS = /);
    assert.match(trackPlayer, /now - this\.audioDeviceReloadAt < AUDIO_DEVICE_LOSS_GUARD_MS/);
    assert.match(trackPlayer, /deviceId\.includes\("\/"\)/);
    assert.doesNotMatch(trackPlayer, /wasapiExclusive|setWasapiExclusive|AUDCLNT_E/);
    const settings = read("src/renderer/pages/main-page/views/setting-view/routers/Playback/index.tsx");
    assert.doesNotMatch(settings, /wasapiExclusive|wasapi_exclusive/);
    const hook = read("src/hooks/useMediaDevices.ts");
    assert.match(hook, /navigator\.mediaDevices\.enumerateDevices\(\)/);
    assert.doesNotMatch(hook, /nativePlayback|fromNativeDevices/);
}

testLocalMediaUrlContract();
testLocalMediaRanges();
testLocalFormatCoverage();
testLyricDecryptionCompatibility();
testManagedMediaProxyRouting();
testPlaybackBoundaryIntegration();
testPlaybackRecoveryContract();
testAudioDeviceLossContract();

console.log("playback-boundary: all assertions passed");
