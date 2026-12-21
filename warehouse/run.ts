import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { collect, type Batch } from "./job";

function save(batch: Batch) {
  const sql = readFileSync(new URL("./ingest.sql", import.meta.url), "utf8");
  const payload = Buffer.from(JSON.stringify(batch)).toString("hex");
  const result = spawnSync("psql", ["-Xqw", "-v", "ON_ERROR_STOP=1"], {
    input: `\\set payload ${payload}\n${sql}`,
    stdio: ["pipe", "ignore", "ignore"],
    env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, PGSERVICE: process.env.BANK_PGSERVICE },
  });
  if (result.status !== 0) throw new Error("Warehouse write failed");
}

async function main() {
  if (!process.env.BANK_PGSERVICE) throw new Error("Warehouse service required");
  const client = new Client({ name: "warehouse", version: "1" });
  let connected = false;
  try {
    const batch = await collect(async (name, args) => {
      if (!connected) {
        const url = new URL(process.env.BANK_MCP_URL ?? "");
        const token = process.env.BANK_MCP_TOKEN;
        if (url.protocol !== "https:" || !token) throw new Error("Missing bank configuration");
        await client.connect(new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
        }));
        connected = true;
      }
      const result = await client.callTool({ name, arguments: args });
      return result.structuredContent;
    }, new Date(), process.env.BANK_BACKFILL_FROM);
    try {
      save(batch);
    } catch {
      if (batch.result === "ok") save({ day: batch.day, expiry: batch.expiry, result: "stale" });
      throw new Error("Warehouse write failed");
    }
    console.log(batch.result);
    if (batch.result !== "ok") process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch(() => {
  console.error("Bank ingest failed");
  process.exitCode = 1;
});
