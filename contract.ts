import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { statusContract, statusRowSchema } from "./status";
import { choicesSchema, inputsSchema, liveBranchesSchema, planResultSchema, planSchema, previewSchema, pullsSchema, templateSchema } from "./inputs";
export { inputsSchema, planSchema, type Inputs, type Plan } from "./inputs";

const source = z.object({ source: z.string() });
export const hostContract = defineRpcContract({
  choices: { input: source, output: choicesSchema.omit({ pathTemplate: true }) },
  liveBranches: { input: source, output: liveBranchesSchema },
  pulls: { input: source, output: pullsSchema },
  plan: {
    input: z.object({ source: z.string(), inputs: inputsSchema, pathTemplate: templateSchema, pathKey: z.string().optional(), suggestedBranch: z.string().optional() }),
    output: planResultSchema,
  },
  // The checkout an attach target resolves to, for core's locate(); null when launching creates a worktree.
  locate: { input: z.object({ source: z.string(), inputs: inputsSchema }), output: z.object({ path: z.string().nullable() }) },
  create: {
    // `restoreFrom` is a destroyed environment's pathKey: reattach the worktree it left behind, never create one.
    input: z.object({ plan: planSchema, inputs: inputsSchema, pathKey: z.string(), initSubmodules: z.boolean(), restoreFrom: z.string().optional() }),
    output: z.object({ path: z.string(), log: z.array(z.string()) }),
  },
  // Read-only: never fetches or writes refs. `pr` is the environment's PR target, used while HEAD is detached.
  prStatus: {
    input: z.object({ path: z.string(), pr: z.object({ number: z.number().int().positive(), remote: z.string().optional() }).optional() }),
    output: statusRowSchema,
    experimental_retryable: true,
  },
});
const target = z.object({ projectId: z.string(), hostId: z.string() }).strict();
export const rpcContract = defineRpcContract({
  choices: { input: target, output: choicesSchema },
  liveBranches: { input: target, output: liveBranchesSchema },
  pulls: { input: target, output: pullsSchema },
  preview: { input: target.extend({ inputs: inputsSchema }), output: previewSchema },
  ...statusContract,
});
