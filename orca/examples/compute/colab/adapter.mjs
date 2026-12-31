#!/usr/bin/env node
// Compute provider adapter: Google Colab via a pinned orca-colab upstream checkout.
// Contract (see swarm/docs/design/compute-platform.md §3.2): argv is `<action> --json`,
// params arrive as one JSON object on stdin, stdout carries exactly one envelope:
//   { "ok": true, "data": ... } | { "ok": false, "error": { code, message, retryable?, authRequired?, remediation? } }
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
  process.stdout.write(`${JSON.stringify({ ok: true, data })}\n`);
}

function fail(code, message, extra = {}) {
  process.stdout.write(
    `${JSON.stringify({ ok: false, error: { code, message, ...extra } })}\n`,
  );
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

/** Run the pinned upstream CLI and return {code, json, stderr, outputTruncated}. */
function runUpstream(args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    // `--json` is a global flag only before the `--` separator; upstream treats
    // everything after it as positional command args.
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
      let json = null;
      const trimmed = stdout.trim();
      if (trimmed && !outputTruncated) {
        try {
          json = JSON.parse(trimmed);
        } catch {
          json = null;
        }
      }
      resolve({ code, timedOut: false, json, stderr, outputTruncated });
    });
  });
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
  ok(CAPABILITIES);
}

async function handleDoctor() {
  const doctor = await callUpstreamOrFail(["doctor"], { timeoutMs: ACTION_TIMEOUT_MS.doctor });
  if (doctor.error) {
    fail(doctor.error.code, doctor.error.message, {
      retryable: doctor.error.retryable,
      authRequired: doctor.error.authRequired,
      remediation: doctor.error.remediation,
    });
    return;
  }
  const auth = await runUpstream(["auth", "status"], { timeoutMs: ACTION_TIMEOUT_MS.auth });
  const authJson = isRecord(auth.json) ? auth.json : null;
  // An explicit authenticated:false must win over a generic ok:true.
  const authenticated =
    authJson?.authenticated === false
      ? false
      : authJson?.authenticated === true || (authJson?.authenticated === undefined && authJson?.ok === true);
  const doctorJson = isRecord(doctor.result.json) ? doctor.result.json : {};
  ok({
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
    fail("ACTION_NOT_SUPPORTED", `auth action '${action}' is not supported (status|login|logout|list|switch)`);
    return;
  }
  const args = ["auth", action];
  const account = str(params.account);
  if (account && action === "switch") args.push(account);
  else if (account) args.push("--account", account);
  const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.auth });
  if (res.error) {
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  ok(res.result.json ?? { ok: true });
}

