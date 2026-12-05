/**
 * PreToolUse hook for the pi-delegate tools.
 *
 * - Allows the read-only status tools (pi_wait, pi_result, pi_jobs,
 *   pi_profiles, pi_team_status) without a permission prompt.
 * - Asks the user before a job may edit files without worktree isolation.
 * - Asks the user before Claude approves a request from pi (pi_respond with
 *   confirmed: true); those requests are about risky commands.
 * - PI_DELEGATE_AUTO_ALLOW=safe also allows read-only and isolated jobs,
 *   steering, aborts, and team coordination; =off disables all automatic allows.
 */
import { loadConfig } from "../bridge/config.ts";
import { buildSpec, type RunArgs } from "../bridge/spec.ts";
import { canWrite } from "../bridge/types.ts";
import { emit, readJob, runHook } from "./common.ts";

type AutoAllow = "off" | "status" | "safe";

const STATUS_TOOLS = new Set(["pi_wait", "pi_result", "pi_jobs", "pi_profiles", "pi_team_status"]);
/** Low-risk team coordination, allowed in "safe" mode (members always work in worktrees). */
const SAFE_TEAM_TOOLS = new Set(["pi_team_message", "pi_team_tasks", "pi_team_stop"]);

function decide(permissionDecision: "allow" | "ask", permissionDecisionReason: string): void {
  emit({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason } });
}

await runHook(async (input) => {
  const name = /__(pi_[a-z_]+)$/.exec(input.tool_name ?? "")?.[1];
  if (!name) return;
  const args = input.tool_input ?? {};
  const config = loadConfig();
  const setting = process.env.PI_DELEGATE_AUTO_ALLOW;
  const auto: AutoAllow = setting === "off" || setting === "safe" ? setting : "status";

  if (STATUS_TOOLS.has(name)) {
    if (auto !== "off") decide("allow", "pi-delegate: read-only status tool");
    return;
  }

  if (name === "pi_run") {
    let spec: Awaited<ReturnType<typeof buildSpec>>["spec"];
    try {
      ({ spec } = await buildSpec(args as unknown as RunArgs, config));
    } catch {
      return; // invalid arguments: let the tool report the error
    }
    if (canWrite(spec.tools) && spec.isolation === "none") {
      decide(
        "ask",
        `pi-delegate: this job lets pi edit files directly in ${spec.cwd}, without a git worktree (tools: ${spec.tools.join(", ")}).`,
      );
    } else if (auto === "safe") {
      decide("allow", canWrite(spec.tools) ? "pi-delegate: isolated job" : "pi-delegate: read-only job");
    }
    return;
  }

  if (name === "pi_follow_up") {
    const job = await readJob(config.jobsDir, String(args.job_id ?? ""));
    if (!job) return;
    if (canWrite(job.spec.tools) && job.spec.isolation === "none") {
      decide(
        "ask",
        `pi-delegate: this follow-up lets pi edit files directly in ${job.spec.cwd}, without a git worktree.`,
      );
    } else if (auto === "safe") {
      decide("allow", "pi-delegate: follow-up of a read-only or isolated job");
    }
    return;
  }

  if (name === "pi_respond") {
    if (args.confirmed !== true) return;
    const job = await readJob(config.jobsDir, String(args.job_id ?? ""));
    const pending = job?.pendingInput ?? [];
    const request = args.request_id ? pending.find((item) => item.id === args.request_id) : pending[0];
    const what = request ? `"${request.title}"${request.message ? ` (${request.message})` : ""}` : "a request from pi";
    decide(
      "ask",
      `pi-delegate: Claude wants to approve ${what} in job ${String(args.job_id)}, working in ${job?.spec.cwd ?? "?"}.`,
    );
    return;
  }

  if ((name === "pi_steer" || name === "pi_abort") && auto === "safe") {
    decide("allow", "pi-delegate: steering or stopping a job");
    return;
  }

  if (SAFE_TEAM_TOOLS.has(name) && auto === "safe") decide("allow", "pi-delegate: coordinating a team");
});
