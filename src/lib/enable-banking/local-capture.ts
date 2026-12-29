import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const RUN_ID = new Date().toISOString().replaceAll(":", "-");

type CapturePayload = {
  data: unknown;
  meta?: Record<string, string | number | boolean | null | undefined>;
};

export function shouldCaptureEnableBankingData() {
  return process.env.ENABLE_BANKING_CAPTURE_LOCAL === "1" &&
    process.env.NODE_ENV !== "production" && process.env.VERCEL === undefined;
}

export async function writeEnableBankingCapture(
  name: string,
  payload: CapturePayload,
) {
  if (!shouldCaptureEnableBankingData()) {
    return;
  }

  const runDirectory = join(process.cwd(), ".local", "enable-banking-captures", RUN_ID);
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const safeName = name.replaceAll(/[^a-z0-9-_]+/gi, "-").toLowerCase();
  const targetPath = join(runDirectory, `${timestamp}-${safeName}-${randomUUID()}.json`);

  const document = {
    capturedAt: new Date().toISOString(),
    meta: payload.meta ?? {},
    runId: RUN_ID,
    data: payload.data,
  };

  try {
    await mkdir(runDirectory, { recursive: true, mode: 0o700 });
    await writeFile(targetPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  } catch {
    console.error("Enable Banking local capture failed");
  }
}
