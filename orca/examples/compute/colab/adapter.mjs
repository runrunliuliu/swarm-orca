#!/usr/bin/env node
// Compute provider adapter: Google Colab via a pinned orca-colab upstream checkout.
// Contract (see swarm/docs/design/compute-platform.md §3.2):
//   oneshot: `<action> --json` on argv, one JSON params object on stdin, one
//            `{ "ok": true, "data": ... } | { "ok": false, "error": {...} }`
//            envelope on stdout.
//   --serve: newline-delimited JSON-RPC 2.0 on stdin/stdout; `method` is the
//            action name, `params` the action params, `result` the same
//            envelope. `{"method":"event","params":{"type":...}}` notifications
//            may be emitted for streaming updates. The process self-exits after
//            `idleShutdownSeconds` (provider.json) without a request.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROVIDER_DIR = dirname(fileURLToPath(import.meta.url));
// Test hook: point at a fake upstream CLI; production installs leave this unset.
const UPSTREAM_CLI =
  process.env.ORCA_COLAB_ADAPTER_UPSTREAM ??
  join(PROVIDER_DIR, "upstream", "bin", "orca-colab.mjs");

const COLAB_API_ENABLE_URL =
  "https://console.cloud.google.com/apis/api/colaboratory.googleapis.com/overview";
const SERVICE_DISABLED_RE =
  /SERVICE_DISABLED|has not been used|API .*disabled|service .*disabled/i;
const REAUTH_RE = /reauth|sign.?in again|OAUTH_REAUTH/i;

const CAPABILITIES = {
  id: "colab",
  displayName: "Google Colab GPU",
  tiers: [
    { id: "T4", label: "NVIDIA T4", accelerator: "T4" },
    { id: "L4", label: "NVIDIA L4", accelerator: "L4" },
    { id: "A100", label: "NVIDIA A100", accelerator: "A100" },
    { id: "G4", label: "NVIDIA RTX PRO 6000 (G4)", accelerator: "G4" },
    { id: "H100", label: "NVIDIA H100", accelerator: "H100" },
  ],
  storageMode: "copy",
  supports: { jobs: true, shell: true, portForward: true, quota: true },
};

// Per-action ceiling; `up`/`sync`/`pull` legitimately run for minutes.
const ACTION_TIMEOUT_MS = {
  doctor: 120_000,
  auth: 300_000,
  up: 600_000,
  list: 120_000,
  down: 300_000,
  sync: 900_000,
  run: 600_000,
  job: 900_000,
  pull: 900_000,
  quota: 120_000,
};

function ok(data) {
  return { ok: true, data };
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

const MAX_UPSTREAM_OUTPUT_BYTES = 8 * 1024 * 1024;

function captureSink() {
  let text = "";
  return {
    get text() {
      return text;
    },
    write(chunk) {
      const next = text + String(chunk);
      text = next.length > MAX_UPSTREAM_OUTPUT_BYTES ? next.slice(0, MAX_UPSTREAM_OUTPUT_BYTES) : next;
      return true;
    },
    on() {},
    once() {},
  };
}

const SERVE_MODE = process.argv[2] === "--serve";

// In --serve mode the pinned upstream is imported once and its `main()` runs
// in-process, so OAuth tokens, the HTTPS agent pool and open WSS channels are
// reused across calls instead of respawned per request. Oneshot keeps the
// spawn path: the adapter process is fresh per call, so in-process reuse buys
// nothing and would change the upstream's process isolation. A test-hook
// upstream without an exported `main` falls back to spawning per call.
let upstreamMain = null;
let upstreamMainResolved = false;

async function resolveUpstreamMain() {
  if (upstreamMainResolved) return upstreamMain;
  upstreamMainResolved = true;
  try {
    const mod = await import(pathToFileURL(UPSTREAM_CLI).href);
    if (typeof mod.main === "function") upstreamMain = mod.main;
  } catch {
    upstreamMain = null;
  }
  return upstreamMain;
}

function parseUpstreamJson(stdout, outputTruncated) {
  const trimmed = stdout.trim();
  if (!trimmed || outputTruncated) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lastLine = trimmed.split("\n").findLast((line) => line.trim()) ?? "";
    try {
      return JSON.parse(lastLine);
    } catch {
      return null;
    }
  }
}

