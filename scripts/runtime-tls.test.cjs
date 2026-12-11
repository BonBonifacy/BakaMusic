const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
// The app no longer ships a decoder with a separate protocol inventory. TLS
// comes from Electron for direct streams and rustls for Rust decoder sources.
const source = fs.readFileSync(path.join(root, "src/rust/crates/baka-audio-decode/src/source.rs"), "utf8");
assert.match(source, /ClientConfig::builder_with_provider/);
assert.match(source, /with_root_certificates/);
assert.match(source, /webpki_roots::TLS_SERVER_ROOTS/);
assert.match(source, /use_preconfigured_tls\(tls\)/);
assert.doesNotMatch(source, /danger_accept_invalid_certs|danger_accept_invalid_hostnames/);
const broker = fs.readFileSync(path.join(root, "src/shared/native-playback/source-broker.ts"), "utf8");
assert.match(broker, /net\.fetch/);
assert.match(broker, /\["http:", "https:"\]/);
assert.doesNotMatch(broker, /certificate-error|setCertificateVerifyProc|ignore-certificate-errors/);
const lock = fs.readFileSync(path.join(root, "src/rust/Cargo.lock"), "utf8");
for (const dependency of ["rustls", "webpki-roots", "reqwest"]) assert.ok(lock.includes(`name = "${dependency}"`));
console.log("Playback TLS contract: Electron transport and explicit rustls trust roots; certificate bypasses absent.");
