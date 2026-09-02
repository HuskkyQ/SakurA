import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const bin = join(repositoryRoot, "bin", "sakura.js");
const bootDelaySeconds = 8;
const timeoutMs = 20_000;

if (process.platform !== "darwin" && process.platform !== "linux") {
  throw new Error("Sakura OpenTUI PTY 冒烟测试仅支持 macOS 和 Linux。");
}

const smokeRoot = await mkdtemp(join(tmpdir(), "sakura-tui-pty-"));
const workspace = join(smokeRoot, "workspace");
const agentDir = join(smokeRoot, "agent");
const capture = join(smokeRoot, "terminal.capture");

try {
  await Promise.all([
    mkdir(workspace),
    mkdir(agentDir),
    writeFile(join(agentDir, ".sakura-config-initialized"), "pty smoke\n"),
    writeFile(join(agentDir, ".sakura-skills-initialized"), "pty smoke\n"),
  ]);

  const result = await runInPty({ workspace, agentDir, capture });
  assert.equal(result.code, 0, formatFailure("PTY process exited unsuccessfully", result.diagnostics));

  const transcript = await readFile(capture, "utf8");
  assert.match(transcript, /Sakura/u, "PTY transcript should render the Sakura frontend");
  assert.match(
    transcript,
    /To resume this session: sakura --session [A-Za-z0-9-]+/u,
    "PTY transcript should expose the Sakura resume command",
  );
  assert.doesNotMatch(transcript, /pi --session-dir|\/Users\//u);

  process.stdout.write(`tui pty smoke passed: platform=${process.platform} resume=sakura\n`);
} finally {
  await rm(smokeRoot, { recursive: true, force: true });
}

async function runInPty({ workspace, agentDir, capture }) {
  const commandLine = [process.execPath, bin, "--tui", "sakura"].map(shellQuote).join(" ");
  const scriptArgs = process.platform === "darwin"
    ? ["-q", capture, "/bin/sh", "-c", commandLine]
    : ["-q", "-e", "-c", commandLine, capture];
  // BSD script rejects Node's socket-backed stdin. Let /bin/sh create a real
  // pipe for script instead, which also works with util-linux script.
  const scriptInvocation = ["script", ...scriptArgs].map(shellQuote).join(" ");
  const child = spawn("/bin/sh", ["-c", `(sleep ${bootDelaySeconds}; printf '\\004') | ${scriptInvocation}`], {
    cwd: workspace,
    env: {
      ...process.env,
      SAKURA_AGENT_DIR: agentDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });

  let diagnostics = "";
  const append = (chunk) => {
    diagnostics = `${diagnostics}${chunk.toString("utf8")}`.slice(-16_000);
  };
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", append);

  const exited = waitForExit(child);
  const result = await raceExit(exited, timeoutMs);
  if (result !== undefined) return { ...result, diagnostics };

  child.kill("SIGTERM");
  await exited.catch(() => undefined);
  throw new Error(formatFailure(`PTY smoke timed out after ${timeoutMs}ms`, diagnostics));
}

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

async function raceExit(exited, delayMs) {
  let timer;
  try {
    return await Promise.race([
      exited,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), delayMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function formatFailure(summary, diagnostics) {
  const detail = diagnostics.trim();
  return detail.length === 0 ? summary : `${summary}\n${detail}`;
}