/** In-process upstream call through the pinned CLI's exported main(). */
async function runUpstreamInProcess(args, { timeoutMs = 120_000 } = {}) {
  const main = await resolveUpstreamMain();
  const stdout = captureSink();
  const stderr = captureSink();
  // `--json` is a global flag only before the `--` separator; upstream treats
  // everything after it as positional command args.
  const sep = args.indexOf("--");
  const fullArgs =
    sep === -1 ? [...args, "--json"] : [...args.slice(0, sep), "--json", ...args.slice(sep)];
  let timedOut = false;
  const run = main(fullArgs, {
    stdout,
    stderr,
    env: process.env,
    cwd: process.cwd(),
    homeDir: os.homedir(),
  }).then(
    (code) => ({ code: typeof code === "number" ? code : 0, timedOut: false }),
    (err) => ({ code: null, spawnError: err, timedOut: false }),
  );
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ code: null, timedOut: true }), timeoutMs);
  });
  const outcome = await Promise.race([run, timeout]);
  clearTimeout(timer);
  if (outcome.timedOut) timedOut = true;
  const outputTruncated = stdout.text.length >= MAX_UPSTREAM_OUTPUT_BYTES;
  const json = timedOut || outputTruncated ? null : parseUpstreamJson(stdout.text, false);
  return {
    code: outcome.code ?? null,
    timedOut,
    spawnError: outcome.spawnError,
    json,
    stderr: stderr.text,
    outputTruncated,
  };
}

/** Spawn the pinned upstream CLI (oneshot fallback and fake-upstream tests). */
function spawnUpstream(args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const sep = args.indexOf("--");
    const fullArgs =
      sep === -1 ? [...args, "--json"] : [...args.slice(0, sep), "--json", ...args.slice(sep)];
    const child = spawn(process.execPath, [UPSTREAM_CLI, ...fullArgs], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let outputTruncated = false;
    const append = (current, chunk) => {
      if (current.length >= MAX_UPSTREAM_OUTPUT_BYTES) {
        outputTruncated = true;
        return current;
      }
      const next = current + chunk;
      if (next.length > MAX_UPSTREAM_OUTPUT_BYTES) {
        outputTruncated = true;
        return next.slice(0, MAX_UPSTREAM_OUTPUT_BYTES);
      }
      return next;
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, timedOut: true, json: null, stderr, outputTruncated });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout = append(stdout, chunk)));
    child.stderr.on("data", (chunk) => (stderr = append(stderr, chunk)));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, spawnError: err, json: null, stderr, outputTruncated });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false, json: parseUpstreamJson(stdout, outputTruncated), stderr, outputTruncated });
    });
  });
}

/** Run the pinned upstream CLI and return {code, json, stderr, outputTruncated}. */
async function runUpstream(args, options = {}) {
  if (SERVE_MODE && (await resolveUpstreamMain())) {
    return runUpstreamInProcess(args, options);
  }
  return spawnUpstream(args, options);
}

function upstreamErrorText(result) {
  const parts = [];
  if (isRecord(result.json)) {
    if (typeof result.json.error === "string") parts.push(result.json.error);
    if (typeof result.json.message === "string") parts.push(result.json.message);
    if (typeof result.json.hint === "string") parts.push(result.json.hint);
  }
  if (result.stderr) parts.push(result.stderr);
  return parts.join("\n");
}

/** Map an upstream failure onto the unified compute error codes. */
function mapUpstreamFailure(result) {
  if (result.spawnError) {
    return {
      code: "PROVIDER_UNAVAILABLE",
      message: `failed to launch orca-colab upstream: ${result.spawnError.message}`,
      retryable: true,
    };
  }
  if (result.timedOut) {
    return { code: "TIMEOUT", message: "orca-colab upstream call timed out", retryable: true };
  }
  const text = upstreamErrorText(result);
  if (SERVICE_DISABLED_RE.test(text)) {
    return {
      code: "SERVICE_DISABLED",
      message:
        "Google Colab API (colaboratory.googleapis.com) is not enabled for the OAuth client's GCP project. " +
        `Enable it at ${COLAB_API_ENABLE_URL} (or: gcloud services enable colaboratory.googleapis.com), then retry.`,
      remediation: COLAB_API_ENABLE_URL,
    };
  }
  if (REAUTH_RE.test(text) || (isRecord(result.json) && result.json.reauthRequired === true)) {
    return {
      code: "AUTH_REQUIRED",
      message: text || "Google sign-in expired; run `orca-colab auth login`",
      authRequired: true,
      remediation: "orca-colab auth login",
    };
  }
  if (/OAuth client not configured/i.test(text)) {
    return {
      code: "AUTH_REQUIRED",
      message: text,
      authRequired: true,
      remediation:
        "set ORCA_COLAB_CLIENT_ID and ORCA_COLAB_CLIENT_SECRET, or save clientConfig in ~/.orca-colab/google-oauth.json",
    };
  }
  const firstLine = text.split("\n").find((line) => line.trim()) ?? "upstream call failed";
  return {
    code: "UPSTREAM_ERROR",
    message: firstLine.replace(/^\[colab\]\s*(error:\s*)?/, "").slice(0, 500),
    retryable: result.code !== 0 ? undefined : false,
  };
}

