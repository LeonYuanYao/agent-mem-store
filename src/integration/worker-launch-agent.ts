import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const workerLaunchAgentLabel = "com.leonyuanyaoyao.memstore.worker";

/** `launchctl print` exit status for a service launchd does not know. */
const launchctlServiceNotFound = 113;

/** launchctl access for the Worker job. Tests inject a fake so they never reach the real job. */
export interface WorkerLaunchAgentControl {
  readonly isLoaded: (service: string) => Promise<boolean>;
  readonly bootout: (service: string) => Promise<void>;
  readonly userId: () => number;
}

export const systemWorkerLaunchAgentControl: WorkerLaunchAgentControl = {
  isLoaded: async (service) => {
    try {
      await execFileAsync("/bin/launchctl", ["print", service]);
      return true;
    } catch (error) {
      // 113: launchd has no such service. Any other failure says nothing about the job, so it is not
      // taken as "stopped" (uninstall would otherwise remove files under a running Worker).
      if ((error as { readonly code?: unknown }).code === launchctlServiceNotFound) return false;
      throw error;
    }
  },
  bootout: async (service) => {
    await execFileAsync("/bin/launchctl", ["bootout", service]);
  },
  userId: () => {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Cannot determine the current macOS user ID.");
    // The Worker runs in the installing user's GUI domain; root (sudo) would look in gui/0 and miss it.
    if (uid === 0) throw new Error("Run this as the user who installed MemStore, not as root.");
    return uid;
  }
};

export function workerLaunchAgentService(userId: number): string {
  return `gui/${String(userId)}/${workerLaunchAgentLabel}`;
}

/** Boots the Worker job out of launchd. A job that is not loaded counts as already stopped. */
export async function stopWorkerLaunchAgent(
  control: WorkerLaunchAgentControl
): Promise<{ readonly state: "stopped" | "not_loaded"; readonly service: string }> {
  const service = workerLaunchAgentService(control.userId());
  if (!await control.isLoaded(service)) return { state: "not_loaded", service };
  try {
    await control.bootout(service);
  } catch (error) {
    // The job can exit between the check and the bootout; only a job still loaded is a failure.
    if (await control.isLoaded(service)) throw error;
  }
  return { state: "stopped", service };
}