async function handleUp(params) {
  const tier = str(params.tier);
  if (!tier) {
    fail("INVALID_RESPONSE", "up requires params.tier");
    return;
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
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  // .name is authoritative: upstream prefixes `orca-colab-` onto --name.
  const session = toComputeSession(isRecord(res.result.json) ? res.result.json : {});
  if (!session) {
    fail("INVALID_RESPONSE", "up succeeded but the response lacks a session name");
    return;
  }
  ok(session);
}

async function handleList() {
  const res = await callUpstreamOrFail(["status"], { timeoutMs: ACTION_TIMEOUT_MS.list });
  if (res.error) {
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  const sessions = Array.isArray(json.sessions) ? json.sessions : [];
  ok(sessions.map(toComputeSession).filter(Boolean));
}

async function handleDown(params) {
  const id = str(params.providerSessionId);
  if (!id) {
    fail("INVALID_RESPONSE", "down requires params.providerSessionId");
    return;
  }
  const res = await callUpstreamOrFail(["down", "--session", id], {
    timeoutMs: ACTION_TIMEOUT_MS.down,
  });
  if (res.error) {
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  ok({ released: json.released === true, state: "stopped", upstream: json });
}

async function handleSync(params) {
  const id = str(params.providerSessionId);
  const localPath = str(params.localPath);
  if (!id || !localPath) {
    fail("INVALID_RESPONSE", "sync requires providerSessionId and localPath");
    return;
  }
  // Upstream sync honors .gitignore/.colabignore only; it has no excludes flag,
  // so accepting a list here would silently upload excluded files. Anything
  // that is not an array (e.g. the string "*.env") is malformed and rejected
  // before any upload starts.
  const excludes = params.excludes;
  if (excludes !== undefined && excludes !== null) {
    if (!Array.isArray(excludes)) {
      fail("INVALID_RESPONSE", "sync excludes must be an array of strings");
      return;
    }
    if (excludes.length > 0) {
      fail(
        "ACTION_NOT_SUPPORTED",
        "sync excludes are not supported by the colab upstream; use a .colabignore file in localPath instead",
      );
      return;
    }
  }
  const args = ["sync", ...SESSION_OPTION({ providerSessionId: id })];
  const remotePath = str(params.remotePath);
  if (remotePath) args.push("--to", remotePath);
  args.push(localPath);
  const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.sync });
  if (res.error) {
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  ok({ filesSynced: null, bytes: null, session: json.session, remoteRoot: json.remoteRoot, method: json.method, upstream: json });
}

async function handleRun(params) {
  const id = str(params.providerSessionId);
  const command = str(params.command);
  if (!id || !command) {
    fail("INVALID_RESPONSE", "run requires providerSessionId and command");
    return;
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
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  ok({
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
    fail("INVALID_RESPONSE", "job requires providerSessionId");
    return;
  }

  if (op === "submit") {
    const command = str(params.command);
    if (!command) {
      fail("INVALID_RESPONSE", "job submit requires command");
      return;
    }
    const args = ["job", "submit", ...SESSION_OPTION({ providerSessionId: id })];
    const name = str(params.name);
    if (name) args.push("--name", name);
    const cwd = str(params.cwd);
    if (cwd) args.push("--cwd", cwd);
    args.push("--", command);
    const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.job });
    if (res.error) {
      fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
      return;
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    const task = isRecord(json.task) ? json.task : json;
    const job = toComputeJob(task, id);
    if (!job || !job.id) {
      fail("INVALID_RESPONSE", "job submit succeeded but the response lacks a job id");
      return;
    }
    ok(job);
    return;
  }

  if (op === "list") {
    const res = await callUpstreamOrFail(["job", "ls", ...SESSION_OPTION({ providerSessionId: id })], {
      timeoutMs: ACTION_TIMEOUT_MS.job,
    });
    if (res.error) {
      fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
      return;
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    const tasks = Array.isArray(json.tasks) ? json.tasks : [];
    ok(tasks.map((t) => toComputeJob(t, id)).filter(Boolean));
    return;
  }

  if (op === "logs") {
    if (!jobId) {
      fail("INVALID_RESPONSE", "job logs requires jobId");
      return;
    }
    const args = ["job", "logs", jobId];
    const tail = num(params.tail);
    if (tail) args.push("--tail", String(tail));
    const res = await callUpstreamOrFail(args, { timeoutMs: ACTION_TIMEOUT_MS.job });
    if (res.error) {
      fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
      return;
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    ok({ logs: str(json.output) ?? "", task: json.task, truncated: json.truncated === true });
    return;
  }

  if (op === "wait") {
    if (!jobId) {
      fail("INVALID_RESPONSE", "job wait requires jobId");
      return;
    }
    const deadline = Date.now() + Math.min(num(params.timeoutSec) ?? 600, 1800) * 1000;
    for (;;) {
      const res = await callUpstreamOrFail(["job", "ls", ...SESSION_OPTION({ providerSessionId: id })], {
        timeoutMs: ACTION_TIMEOUT_MS.job,
      });
      if (res.error) {
        fail(res.error.code, res.error.message, {
          retryable: res.error.retryable,
          authRequired: res.error.authRequired,
          remediation: res.error.remediation,
        });
        return;
      }
      const json = isRecord(res.result.json) ? res.result.json : {};
      const tasks = Array.isArray(json.tasks) ? json.tasks : [];
      const task = tasks.find((t) => isRecord(t) && (t.id === jobId || t.taskId === jobId));
      if (task) {
        const status = mapTaskStatus(str(task.status));
        if (status !== "queued" && status !== "running") {
          ok(toComputeJob(task, id) ?? { id: jobId, sessionId: id, provider: "colab", status });
          return;
        }
      }
      if (Date.now() >= deadline) {
        fail("TIMEOUT", `job ${jobId} did not reach a terminal state within the wait window`, {
          retryable: true,
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  if (op === "stop") {
    if (!jobId) {
      fail("INVALID_RESPONSE", "job stop requires jobId");
      return;
    }
    const res = await callUpstreamOrFail(["job", "stop", jobId], {
      timeoutMs: ACTION_TIMEOUT_MS.job,
    });
    if (res.error) {
      fail(res.error.code, res.error.message, {
        retryable: res.error.retryable,
        authRequired: res.error.authRequired,
        remediation: res.error.remediation,
      });
      return;
    }
    const json = isRecord(res.result.json) ? res.result.json : {};
    ok(toComputeJob(isRecord(json.task) ? json.task : {}, id) ?? { id: jobId, sessionId: id, provider: "colab", status: "stopped" });
    return;
  }

  fail("ACTION_NOT_SUPPORTED", `job op '${op}' is not supported (submit|list|logs|wait|stop)`);
}

async function handlePull(params) {
  const id = str(params.providerSessionId);
  const remotePath = str(params.remotePath);
  const localPath = str(params.localPath);
  if (!id || !remotePath || !localPath) {
    fail("INVALID_RESPONSE", "pull requires providerSessionId, remotePath and localPath");
    return;
  }
  const res = await callUpstreamOrFail(
    ["pull", ...SESSION_OPTION({ providerSessionId: id }), remotePath, localPath],
    { timeoutMs: ACTION_TIMEOUT_MS.pull },
  );
  if (res.error) {
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  ok({ filesPulled: null, bytes: null, localPath: json.localPath ?? localPath, method: json.method, upstream: json });
}

async function handleQuota() {
  const res = await callUpstreamOrFail(["credits"], { timeoutMs: ACTION_TIMEOUT_MS.quota });
  if (res.error) {
    fail(res.error.code, res.error.message, {
      retryable: res.error.retryable,
      authRequired: res.error.authRequired,
      remediation: res.error.remediation,
    });
    return;
  }
  const json = isRecord(res.result.json) ? res.result.json : {};
  ok({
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

async function main() {
  const action = process.argv[2];
  const raw = await readStdin();
  let params = {};
  if (raw.trim()) {
    try {
      params = JSON.parse(raw);
    } catch {
      fail("INVALID_RESPONSE", "stdin params are not valid JSON");
      return;
    }
  }
  if (!isRecord(params)) params = {};
  if (!action || !(action in HANDLERS)) {
    fail("ACTION_NOT_SUPPORTED", `unknown action '${action ?? ""}'`);
    return;
  }
  if (action !== "capabilities" && !existsSync(UPSTREAM_CLI)) {
    fail(
      "PROVIDER_UNAVAILABLE",
      `orca-colab upstream not installed at ${UPSTREAM_CLI}; install the pinned upstream checkout into the provider directory`,
    );
    return;
  }
  try {
    await HANDLERS[action](params);
  } catch (err) {
    fail("INTERNAL", err instanceof Error ? err.message : String(err));
  }
}

main();
