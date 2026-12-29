import assert from "node:assert/strict";
import test from "node:test";

import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldCaptureEnableBankingData, writeEnableBankingCapture } from "./local-capture";

test("bank payload captures require an explicit local development opt-in", () => {
  Object.assign(process.env, { NODE_ENV: "development", ENABLE_BANKING_CAPTURE_LOCAL: "1" });
  delete process.env.VERCEL;
  assert.equal(shouldCaptureEnableBankingData(), true);
  process.env.ENABLE_BANKING_CAPTURE_LOCAL = "0";
  assert.equal(shouldCaptureEnableBankingData(), false);
  process.env.ENABLE_BANKING_CAPTURE_LOCAL = "1";
  Object.assign(process.env, { NODE_ENV: "production" });
  assert.equal(shouldCaptureEnableBankingData(), false);
  Object.assign(process.env, { NODE_ENV: "development", VERCEL: "1" });
  assert.equal(shouldCaptureEnableBankingData(), false);
});

test("concurrent development captures remain private and distinct", async (context) => {
  const temp = await mkdtemp(join(tmpdir(), "raise-captures-"));
  context.after(() => rm(temp, { recursive: true, force: true }));
  context.mock.method(process, "cwd", () => temp);
  Object.assign(process.env, { NODE_ENV: "development", ENABLE_BANKING_CAPTURE_LOCAL: "1" });
  delete process.env.VERCEL;

  await Promise.all([1, 2].map((data) => writeEnableBankingCapture("overview", { data })));
  const root = join(temp, ".local", "enable-banking-captures");
  const directory = join(root, (await readdir(root))[0]);
  const files = await readdir(directory);
  assert.equal(files.length, 2);
  const values = [];
  for (const name of files) {
    const file = join(directory, name);
    values.push(JSON.parse(await readFile(file, "utf8")).data);
    if (process.platform !== "win32") {
      assert.equal((await stat(directory)).mode & 0o077, 0);
      assert.equal((await stat(file)).mode & 0o077, 0);
    }
  }
  assert.deepEqual(values.sort(), [1, 2]);
});
