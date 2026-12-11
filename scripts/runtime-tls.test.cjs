const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "install-media-runtimes.cjs"), "utf8")
    .replace(/\nmain\(\)\.catch[\s\S]*$/, "");

function validate(protocols, status = 0) {
    const probes = [];
    const context = {
        require: (name) => {
            if (name === "node:fs") return { existsSync: () => true, statSync: () => ({ size: 2_000_000 }) };
            if (name === "node:child_process") return {
                spawnSync: (file, args, options) => {
                    probes.push({ file, args, options });
                    return args.includes("-decoders")
                        ? { status: 0, stdout: " A....D ac4 AC-4" }
                        : { status, stdout: protocols };
                },
            };
            return require(name);
        },
        __dirname,
        process: { platform: "darwin", arch: "arm64", env: {}, argv: [] },
        console,
        URL,
    };
    vm.runInNewContext(source, context);
    context.validateMpvRuntime("/test-runtime");
    return probes;
}

assert.throws(() => validate("Supported file protocols:\nInput:\n http\n ftp\nOutput:\n http\n"), /HTTPS.*TLS/i);
assert.throws(() => validate("Input:\n http\nOutput:\n https\n tls\n"), /HTTPS.*TLS/i);
assert.throws(() => validate("Input:\n https\nOutput:\n tls\n"), /HTTPS.*TLS/i);
assert.throws(() => validate("Input:\n https\n tls\n", 1), /protocol/i);
const probes = validate("Supported file protocols:\r\nInput:\r\n  http\r\n  https\r\n  tls\r\nOutput:\r\n  file\r\n");
assert.equal(probes.length, 2);
assert.equal(probes[1].args.includes("-protocols"), true);
assert.equal(probes[1].options.timeout > 0, true);
console.log("Runtime TLS: missing, output-only and failed protocol probes rejected; HTTPS/TLS input accepted");