async function callUpstreamOrFail(args, options) {
  const result = await runUpstream(args, options);
  if (result.outputTruncated) {
    return {
      error: {
        code: "OUTPUT_TRUNCATED",
        message: `orca-colab upstream output exceeded ${MAX_UPSTREAM_OUTPUT_BYTES} bytes; result discarded`,
        retryable: false,
      },
    };
  }
  if (result.code !== 0 || (isRecord(result.json) && result.json.ok === false)) {
    return { error: mapUpstreamFailure(result) };
  }
  if (result.json === null) {
    return {
      error: {
        code: "INVALID_RESPONSE",
        message: "orca-colab upstream exited 0 but produced no JSON object",
        retryable: false,
      },
    };
  }
  return { result };
}

function str(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function mapSessionState(state) {
  if (state === "zombie") return "zombie";
  if (state === "stopped" || state === "ended") return "stopped";
  return "running";
}

function mapTaskStatus(status) {
  switch (status) {
    case "succeeded":
    case "success":
    case "completed":
    case "done":
      return "succeeded";
    case "failed":
    case "error":
      return "failed";
    case "stopped":
    case "killed":
      return "stopped";
    case "running":
      return "running";
    default:
      return "queued";
  }
}

function toComputeSession(raw) {
  // `.name` is authoritative; a bare `id`/`providerSessionId` field is a
  // different identifier upstream and must not be adopted as the session.
  const name = str(raw.name);
  if (!name) return null;
  return {
    providerSessionId: name,
    tier: str(raw.gpu?.name) ?? str(raw.gpuName) ?? str(raw.tier) ?? "",
    state: mapSessionState(str(raw.state)),
    createdAt: str(raw.createdAt) ?? new Date().toISOString(),
    keepAlive: raw.keep === true ? true : undefined,
    providerMeta: {
      account: raw.account,
      cuPerHour: num(raw.cuPerHour) ?? num(raw.estimatedCuPerHour),
      remoteRoot: raw.remoteRoot,
      gpu: raw.gpu ?? undefined,
      reachable: raw.reachable,
      presence: raw.presence,
    },
  };
}

function toComputeJob(raw, providerSessionId) {
  if (!isRecord(raw)) return null;
  const id = str(raw.id) ?? str(raw.taskId);
  if (!id) return null;
  return {
    id,
    sessionId: providerSessionId ?? str(raw.sessionName) ?? "",
    provider: "colab",
    command: Array.isArray(raw.command) ? raw.command.join(" ") : (str(raw.command) ?? ""),
    status: mapTaskStatus(str(raw.status)),
    exitCode: num(raw.exitCode),
    startedAt: str(raw.startedAt) ?? str(raw.createdAt),
    finishedAt: str(raw.finishedAt),
    logPath: str(raw.logPath),
  };
}

const SESSION_OPTION = (params) => ["--session", params.providerSessionId];

async function handleCapabilities() {
  return ok(CAPABILITIES);
}

async function handleDoctor() {
  const doctor = await callUpstreamOrFail(["doctor"], { timeoutMs: ACTION_TIMEOUT_MS.doctor });
  if (doctor.error) {
    return fail(doctor.error.code, doctor.error.message, {
      retryable: doctor.error.retryable,
      authRequired: doctor.error.authRequired,
      remediation: doctor.error.remediation,
    });
  }
  const auth = await runUpstream(["auth", "status"], { timeoutMs: ACTION_TIMEOUT_MS.auth });
  const authJson = isRecord(auth.json) ? auth.json : null;
  // An explicit authenticated:false must win over a generic ok:true.
  const authenticated =
    authJson?.authenticated === false
      ? false
      : authJson?.authenticated === true || (authJson?.authenticated === undefined && authJson?.ok === true);
  const doctorJson = isRecord(doctor.result.json) ? doctor.result.json : {};
  return ok({
    ready: doctor.result.code === 0 && authenticated,
    authStatus: authJson ? { authenticated, account: authJson.account ?? authJson.email ?? null } : { authenticated: false },
    checks: doctorJson.checks ?? doctorJson,
    upstream: { doctor: doctorJson, auth: authJson },
  });
}

async function handleAuth(params) {
  const action = str(params.action) ?? "status";
  const allowed = new Set(["status", "login", "logout", "list", "switch"]);
  if (!allowed.has(action)) {
    return fail("ACTION_NOT_SUPPORTED", `auth action '${action}' is not supported (status|login|logout|list|switch)`);
  }
  const args = ["auth", action];
  const account = str(params.account);
  if (account && action === "switch") args.push(account);
  else if (account) args.push("--account", account);
  const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.auth });
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  return ok(res.result.json ?? { ok: true });
}

