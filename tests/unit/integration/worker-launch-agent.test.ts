import { afterEach, expect, test, vi } from "vitest";

import {
  stopWorkerLaunchAgent,
  systemWorkerLaunchAgentControl,
  type WorkerLaunchAgentControl
} from "../../../src/integration/worker-launch-agent.js";

afterEach(() => {
  vi.restoreAllMocks();
});

test.runIf(process.platform === "darwin")("only launchd's 'no such service' counts as not loaded", async () => {
  // Read-only `launchctl print` calls; neither names the real Worker job.
  const uid = String(process.getuid?.() ?? 501);
  await expect(systemWorkerLaunchAgentControl.isLoaded(`gui/${uid}/com.memstore.test.not-a-service`)).resolves.toBe(false);
  await expect(systemWorkerLaunchAgentControl.isLoaded("not-a-domain/com.memstore.test")).rejects.toThrow();
});

test("root is refused, since the Worker lives in the installing user's GUI domain", () => {
  vi.spyOn(process as unknown as { getuid: () => number }, "getuid").mockReturnValue(0);
  expect(() => systemWorkerLaunchAgentControl.userId()).toThrow(/not as root/u);
});

test("a launchctl failure while checking the Worker stops the uninstall instead of passing as stopped", async () => {
  const bootout = vi.fn(() => Promise.resolve());
  const control: WorkerLaunchAgentControl = {
    isLoaded: () => Promise.reject(new Error("launchctl unavailable")),
    bootout,
    userId: () => 501
  };
  await expect(stopWorkerLaunchAgent(control)).rejects.toThrow("launchctl unavailable");
  expect(bootout).not.toHaveBeenCalled();
});
