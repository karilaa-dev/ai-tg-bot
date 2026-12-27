import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import type { ModalClient } from "modal";
import {
  TOOLBOX_APT_PACKAGES, installImageMagickCommand, installOpenScadCommand, installPdfInspectorCommand,
} from "./toolbox.js";
import { quoteShellToken } from "../src/util/shell.js";

export const MODAL_BASE = "node:24-bookworm-slim";
// Use the identical CLI (and app-server protocol) on the host and Modal.
const require = createRequire(import.meta.url);
const codexVersion: string = require("@openai/codex/package.json").version;
const bunVersion: string = require("../package.json").packageManager.split("@")[1];
export const CODEX_SKILLS = ["baku", "blood", "bloodshot-video", "docx-cli", "generate-audio", "openscad", "pptx-edit", "pptxgenjs", "sandbox-files", "speech", "web-preview", "xlsx"];
const assets = new URL("./assets/", import.meta.url);
const share = "/usr/local/share/ai-tg-bot";

// The JS SDK has no local COPY context. Send only the listed toolbox files,
// split below Linux's argument limit. Never upload the checkout or .env.
async function installAssets(files: Record<string, URL>): Promise<string[]> {
  const items = await Promise.all(Object.entries(files).map(async ([dest, file]) =>
    [dest, (await readFile(file)).toString("base64")]));
  const payload = gzipSync(JSON.stringify(items)).toString("base64");
  const decoder = [
    "import base64,gzip,json,pathlib",
    "for name,content in json.loads(gzip.decompress(base64.b64decode(open('/tmp/tool-assets').read()))):",
    " p=pathlib.Path(name)",
    " p.parent.mkdir(parents=True,exist_ok=True)",
    " p.write_bytes(base64.b64decode(content))",
    " p.chmod(0o755 if name.startswith('/usr/local/bin/') else 0o644)",
  ].join("\n");
  return [
    ...payload.match(/.{1,48000}/g)!.map((chunk, i) => `RUN printf %s '${chunk}' ${i ? ">>" : ">"} /tmp/tool-assets`),
    `RUN printf %s ${Buffer.from(decoder).toString("base64")} | base64 -d | /usr/bin/python3 -I && rm /tmp/tool-assets`,
  ];
}

function bash(script: string): string {
  return `RUN printf %s ${quoteShellToken(Buffer.from(script).toString("base64"))} | base64 -d | bash`;
}

