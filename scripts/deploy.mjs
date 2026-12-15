#!/usr/bin/env node
/**
 * Runs `wrangler deploy` and prints the exact AlphaAlgo webhook URL (`/events`)
 * plus step-by-step Cloudflare Dashboard Secret instructions at the end of the
 * deploy log so one-click "Deploy to Cloudflare" users never have to guess.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ANSI_CSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const WORKERS_DEV_RE =
  /https:\/\/[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.workers\.dev\b/;
const MAX_CAPTURED_CHARS = 65536;

export function stripAnsi(text) {
  return text.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "");
}

function isIgnoredDocUrl(url) {
  return /^https:\/\/(github\.com|developers\.cloudflare\.com)\b/i.test(url);
}

/**
 * Extract the deployed Worker base URL from Wrangler deploy output.
 * Parses the `Deployed <worker> triggers` section first so ephemeral preview
 * URLs or warning messages printed earlier are never misidentified as the
 * production webhook endpoint.
 */
export function extractDeployedUrl(rawOutput) {
  const clean = stripAnsi(rawOutput);
  const lines = clean.split(/\r?\n/);

  // 1. Prefer URLs inside the `Deployed <worker> triggers` block
  for (let i = 0; i < lines.length; i++) {
    if (/Deployed\s+\S+\s+triggers/i.test(lines[i] ?? "")) {
      const triggerUrls = [];
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
        const line = (lines[j] ?? "").trim();
        if (
          !line ||
          /^Current Version ID:/i.test(line) ||
          /^Version Preview URL:/i.test(line)
        ) {
          break;
        }
        const m = line.match(/https:\/\/[^\s"'<>]+/);
        if (m) {
          const candidate = m[0].replace(/\/+$/, "");
          if (!isIgnoredDocUrl(candidate)) {
            triggerUrls.push(candidate);
          }
        }
      }
      const workersDev = triggerUrls.find((u) => WORKERS_DEV_RE.test(u));
      if (workersDev) return workersDev;
      if (triggerUrls[0]) return triggerUrls[0];
    }
  }

  // 2. Fallback: find a non-preview `*.workers.dev` URL anywhere in output
  for (const line of lines) {
    if (/preview\s*url/i.test(line)) continue;
    const m = line.match(WORKERS_DEV_RE);
    if (m) {
      return m[0].replace(/\/+$/, "");
    }
  }

  return null;
}

export function formatPostDeployBanner(baseUrl) {
  const webhookUrl = baseUrl
    ? `${baseUrl}/events`
    : "https://<your-worker>.<your-subdomain>.workers.dev/events";
  const healthUrl = baseUrl
    ? `${baseUrl}/healthz`
    : "https://<your-worker>.<your-subdomain>.workers.dev/healthz";

  return [
    "",
    "========================================================================",
    "AlphaAlgo Developer Feed Receiver — Next Steps",
    "========================================================================",
    "",
    "1) Your Webhook URL (paste this EXACT URL in AlphaAlgo Whop — includes /events):",
    `   ${webhookUrl}`,
    "",
    "   Health check (open in browser to verify):",
    `   ${healthUrl}`,
    "",
    "2) Register in AlphaAlgo Whop & copy your one-time signing secret:",
    "   - Open AlphaAlgo Developer Feed in Whop -> Add a receiver",
    "   - Paste the Webhook URL above (ending in /events) -> Save",
    "   - Copy the one-time signing secret (starts with whsec_...)",
    "",
    "3) Set ALPHAALGO_SIGNING_SECRET in Cloudflare Dashboard (top tab: Settings):",
    "   - Open: Settings -> Variables and Secrets",
    "   - Click the pencil (Edit) icon on ALPHAALGO_SIGNING_SECRET (or + Add if absent)",
    "   - Type:          Secret   (recommended so the key is hidden; Text also works)",
    "   - Variable name: ALPHAALGO_SIGNING_SECRET",
    "   - Value:         whsec_... (paste with no quotes or spaces)",
    "   - Click Deploy",
    "",
    "   View received events:",
    "   - Cloudflare -> Storage & databases -> D1 -> alphaalgo-feed-db -> Explore Data (receipts / paper_events)",
    "   - Cloudflare -> Workers & Pages -> alphaalgo-feed-receiver -> Observability -> Logs",
    "",
    "   Optional Secrets: LEDGER_READ_TOKEN (for GET /ledger),",
    "   DISCORD_WEBHOOK_URL, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID.",
    "   D1 SQLite tables initialize automatically on the first request.",
    "========================================================================",
    "",
  ].join("\n");
}

function resolveWranglerBin() {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const localBin = path.resolve(
    thisDir,
    "../node_modules/wrangler/bin/wrangler.js",
  );
  if (fs.existsSync(localBin)) {
    return { cmd: process.execPath, prefixArgs: [localBin], shell: false };
  }
  return {
    cmd: process.platform === "win32" ? "npx.cmd" : "npx",
    prefixArgs: ["wrangler"],
    shell: process.platform === "win32",
  };
}

function appendCapped(buffer, text) {
  const next = buffer + text;
  return next.length > MAX_CAPTURED_CHARS
    ? next.slice(-MAX_CAPTURED_CHARS)
    : next;
}

function main() {
  const extraArgs = process.argv.slice(2);
  const { cmd, prefixArgs, shell } = resolveWranglerBin();
  const child = spawn(cmd, [...prefixArgs, "deploy", ...extraArgs], {
    stdio: ["inherit", "pipe", "pipe"],
    env: process.env,
    shell,
  });

  let captured = "";
  child.stdout.on("data", (chunk) => {
    captured = appendCapped(captured, chunk.toString("utf8"));
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    captured = appendCapped(captured, chunk.toString("utf8"));
    process.stderr.write(chunk);
  });

  child.on("error", (err) => {
    console.error(`Failed to launch wrangler deploy: ${err.message}`);
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    if ((code ?? 1) === 0) {
      const baseUrl = extractDeployedUrl(captured);
      process.stdout.write(formatPostDeployBanner(baseUrl));
    }
    process.exit(code ?? 1);
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
