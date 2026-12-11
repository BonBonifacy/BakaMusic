import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const hooks = [
    ["album", "../src/renderer/pages/main-page/views/album-view/hooks/useAlbumDetail.ts"],
    ["artist", "../src/renderer/pages/main-page/views/artist-view/hooks/useQueryArtist.ts"],
    ["sheet", "../src/renderer/pages/main-page/views/music-sheet-view/remote-sheet/hooks/usePluginSheetMusicList.ts"],
    ["chart", "../src/renderer/pages/main-page/views/toplist-detail-view/hooks/useTopListDetail.ts"],
];

function fixture(file) {
    const calls = [];
    let fetch;
    let identity;
    const error = "Collection request failed";
    const output = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText;
    const exports = {};
    const manager = {
        isSupportFeatureMethod: () => true,
        invoke: async (delegate, capability, request) => {
            calls.push({ delegate, capability, request });
            return capability === "collections.get" ? request.entity : {
                items: [{ id: request.cursor === null ? 1 : "2", platform: request.entity.platform, title: "Member" }],
                nextCursor: request.cursor === null ? "next-page" : null,
                revision: "fixture-collection",
            };
        },
    };
    vm.runInNewContext(output, {
        exports,
        require(name) {
            if (name.endsWith("plugin-manager/renderer")) return { __esModule: true, default: manager };
            if (name.endsWith("use-cursor-page")) return {
                __esModule: true,
                default: (_identity, request, entity) => {
                    identity = _identity;
                    fetch = request;
                    return [{ status: "error", error, entity, items: [] }, () => {}];
                },
            };
            if (name.endsWith("media-util")) return { getMediaPrimaryKey: (entity) => JSON.stringify([entity.platform, entity.id]) };
            if (name.endsWith("constant")) return { RequestStateCode: { FINISHED: "finished" } };
            throw new Error(`Unexpected module: ${name}`);
        },
    });
    return { hook: exports.default, calls, fetch: (cursor) => fetch(cursor), identity: () => identity, error };
}

test("remote sheets retain chart navigation and separate same-ID sheet continuation sessions", async () => {
    const f = fixture(hooks[2][1]);
    for (const id of [42, "42"]) {
        f.hook("example.provider", id);
        const sheetIdentity = f.identity();
        for (const field of ["kind", "type", "$$favoriteType"]) {
            for (const value of ["chart", "toplist"]) {
                f.calls.length = 0;
                f.hook("example.provider", id, { id, [field]: value });
                assert.notEqual(f.identity(), sheetIdentity);
                await f.fetch(null);
                for (const call of f.calls) {
                    assert.equal(call.request.entity.id, id);
                    assert.equal(call.request.entity.kind, "chart");
                    assert.equal(call.request.entity.type, "chart");
                }
                assert.equal(f.calls.length, 2, "Chart metadata and members both retain their collection kind");
            }
        }
    }
});

for (const [kind, file] of hooks) {
    test(`${kind} details preserve scalar IDs and force their route collection kind`, async () => {
        for (const id of [42, "42"]) {
            for (const saved of [false, true]) {
                const f = fixture(file);
                const entity = {
                    platform: "example.provider",
                    id,
                    title: "Collection",
                    type: kind === "chart" ? "toplist" : "track",
                    kind: "music",
                    $pluginDelegateId: "example.provider",
                };
                const result = kind === "sheet"
                    ? f.hook(entity.platform, id, saved ? entity : undefined)
                    : kind === "chart"
                        ? f.hook(saved ? entity : { platform: entity.platform, id, title: "Chart" }, entity.platform)
                        : kind === "artist" ? f.hook(entity, "album") : f.hook(entity);
                const expectedErrorIndex = kind === "chart" ? 3 : 4;
                assert.equal(kind === "artist" ? result.error : result[expectedErrorIndex], f.error);
                if (kind === "album") {
                    assert.equal(result[1].kind, "album");
                    assert.equal(result[1].type, "album");
                }
                await f.fetch(null);
                await f.fetch("continuation");
                const members = f.calls.filter((call) => call.capability === "collections.members");
                assert.equal(members.length, 2);
                for (const call of f.calls) {
                    assert.equal(call.delegate.platform, "example.provider");
                    assert.equal(call.request.entity.id, id);
                    assert.equal(call.request.entity.type, kind);
                    assert.equal(call.request.entity.kind, kind);
                }
                assert.equal(members[0].request.kind, kind === "artist" ? "album" : "music");
                assert.equal(members[1].request.cursor, "continuation");
                assert.equal(f.calls.filter((call) => call.capability === "collections.get").length, kind === "artist" || kind === "chart" ? 0 : 1);
            }
        }
    });
}

const cursorOutput = ts.transpileModule(readFileSync(new URL("../src/renderer/utils/cursor-session.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const cursorExports = {};
new Function("exports", "require", cursorOutput)(cursorExports, () => ({ RequestStateCode: {
    IDLE: "idle", PENDING_FIRST_PAGE: "pending-first", PENDING_REST_PAGE: "pending-rest", PARTLY_DONE: "partial", FINISHED: "finished", ERROR: "error",
} }));

for (const [kind, file] of hooks) {
    test(`${kind} collection pages append members without losing continuation or numeric IDs`, async () => {
        const f = fixture(file);
        const entity = { id: 0, platform: "example.provider", title: "Collection" };
        if (kind === "sheet") f.hook(entity.platform, "0", entity);
        else if (kind === "chart") f.hook(entity, entity.platform);
        else if (kind === "artist") f.hook(entity, "music");
        else f.hook(entity);
        const session = new cursorExports.CursorSession(entity);
        await session.load(f.fetch);
        assert.equal(session.getSnapshot().status, "partial");
        assert.equal(session.getSnapshot().items.length, 1);
        await session.load(f.fetch);
        assert.equal(session.getSnapshot().status, "finished");
        assert.deepEqual(Array.from(session.getSnapshot().items, (item) => item.id), [1, "2"]);
        assert.deepEqual(f.calls.filter((call) => call.capability === "collections.members").map((call) => call.request.cursor), [null, "next-page"]);
        assert.ok(f.calls.every((call) => call.request.entity.id === 0));
    });
}
