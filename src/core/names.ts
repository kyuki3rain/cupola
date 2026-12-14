import { epicPath, type Paths } from "../config.js";

/**
 * Names that are conventions inside the skills (AGENTS.md): branches,
 * worktrees, resources, ids. In one place so that none is spelled twice.
 */

/** The branch of an epic's document, which G1 merges. */
export const epicBranch = (work: string) => `epic/${work}`;

/** The branch of a spec's work, which its G2 merges. */
export const specBranch = (work: string, spec: string) => `spec/${work}/${spec}`;

/** Where an epic's document is, relative to the repository's root. */
export const epicDocPath = (paths: Paths, work: string) => epicPath(paths, work);

/** The folder of a spec's own documents (its design note), next to the epic's. */
export const specDir = (paths: Paths, work: string, spec: string) =>
  `${paths.epics}/${work}/${spec}`;

/** The exclusive right to run the epic's own steps (opening G3, taking in the default branch). */
export const epicRunResource = (work: string) => `run:${work}`;

/** The exclusive right to run a spec. */
export const runResource = (work: string, spec: string) => `run:${work}/${spec}`;

/** The branch of a catalog's work, which its G2 merges. */
export const catalogBranch = (work: string) => `catalog/${work}`;

/**
 * A request for a component's catalog, as an earlier version made one to lock it while a work ran.
 * Nothing requests one now (the catalog is not locked); one left in a log is still freed.
 */
export const catalogResource = (component: string) => `catalog:${component}`;
export const isCatalogResource = (resource: string) => resource.startsWith("catalog:");

/** The worktree directories, under `<repository>.worktrees/`. */
export const epicWorktreeName = (work: string) => `epic-${work}`;
export const specWorktreeName = (work: string, spec: string) => `${work}--${spec}`;
export const catalogWorktreeName = (work: string) => `catalog-${work}`;
