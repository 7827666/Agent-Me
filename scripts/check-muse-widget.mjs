import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const run = (cmd, args, input) => execFileSync(cmd, args, { input, encoding: "utf8", stdio: "pipe" });
const plist = input => JSON.parse(run("plutil", ["-convert", "json", "-o", "-", "-"], input));
const info = bundle => plist(readFileSync(join(bundle, "Contents/Info.plist")));
const archs = binary => run("lipo", ["-archs", binary]).trim().split(/\s+/);

function check(app, universal) {
  const config = new URL("../src-tauri/tauri.conf.json", import.meta.url);
  const { identifier, version } = JSON.parse(readFileSync(config, "utf8"));
  const widget = join(app, "Contents/PlugIns/MuseWidget.appex");
  const host = info(app);
  const extension = info(widget);
  assert.equal(host.CFBundleIdentifier, identifier);
  assert.equal(host.CFBundleShortVersionString, version);
  assert.equal(extension.CFBundleIdentifier, `${identifier}.MuseWidget`);
  assert.equal(extension.CFBundleShortVersionString, version);
  assert.equal(extension.CFBundleVersion, host.CFBundleVersion);
  assert.equal(extension.CFBundleExecutable, "MuseWidget");
  assert.equal(extension.CFBundlePackageType, "XPC!");
  assert.equal(extension.NSExtension?.NSExtensionPointIdentifier, "com.apple.widgetkit-extension");
  assert.equal(extension.LSMinimumSystemVersion, "14.0");
  const hostArchs = archs(join(app, "Contents/MacOS", host.CFBundleExecutable));
  const binary = join(widget, "Contents/MacOS/MuseWidget");
  accessSync(binary, constants.X_OK);
  const required = ["arm64", "x86_64"];
  assert.deepEqual(archs(binary).sort(), required, "MuseWidget must be universal");
  assert(hostArchs.every(arch => required.includes(arch)), "Unsupported host architecture");
  if (universal) assert.deepEqual(hostArchs.sort(), required, "Host must be universal");
  run("codesign", ["--verify", "--strict", "--deep", app]);
  run("codesign", ["--verify", "--strict", widget]);
  for (const arch of required) {
    const xml = run("codesign", ["-d", "--architecture", arch, "--entitlements", "-", "--xml", widget]);
    assert(xml.trim(), `Missing MuseWidget entitlements for ${arch}`);
    assert.deepEqual(plist(xml), {
      "com.apple.security.app-sandbox": true,
      "com.apple.security.temporary-exception.files.home-relative-path.read-only": [
        `/Library/Caches/${identifier}.muse-widget/`,
      ],
    }, `Unexpected MuseWidget entitlements for ${arch}`);
  }
  console.log(`[MuseWidget] OK · ${version} · host ${hostArchs.join("+")} · extension arm64+x86_64 · signatures and sandbox verified`);
}

try {
  const [path, flag] = process.argv.slice(2);
  if (!path || (flag && flag !== "--universal") || process.argv.length > 4) {
    throw new Error("Usage: node scripts/check-muse-widget.mjs /path/to/AgentMe.app [--universal]");
  }
  check(resolve(path), flag === "--universal");
} catch (error) {
  console.error(`[MuseWidget] ${error.message}`);
  process.exitCode = 1;
}
