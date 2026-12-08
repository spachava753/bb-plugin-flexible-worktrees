import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract, inputsSchema, rpcContract } from "./contract";
import { DEFAULT_PATH_TEMPLATE, projectOverridesSettingSchema, shortPath, templateSchema, type Inputs, type PlanResult } from "./inputs";
import { registerPrStatus } from "./pr-status";
import { projectTemplate } from "./settings";
import { STATUS_BAR_SETTING } from "./status";
export { rpcContract } from "./contract";

const PROVIDER_ID = "flexible-worktrees";
const LIST_PAGE_SIZE = 500;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * BB before 0.51 ignores `apiVersion` and `locate` and calls create and restore with version-1 contexts: no
 * `branchName()`, but a precomputed `suggestedBranchName` and `experimental_claimPath`. Reading both keeps the
 * plugin's BB 0.43+ promise; version 2 never sets them.
 */
type LegacyContext = { suggestedBranchName?: string; experimental_claimPath?(path: string): Promise<boolean> };

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    pathTemplate: {
      type: "string", label: "Worktree path template",
      description: `Complete destination, including the folder name. Blank uses ${DEFAULT_PATH_TEMPLATE}. See the template reference below.`,
      default: DEFAULT_PATH_TEMPLATE, experimental_schema: templateSchema,
    },
    projectOverrides: {
      type: "string", label: "Per-project path templates (JSON)",
      description: "Optional JSON map of project IDs or remote identities to templates. Leave {} to use the global template. Examples are below.",
      default: "{}", experimental_multiline: true, experimental_schema: projectOverridesSettingSchema,
    },
    initSubmodules: {
      type: "boolean", label: "Initialize submodules in new worktrees",
      description: "Runs git submodule update --init --recursive after creating a worktree. Failures are reported but don't stop the launch.",
      default: true,
    },
    [STATUS_BAR_SETTING]: {
      type: "boolean", label: "Show pull request status above the composer",
      description: "GitHub's line diff, CI checks, review, stack position, and local sync for the thread's PR, including detached PR checkouts. Uses gh on the environment's machine.",
      default: false,
    },
  });
  const host = bb.hosts.experimental_client({ contract: hostContract });
  type Project = Awaited<ReturnType<typeof bb.sdk.projects.get>>;
  /** The template for this project: project ID entry, most specific remote pattern, then the global setting. */
  const templateFor = async (project: Pick<Project, "id" | "gitRemoteUrl">) => projectTemplate(await settings.get(), project.id, project.gitRemoteUrl);
  /** The project's checkout on this machine (its default source first) and its destination template. */
  async function scope(projectId: string, hostId: string) {
    const project = await bb.sdk.projects.get({ projectId });
    const sources = project.sources.filter(s => s.hostId === hostId);
    const source = sources.find(s => s.isDefault) ?? sources[0];
    if (!source) throw new Error("This project has no checkout on the selected machine");
    return { source: source.path, pathTemplate: await templateFor(project) };
  }
  /** Every environment BB records at `path` on the machine, paged. */
  async function environmentsAt(hostId: string, path: string) {
    const envs: Awaited<ReturnType<typeof bb.sdk.environments.list>> = [];
    for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
      const page = await bb.sdk.environments.list({ hostId, path, limit: LIST_PAGE_SIZE, offset });
      envs.push(...page);
      if (page.length < LIST_PAGE_SIZE) return envs;
    }
  }
  /**
   * Attaching a path another provider may remove would leave this thread without files, and BB core refuses
   * to launch into a path that another provider's environment in the same project owns. Refuse both up front.
   */
  async function checkAttach(result: PlanResult, projectId: string, hostId: string) {
    if (result.plan.action !== "attach") return result;
    let envs: Awaited<ReturnType<typeof bb.sdk.environments.list>> = [];
    try { envs = await environmentsAt(hostId, result.plan.path); } catch (error) {
      // Fail closed: attaching without knowing whether another provider may delete the path is unsafe.
      throw new Error(`Couldn’t check whether another BB environment manages \`${shortPath(result.plan.path)}\` (${message(error)}). Retry in a moment.`);
    }
    const live = envs.filter(e => e.status !== "destroyed" && e.lifecycle.phase !== "destroyed");
    if (live.some(e => (e.managed || e.workspaceProvisionType === "managed-worktree") && e.environmentProviderId !== PROVIDER_ID)) {
      throw new Error(`\`${shortPath(result.plan.path)}\` belongs to another BB environment that may remove it when its threads close. Choose that environment in the environment picker to share it.`);
    }
    // Core rejects the launch when a same-project environment here has a different provider, managed or not.
    const owner = live.find(e => e.projectId === projectId && e.environmentProviderId !== null && e.environmentProviderId !== PROVIDER_ID);
    if (owner) {
      throw new Error(`\`${shortPath(result.plan.path)}\` is owned by the "${owner.environmentProviderId}" environment provider (environment ${owner.id}). Choose that environment in the environment picker to share it, or archive its threads and delete it (\`bb environment delete ${owner.id}\`) to attach it with Flexible Worktrees.`);
    }
    return live.length
      ? { ...result, warnings: [...result.warnings, "Another BB environment already uses this checkout. To share it, choose that environment in the environment picker instead."] }
      : result;
  }
  async function preflight({ source, pathTemplate }: { source: string; pathTemplate: string }, projectId: string, hostId: string, inputs: Inputs) {
    const result = await host.call("plan", { source, inputs, pathTemplate }, { hostId, timeoutMs: 60_000 });
    return checkAttach(result, projectId, hostId);
  }

  type LocateContext = { host: { id: string }; projectCheckout: { path: string }; inputs: Inputs };
  type LaunchContext = LocateContext & LegacyContext & {
    project: Pick<Project, "id" | "gitRemoteUrl">; pathKey: string; signal: AbortSignal; report: { step(message: string): void; log(message: string): void };
    /** Version 2: BB's branch name, which settles with the thread's title. */
    branchName?(): Promise<string>;
  };
  /**
   * Create a new environment, or restore a destroyed one from the files it left behind. Core gives a restore a
   * fresh pathKey, so the worktree is found by the previous environment's key (`restoreFrom`).
   */
  async function launch(ctx: LaunchContext, restoreFrom?: string) {
    const options = { hostId: ctx.host.id, signal: ctx.signal, timeoutMs: 1_800_000 };
    const restore = restoreFrom !== undefined;
    // Only a new branch left blank uses BB's name, which waits for the thread's title; other targets never ask.
    const suggestedBranch = restore || ctx.inputs.target !== "new" || ctx.inputs.branch ? undefined
      : typeof ctx.branchName === "function" ? await ctx.branchName() : ctx.suggestedBranchName;
    ctx.report.step(restore ? "Resolving retained workspace" : "Resolving workspace");
    const { plan: p, warnings } = await checkAttach(await host.call("plan", {
      source: ctx.projectCheckout.path, inputs: ctx.inputs, pathTemplate: await templateFor(ctx.project),
      pathKey: restoreFrom ?? ctx.pathKey, ...(suggestedBranch ? { suggestedBranch } : {}),
    }, { ...options, timeoutMs: 180_000 }), ctx.project.id, ctx.host.id);
    for (const warning of warnings) ctx.report.log(warning);
    // Version 2 claims attached checkouts through locate() before create, and the worktree's path when create
    // returns it (core then runs the setup script, after provisioning, as before). Version 1 claims here.
    if (ctx.experimental_claimPath && !await ctx.experimental_claimPath(p.path)) {
      return { status: "failed" as const, message: "Another launch reserved this path. Choose a different folder or reuse its environment." };
    }
    ctx.report.step(p.action === "attach" ? "Attaching existing checkout (no Git changes)" : restore ? `Reattaching worktree at ${p.path}` : `Creating worktree at ${p.path}`);
    const result = await host.call("create", { plan: p, inputs: ctx.inputs, pathKey: ctx.pathKey, initSubmodules: (await settings.get()).initSubmodules, ...(restore ? { restoreFrom } : {}) }, options);
    for (const line of result.log) ctx.report.log(line);
    return {
      status: "created" as const, path: result.path, ownsPath: p.action !== "attach",
      ...(p.mergeBaseBranch ? { mergeBaseBranch: p.mergeBaseBranch } : {}),
    };
  }
  /**
   * An attached checkout's path is known before create, so core claims it then and a thread joins the environment
   * already recorded there (BB's version-1 adapter folded such creates into it). Worktrees this plugin creates
   * return null: their paths can depend on launch-time names ({pathKey}, BB's branch name).
   */
  async function locate(ctx: LocateContext) {
    const { inputs } = ctx;
    if (inputs.target === "new" || (inputs.target === "pr" && inputs.checkout === "detached")) return null;
    // Attach plans never read the template; the project (and so its template) isn't part of locate's context.
    const { plan: p } = await host.call("plan", { source: ctx.projectCheckout.path, inputs, pathTemplate: DEFAULT_PATH_TEMPLATE }, { hostId: ctx.host.id, timeoutMs: 60_000 });
    return p.action === "attach" ? { path: p.path, reuse: true } : null;
  }

  const prStatus = registerPrStatus(bb, host);
  bb.rpc.register(rpcContract, {
    ...prStatus.handlers,
    async choices({ projectId, hostId }) {
      const { source, pathTemplate } = await scope(projectId, hostId);
      return { ...await host.call("choices", { source }, { hostId }), pathTemplate };
    },
    async liveBranches({ projectId, hostId }) {
      return host.call("liveBranches", { source: (await scope(projectId, hostId)).source }, { hostId, timeoutMs: 180_000 });
    },
    async pulls({ projectId, hostId }) {
      return host.call("pulls", { source: (await scope(projectId, hostId)).source }, { hostId, timeoutMs: 60_000 });
    },
    async preview({ projectId, hostId, inputs }) {
      try { return { ok: true as const, ...await preflight(await scope(projectId, hostId), projectId, hostId, inputs) }; } catch (error) {
        return { ok: false as const, error: message(error) };
      }
    },
  });
  prStatus.watch();

  bb.experimental_environments.register({
    apiVersion: 2, id: PROVIDER_ID, displayName: "Flexible Worktrees",
    description: "Work on a PR, branch, or new task in its own worktree, or reuse a checkout. Files are always retained.",
    icon: "FolderGit", requires: { gitCheckout: true }, inputs: inputsSchema,
    // Path keys keep BB's default: the thread's ID (version 2's per-environment, version 1's per-thread).
    policy: { retireGraceMs: null },
    locate,
    async validate(ctx) {
      // Same resolution as the picker preview, so predictable conflicts never become failed environments.
      try { await preflight({ source: ctx.projectCheckout.path, pathTemplate: await templateFor(ctx.project) }, ctx.project.id, ctx.host.id, ctx.inputs); } catch (error) {
        return { action: "refuse", message: message(error) };
      }
      return { action: "accept" };
    },
    create: ctx => launch(ctx),
    // Files are always retained, so restoring reattaches them: the receipt's worktree, never a new one. Core clears
    // the previous path on destruction, so attached checkouts re-resolve from their inputs (attaching changes nothing).
    restore: ctx => launch(ctx, ctx.previous.environment.environmentProviderInstanceKey ?? ctx.previous.environment.id),
    async remove() {
      // Intentionally non-destructive, including cancellation and explicit environment deletion.
      // User-chosen directories and branches remain available outside BB.
      return { status: "removed" };
    },
  });
}
