import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const { identifier, version } = JSON.parse(readFileSync(join(root, "tauri.conf.json"), "utf8"));
const sources = ["Widget.swift", "Presentation.swift"].map(file => join(root, "native/muse-widget", file));
// The source of bundle.macOS.files is relative to src-tauri, even with an external Cargo target dir.
const output = join(root, "target/widget");
mkdirSync(output, { recursive: true });
const temp = mkdtempSync(join(output, ".build-"));
const widget = join(temp, "MuseWidget.appex");
const contents = join(widget, "Contents");
const entitlements = join(temp, "MuseWidget.entitlements");

function writePlist(path, data) {
  execFileSync("plutil", ["-convert", "xml1", "-o", path, "-"], { input: JSON.stringify(data) });
}

try {
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  writePlist(join(contents, "Info.plist"), {
    CFBundleDevelopmentRegion: "en",
    CFBundleDisplayName: "Muse · AgentMe",
    CFBundleExecutable: "MuseWidget",
    CFBundleIdentifier: `${identifier}.MuseWidget`,
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleName: "MuseWidget",
    CFBundlePackageType: "XPC!",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    CFBundleSupportedPlatforms: ["MacOSX"],
    LSMinimumSystemVersion: "14.0",
    NSExtension: { NSExtensionPointIdentifier: "com.apple.widgetkit-extension" },
  });
  writePlist(entitlements, {
    "com.apple.security.app-sandbox": true,
    "com.apple.security.temporary-exception.files.home-relative-path.read-only": [
      `/Library/Caches/${identifier}.muse-widget/`,
    ],
  });

  // The release job merges Contents/MacOS only. Ship both slices in the nested plug-in.
  const slices = ["arm64", "x86_64"].map(arch => {
    const slice = join(temp, arch);
    execFileSync("xcrun", [
      "--sdk", "macosx", "swiftc", "-target", `${arch}-apple-macosx14.0`, "-O",
      "-parse-as-library", "-application-extension", "-module-name", "MuseWidget",
      "-Xlinker", "-e", "-Xlinker", "_NSExtensionMain", ...sources, "-o", slice,
    ], { stdio: "inherit" });
    return slice;
  });
  execFileSync("lipo", ["-create", ...slices, "-output", join(contents, "MacOS/MuseWidget")]);
  execFileSync("codesign", [
    "--force", "--sign", process.env.APPLE_SIGNING_IDENTITY || "-", "--options", "runtime",
    "--entitlements", entitlements, widget,
  ]);
  execFileSync("codesign", ["--verify", "--strict", widget]);
  const destination = join(output, "MuseWidget.appex");
  rmSync(destination, { recursive: true, force: true });
  renameSync(widget, destination);
  console.log(`[MuseWidget] ${destination} (arm64, x86_64)`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