async function handleUp(params) {
  const tier = str(params.tier);
  if (!tier) {
    return fail("INVALID_RESPONSE", "up requires params.tier");
  }
  const args = ["up", "--gpu", tier];
  const name = str(params.name);
  if (name) args.push("--name", name);
  const opts = isRecord(params.providerOptions) ? params.providerOptions : {};
  if (opts.keep === true) args.push("--keep");
  if (opts.highRam === true || opts.high_ram === true) args.push("--high-ram");
  if (opts.new === true) args.push("--new");
  const account = str(opts.account);
  if (account) args.push("--account", account);
  const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.up });
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  // .name is authoritative: upstream prefixes `orca-colab-` onto --name.
  const session = toComputeSession(isRecord(res.result.json) ? res.result.json : {});
  if (!session) {
    return fail("INVALID_RESPONSE", "up succeeded but the response lacks a session name");
  }
  return ok(session);
}

async function handleList() {
  const res = await callUpstreamOrFail(["status"], { timeoutMs: ACTION_TIMEOUT_MS.list });
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  const sessions = Array.isArray(json.sessions) ? json.sessions : [];
  return ok(sessions.map(toComputeSession).filter(Boolean));
}

async function handleDown(params) {
  const id = str(params.providerSessionId);
  if (!id) {
    return fail("INVALID_RESPONSE", "down requires params.providerSessionId");
  }
  const res = await callUpstreamOrFail(["down", "--session", id], {
    timeoutMs: ACTION_TIMEOUT_MS.down,
  });
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  return ok({ released: json.released === true, state: "stopped", upstream: json });
}

async function handleSync(params) {
  const id = str(params.providerSessionId);
  const localPath = str(params.localPath);
  if (!id || !localPath) {
    return fail("INVALID_RESPONSE", "sync requires providerSessionId and localPath");
  }
  // Upstream sync honors .gitignore/.colabignore only; it has no excludes flag,
  // so accepting a list here would silently upload excluded files. Anything
  // that is not an array (e.g. the string "*.env") is malformed and rejected
  // before any upload starts.
  const excludes = params.excludes;
  if (excludes !== undefined && excludes !== null) {
    if (!Array.isArray(excludes)) {
      return fail("INVALID_RESPONSE", "sync excludes must be an array of strings");
    }
    if (excludes.length > 0) {
      return fail(
        "ACTION_NOT_SUPPORTED",
        "sync excludes are not supported by the colab upstream; use a .colabignore file in localPath instead",
      );
    }
  }
  const args = ["sync", ...SESSION_OPTION({ providerSessionId: id })];
  const remotePath = str(params.remotePath);
  if (remotePath) args.push("--to", remotePath);
  args.push(localPath);
  const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.sync });
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  return ok({ filesSynced: null, bytes: null, session: json.session, remoteRoot: json.remoteRoot, method: json.method, upstream: json });
}

async function handleRun(params) {
  const id = str(params.providerSessionId);
  const command = str(params.command);
  if (!id || !command) {
    return fail("INVALID_RESPONSE", "run requires providerSessionId and command");
  }
  const args = ["run", ...SESSION_OPTION({ providerSessionId: id })];
  const cwd = str(params.cwd);
  if (cwd) args.push("--cwd", cwd);
  args.push("--", command);
  const timeoutSec = num(params.timeoutSec);
  const res = await callUpstreamOrFail(args, {
    timeoutMs: timeoutSec ? Math.min(timeoutSec * 1000 + 60_000, ACTION_TIMEOUT_MS.run) : ACTION_TIMEOUT_MS.run,
  });
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  return ok({
    exitCode: num(json.exitCode) ?? res.result.code ?? null,
    stdout: str(json.stdout) ?? "",
    stderr: str(json.stderr) ?? "",
    session: json.session,
  });
}

