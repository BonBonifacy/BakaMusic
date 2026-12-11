const assert = require("node:assert/strict");
const Module = require("node:module");
let check;
let request;
const session = {
    setPermissionCheckHandler(handler) { check = handler; },
    setPermissionRequestHandler(handler) { request = handler; },
    setDisplayMediaRequestHandler() {},
    webRequest: { onHeadersReceived() {} },
};
const original = Module._load;
Module._load = function (name, parent, isMain) {
    if (name === "electron") return { session: { defaultSession: session } };
    return original.call(this, name, parent, isMain);
};
const security = require("../src/main/electron-security.ts");
Module._load = original;
security.setupSessionSecurity();
const requester = { id: 1, getURL: () => "file:///application/main_window/index.html", once() {} };
security.setupMainWindowDisplayMedia({ webContents: requester });
const details = { isMainFrame: true, requestingUrl: requester.getURL() };
assert.equal(check(requester, "speaker-selection", "file://", details), true);
assert.equal(check(requester, "media", "file://", { ...details, mediaType: "audio" }), false);
assert.equal(check(requester, "speaker-selection", "file://", { ...details, isMainFrame: false }), false);
assert.equal(check(requester, "speaker-selection", "file://", { ...details, requestingUrl: "https://untrusted.invalid" }), false);
assert.equal(check({ ...requester, id: 2 }, "speaker-selection", "file://", details), false);
assert.equal(check(null, "speaker-selection", "file://", details), false);
const allowed = (who, permission, parameters) => {
    let result;
    request(who, permission, (value) => { result = value; }, parameters);
    return result;
};
assert.equal(allowed(requester, "speaker-selection", details), true);
assert.equal(allowed(requester, "media", { ...details, mediaTypes: ["audio"] }), false);
assert.equal(allowed(requester, "speaker-selection", { ...details, isMainFrame: false }), false);
assert.equal(allowed({ ...requester, id: 2 }, "speaker-selection", details), false);
console.log("Playback permissions: trusted main output selection allowed; microphone, subframes and other windows denied");