export async function modalImageLayers(): Promise<string[][]> {
  const office = [
    "contract.sh", "example-deck.cjs", "example-report.py", "install.sh",
    "licenses/docx-cli/LGPL-3.0.txt", "licenses/docx-cli/LICENSE", "licenses/docx-cli/NOTICES",
    "office-files.py", "office-python", "office-regressions.py", "office_content.py", "office_package.py",
    "office_uno.py", "package-lock.json", "package.json", "pptx-helpers.cjs", "pptxgenjs-run", "requirements.txt",
  ];
  const tools = {
    "/usr/local/bin/openscad": new URL("openscad", assets),
    "/usr/local/bin/openscad-build": new URL("openscad-build", assets),
    "/usr/local/libexec/openscad-pov-render.mjs": new URL("openscad-pov-render.mjs", assets),
  };
  const bloodshotPackages = [
    "clang-19", "rsync", "glslc", "libwayland-dev", "libxcb1-dev", "libxcb-randr0-dev", "libxkbcommon-dev",
    "libharfbuzz-dev", "libfribidi-dev", "libicu-dev", "libglu1-mesa-dev", "libcairo2-dev", "libexif-dev",
    "mesa-vulkan-drivers", "libvulkan1", "fonts-noto-core", "fonts-liberation",
  ];
  return [
    [
      "USER root", "WORKDIR /",
      `RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends bubblewrap util-linux ${TOOLBOX_APT_PACKAGES.join(" ")} && rm -rf /var/lib/apt/lists/*`,
      "RUN usermod -l user -md /home/user node && groupmod -n user node && install -d -o user -g user -m 700 /home/user/workspace && ln -s /usr/bin/fdfind /usr/local/bin/fd",
    ],
    [bash(installImageMagickCommand())],
    [
      `RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${bloodshotPackages.join(" ")} && rm -rf /var/lib/apt/lists/*`,
    ],
    [...await installAssets(tools), bash(installOpenScadCommand()), bash(installPdfInspectorCommand())],
    [
      ...await installAssets(Object.fromEntries(office.map(name => [`${share}/office/${name}`, new URL(`office/${name}`, assets)]))),
      `RUN bash ${share}/office/install.sh && rm -rf /var/lib/apt/lists/*`,
    ],
    [
      ...await installAssets({
        [`${share}/baku/ba`]: new URL("baku/ba", assets),
        [`${share}/baku/install.sh`]: new URL("baku/install.sh", assets),
      }),
      `RUN bash ${share}/baku/install.sh`,
    ],
    [
      ...await installAssets(Object.fromEntries(["install.sh", "blood", "cc"].map(name =>
        [`${share}/bloodshot/${name}`, new URL(`bloodshot/${name}`, assets)]))),
      `RUN bash ${share}/bloodshot/install.sh`,
    ],
    [
      ...await installAssets({
        [`${share}/bloodshot/bloodshot`]: new URL("bloodshot/bloodshot", assets),
        [`${share}/bloodshot/example.json`]: new URL("bloodshot/example.json", assets),
        [`${share}/bloodshot/example.blood`]: new URL("bloodshot/example.blood", assets),
        [`${share}/baku/example.js`]: new URL("baku/example.js", assets),
        [`${share}/python/requirements.txt`]: new URL("python/requirements.txt", assets),
        [`${share}/python/contract.py`]: new URL("python/contract.py", assets),
        "/usr/local/bin/tool-contract.sh": new URL("tool-contract.sh", assets),
      }),
      `RUN if [ "$(uname -m)" = x86_64 ]; then install -m0755 ${share}/bloodshot/bloodshot /usr/local/bin/bloodshot; fi`,
      `RUN /usr/bin/python3 -m venv /opt/toolbox && /opt/toolbox/bin/pip install --no-cache-dir --require-hashes --only-binary=:all: -r ${share}/python/requirements.txt && /opt/toolbox/bin/pip check`,
      "ENV PATH=/opt/toolbox/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin",
      // Debian's /etc/profile resets PATH in the login shells used by Codex.
      `RUN printf '%s\\n' 'export PATH="/opt/toolbox/bin:$PATH"' > /etc/profile.d/toolbox.sh`,
      "RUN cd /home/user/workspace && runuser -u user -- /usr/local/bin/tool-contract.sh",
    ],
    [
      `RUN npm install --global --no-audit --no-fund @openai/codex@${codexVersion} && codex --version && npm cache clean --force`,
    ],
    [
      `RUN npm install --global --no-audit --no-fund bun@${bunVersion} && bun --version && npm cache clean --force`,
      "RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends chromium-headless-shell fonts-noto-color-emoji && rm -rf /var/lib/apt/lists/*",
    ],
    [
      ...await installAssets({
        "/usr/local/libexec/save-sound.py": new URL("save-sound.py", import.meta.url),
        "/usr/local/libexec/workspace.py": new URL("workspace.py", import.meta.url),
        [`${share}/codex.toml`]: new URL("codex.toml", import.meta.url),
        "/etc/codex/requirements.toml": new URL("requirements.toml", import.meta.url),
        ...Object.fromEntries(CODEX_SKILLS.map(name => [
          `/etc/codex/skills/${name}/SKILL.md`, new URL(`../skills/${name}/SKILL.md`, import.meta.url),
        ])),
        "/etc/codex/skills/docx-cli/LICENSE": new URL("../skills/docx-cli/LICENSE", import.meta.url),
      }),
      "RUN /usr/bin/python3 -I -m py_compile /usr/local/libexec/workspace.py /usr/local/libexec/save-sound.py && bwrap --version",
    ],
  ];
}

export async function buildModalImage(client: ModalClient, appName: string): Promise<string> {
  const app = await client.apps.fromName(appName, { createIfMissing: true });
  let image = client.images.fromRegistry(MODAL_BASE);
  for (const layer of await modalImageLayers()) image = image.dockerfileCommands(layer);
  return (await image.build(app)).imageId;
}