async function handleJob(params) {
  const op = str(params.op) ?? "list";
  const id = str(params.providerSessionId);
  const jobId = str(params.jobId);
  if (!id) {
    return fail("INVALID_RESPONSE", "job requires providerSessionId");
  }

  if (op === "submit") {
    const command = str(params.command);
    if (!command) {
      return fail("INVALID_RESPONSE", "job submit requires command");
    }
    const args = ["job", "submit", ...SESSION_OPTION({ providerSessionId: id })];
    const name = str(params.name);
    if (name) args.push("--name", name);
    const cwd = str(params.cwd);
    if (cwd) args.push("--cwd", cwd);
    args.push("--", command);
    const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.job });
    if (res.error) {
      return fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    const task = isRecord(json.task) ? json.task : json;
    const job = toComputeJob(task, id);
    if (!job || !job.id) {
      return fail("INVALID_RESPONSE", "job submit succeeded but the response lacks a job id");
    }
    return ok(job);
  }

  if (op === "list") {
    const res = await callUpstreamOrFail(["job", "ls", ...SESSION_OPTION({ providerSessionId: id })], {
      timeoutMs: ACTION_TIMEOUT_MS.job,
    });
    if (res.error) {
      return fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    const tasks = Array.isArray(json.tasks) ? json.tasks : [];
    return ok(tasks.map((t) => toComputeJob(t, id)).filter(Boolean));
  }

  if (op === "logs") {
    if (!jobId) {
      return fail("INVALID_RESPONSE", "job logs requires jobId");
    }
    const args = ["job", "logs", jobId];
    const tail = num(params.tail);
    if (tail) args.push("--tail", String(tail));
    const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.job });
    if (res.error) {
      return fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    return ok({ logs: str(json.output) ?? "", task: json.task, truncated: json.truncated === true });
  }

  if (op === "wait") {
    if (!jobId) {
      return fail("INVALID_RESPONSE", "job wait requires jobId");
    }
    const deadline = Date.now() + Math.min(num(params.timeoutSec) ?? 600, 1800) * 1000;
    for (;;) {
      const res = await callUpstreamOrFail(["job", "ls", ...SESSION_OPTION({ providerSessionId: id })], {
        timeoutMs: ACTION_TIMEOUT_MS.job,
      });
      if (res.error) {
        return fail(res.error.code, res.error.message, {
          retryable: res.error.retryable,
          authRequired: res.error.authRequired,
          remediation: res.error.remediation,
        });
      }
      const json = isRecord(res.result.json) ? res.result.json : {};
      const tasks = Array.isArray(json.tasks) ? json.tasks : [];
      const task = tasks.find((t) => isRecord(t) && (t.id === jobId || t.taskId === jobId));
      if (task) {
        const status = mapTaskStatus(str(task.status));
        if (status !== "queued" && status !== "running") {
          return ok(toComputeJob(task, id) ?? { id: jobId, sessionId: id, provider: "colab", status });
        }
      }
      if (Date.now() >= deadline) {
        return fail("TIMEOUT", `job ${jobId} did not reach a terminal state within the wait window`, {
          retryable: true,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  if (op === "stop") {
    if (!jobId) {
      return fail("INVALID_RESPONSE", "job stop requires jobId");
    }
    const res = await callUpstreamOrFail(["job", "stop", jobId], {
      timeoutMs: ACTION_TIMEOUT_MS.job,
    });
    if (res.error) {
      return fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    return ok(toComputeJob(isRecord(json.task) ? json.task : {}, id) ?? { id: jobId, sessionId: id, provider: "colab", status: "stopped" });
  }

  return fail("ACTION_NOT_SUPPORTED", `job op '${op}' is not supported (submit|list|logs|wait|stop)`);
}

async function handlePull(params) {
  const id = str(params.providerSessionId);
  const remotePath = str(params.remotePath);
  const localPath = str(params.localPath);
  if (!id || !remotePath || !localPath) {
    return fail("INVALID_RESPONSE", "pull requires providerSessionId, remotePath and localPath");
  }
  const res = await callUpstreamOrFail(
    ["pull", ...SESSION_OPTION({ providerSessionId: id }), remotePath, localPath],
    { timeoutMs: ACTION_TIMEOUT_MS.pull },
  );
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  return ok({ filesPulled: null, bytes: null, localPath: json.localPath ?? localPath, method: json.method, upstream: json });
}

async function handleQuota() {
  const res = await callUpstreamOrFail(["credits"], { timeoutMs: ACTION_TIMEOUT_MS.quota });
  if (res.error) {
    return fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  return ok({
    provider: "colab",
    unit: "CCU",
    remaining: num(json.estimatedBalanceCu) ?? null,
    used: num(json.estimatedMonthlyUsedCu) ?? null,
    limit: num(json.budgetCu) ?? null,
    updatedAt: str(json.lastCalibratedAt) ?? new Date().toISOString(),
    estimated: true,
    estimatedBurnCuPerHour: json.estimatedBurnCuPerHour ?? null,
    estimatedHoursRemaining: json.estimatedHoursRemaining ?? null,
    calibrationAgeSeconds: json.calibrationAgeSeconds ?? null,
    approximate: json.approximate === true,
  });
}

const HANDLERS = {
  capabilities: handleCapabilities,
  doctor: handleDoctor,
  auth: handleAuth,
  up: handleUp,
  list: handleList,
  down: handleDown,
  sync: handleSync,
  run: handleRun,
  job: handleJob,
  pull: handlePull,
  quota: handleQuota,
};

/** One action -> one envelope; shared by oneshot stdout and --serve results. */
async function dispatchAction(action, params) {
  if (!isRecord(params)) params = {};
  if (!action || !(action in HANDLERS)) {
    return fail("ACTION_NOT_SUPPORTED", `unknown action '${action ?? ""}'`);
  }
  if (action !== "capabilities" && !existsSync(UPSTREAM_CLI)) {
    return fail(
      "PROVIDER_UNAVAILABLE",
      `orca-colab upstream not installed at ${UPSTREAM_CLI}; install the pinned upstream checkout into the provider directory`,
    );
  }
  try {
    return await HANDLERS[action](params);
  } catch (err) {
    return fail("INTERNAL", err instanceof Error ? err.message : String(err));
  }
}

function writeEnvelope(envelope) {
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
}

function idleShutdownMs() {
  try {
    const manifest = JSON.parse(readFileSync(join(PROVIDER_DIR, "provider.json"), "utf-8"));
    const seconds = manifest?.idleShutdownSeconds;
    return typeof seconds === "number" && seconds > 0 ? seconds * 1000 : 300_000;
  } catch {
    return 300_000;
  }
}

/**
 * `--serve`: NDJSON JSON-RPC 2.0 on stdio. Requests are serialized through one
 * queue because the in-process upstream keeps shared OAuth/WSS state; `event`
 * notifications are emitted as `{jsonrpc:'2.0',method:'event',params}` lines.
 */
async function serveStdioRpc() {
  const IDLE_MS = idleShutdownMs();
  let lastActivityAt = Date.now();
  let inFlight = 0;
  const idleTimer = setInterval(() => {
    if (inFlight === 0 && Date.now() - lastActivityAt >= IDLE_MS) {
      process.exit(0);
    }
  }, Math.min(IDLE_MS, 30_000));
  idleTimer.unref?.();

  const lines = createInterface({ input: process.stdin, terminal: false });
  let queue = Promise.resolve();
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      send({
        jsonrpc: "2.0",
        id: isRecord(message) ? (message.id ?? null) : null,
        error: { code: -32600, message: "invalid JSON-RPC request" },
      });
      continue;
    }
    const id = message.id;
    // Notifications (no id) never run side-effecting actions.
    if (id === undefined || id === null) continue;
    lastActivityAt = Date.now();
    const params = isRecord(message.params) ? message.params : {};
    queue = queue.then(async () => {
      inFlight += 1;
      try {
        const envelope = await dispatchAction(message.method, params);
        send({ jsonrpc: "2.0", id, result: envelope });
      } catch (err) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      } finally {
        inFlight -= 1;
        lastActivityAt = Date.now();
      }
    });
  }
  await queue;
}

async function main() {
  if (process.argv[2] === "--serve") {
    await serveStdioRpc();
    return;
  }
  const action = process.argv[2];
  const raw = await readStdin();
  let params = {};
  if (raw.trim()) {
    try {
      params = JSON.parse(raw);
    } catch {
      writeEnvelope(fail("INVALID_RESPONSE", "stdin params are not valid JSON"));
      return;
    }
  }
  writeEnvelope(await dispatchAction(action, params));
}

main();
