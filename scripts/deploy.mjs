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

const ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text) {
  return text.replace(ANSI_RE, "");
}

/**
 * Extract the deployed Worker base URL from Wrangler deploy output.
 * Prefers `https://*.workers.dev` and falls back to the URL printed under
 * `Deployed <worker> triggers`.
 */
export function extractDeployedUrl(rawOutput) {
  const clean = stripAnsi(rawOutput);
  const workersDevMatch = clean.match(
    /https:\/\/[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.workers\.dev\b/,
  );
  if (workersDevMatch) {
    return workersDevMatch[0].replace(/\/+$/, "");
  }

  const lines = clean.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/Deployed\s+\S+\s+triggers/i.test(lines[i] ?? "")) {
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const m = (lines[j] ?? "").match(/https:\/\/[^\s"'<>]+/);
        if (m) {
          const candidate = m[0].replace(/\/+$/, "");
          if (
            !/^https:\/\/(github\.com|developers\.cloudflare\.com)\b/i.test(
              candidate,
            )
          ) {
            return candidate;
          }
        }
      }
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
    "3) Add the Secret in Cloudflare Dashboard (top tab: Settings):",
    "   - Open: Settings -> Variables and Secrets -> + Add",
    "   - Type:          Secret   (do NOT select Plaintext)",
    "   - Variable name: ALPHAALGO_SIGNING_SECRET",
    "   - Value:         whsec_... (paste with no quotes or spaces)",
    "   - Click Deploy / Save",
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
    return { cmd: process.execPath, prefixArgs: [localBin] };
  }
  return {
    cmd: process.platform === "win32" ? "npx.cmd" : "npx",
    prefixArgs: ["wrangler"],
  };
}

function main() {
  const extraArgs = process.argv.slice(2);
  const { cmd, prefixArgs } = resolveWranglerBin();
  const child = spawn(cmd, [...prefixArgs, "deploy", ...extraArgs], {
    stdio: ["inherit", "pipe", "pipe"],
    env: process.env,
  });

  let captured = "";
  child.stdout.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    captured += text;
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    captured += text;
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
