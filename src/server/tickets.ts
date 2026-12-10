import { traitsOf } from '../shared/agents.js';
import type { CreateSessionRequest, Profile, RemoteBranch, SessionInfo, Story, WorktreeListing } from '../shared/types.js';
import { planTicket, type Recipe, type TicketPlan } from '../shared/recipes.js';
import { FETCH_BRANCH_TIMEOUT_MS } from './git.js';

// Starts the work on a ticket in one step: the worktree on its branch, an area in it, and the
// sessions of the recipe there, each Claude one given its prompt once it is ready. Only the
// worktree is undone when a later step fails: the sessions, once started, are the user's.

export class TicketError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export interface TicketDeps {
  recipe: (id: string) => Recipe | null;
  stories: { list(): Story[]; create(input: { name: string; ticket: string; cwd: string }): Story };
  profiles: () => Profile[];
  createSession: (req: CreateSessionRequest) => SessionInfo;
  deliverPrompt: (sessionId: string, prompt: string) => void;
  git: {
    branches(folder: string): Promise<string[]>;
    remoteBranches(folder: string): Promise<RemoteBranch[]>;
    /** Fetches the one branch from the remotes: the remote that has it, or null when none does. Throws when none could be reached. */
    fetchBranch(folder: string, branch: string, o?: { deadline?: number }): Promise<string | null>;
    /** Why a worktree cannot be made in this folder, or null. */
    folderProblem(path: string): string | null;
    createWorktree(repo: string, o: { path: string; branch: string; newBranch: boolean; base?: string; track?: string }): Promise<WorktreeListing>;
    removeWorktree(repo: string, path: string, o: { force: boolean; deleteBranch: boolean }): Promise<unknown>;
  };
  /** Turns a git failure into the message to show, or rethrows what is not one. */
  gitMessage: (e: unknown) => string;
  refreshGit: (repo: string) => Promise<void>;
}

export interface TicketStart {
  plan: TicketPlan;
  story: Story;
  sessions: SessionInfo[];
  /** True when the branch was made for this ticket; false when an existing one was checked out. */
  newBranch: boolean;
  /** The remote branch ("origin/x") the new local branch tracks, when the ticket was started elsewhere and pushed. */
  tracking: string | null;
  /** What did not go as hoped but did not stop the start (the remote could not be reached), or null. */
  warning: string | null;
}

/** The remote branch to track for `branch`: origin's when several remotes have it. */
function remoteOf(found: RemoteBranch[], branch: string): string | null {
  const same = found.filter((b) => b.name === branch);
  return (same.find((b) => b.remote === 'origin') ?? same[0])?.ref ?? null;
}

function firstLine(message: string): string {
  return message.split(/\r?\n/)[0]!.trim();
}

export async function startFromTicket(deps: TicketDeps, recipeId: string, rawTicket: string): Promise<TicketStart> {
  const recipe = deps.recipe(recipeId);
  if (!recipe) throw new TicketError(404, 'No such recipe');
  const plan = planTicket(recipe, rawTicket);
  if ('error' in plan) throw new TicketError(400, plan.error);

  const taken = deps.stories.list().find((s) => s.ticket.toUpperCase() === plan.ticket);
  if (taken) throw new TicketError(409, `There is already an area for ${plan.ticket}: "${taken.name}".`);
  const known = new Set(deps.profiles().map((p) => p.id));
  const missing = plan.sessions.find((s) => !known.has(s.profileId));
  if (missing) throw new TicketError(409, `The recipe starts the launcher "${missing.profileId}", which no longer exists. Edit the recipe.`);

  // A branch that already exists (the ticket was started here before) is checked out as is; one
  // that only a remote has (it was started elsewhere and pushed) is checked out tracking it. For
  // that only this branch is fetched, and (for a new branch) the base, in one short time in all: an
  // unreachable remote must not hold the start for long. A remote that answered is trusted over
  // the refs on disk, which may be of a branch deleted there since. When it cannot be reached, the
  // branches as last fetched are used, and the dialog is told. No fetch when the worktree cannot be made anyway.
  const local = (await deps.git.branches(plan.repo)).includes(plan.branch);
  let tracking: string | null = null;
  let base = plan.base;
  let warning: string | null = null;
  if (!local) {
    let fetched = false;
    if (!deps.git.folderProblem(plan.worktree)) {
      const deadline = Date.now() + FETCH_BRANCH_TIMEOUT_MS;
      try {
        const has = await deps.git.fetchBranch(plan.repo, plan.branch, { deadline });
        fetched = true;
        tracking = has === null ? null : `${has}/${plan.branch}`;
        // A new branch starts from the base as the remote has it now, not from a local one that may be behind.
        if (has === null) {
          const baseRemote = await deps.git.fetchBranch(plan.repo, plan.base, { deadline });
          if (baseRemote !== null) base = `${baseRemote}/${plan.base}`;
        }
      } catch (e) {
        warning = `Could not reach the remote${e instanceof Error && e.message ? ` (${firstLine(e.message)})` : ''}; `;
      }
    }
    // Without an answer (no fetch, or it failed), the branches as last fetched.
    if (!fetched) tracking = remoteOf(await deps.git.remoteBranches(plan.repo), plan.branch);
    if (warning !== null) {
      warning += tracking !== null ? `the branch was checked out from ${tracking}, as last fetched.` : `the branch was created from ${plan.base}.`;
    }
  }
  const newBranch = !local && tracking === null;
  try {
    await deps.git.createWorktree(plan.repo, {
      path: plan.worktree,
      branch: plan.branch,
      newBranch,
      base: newBranch ? base : undefined,
      ...(tracking ? { track: tracking } : {}),
    });
  } catch (e) {
    throw new TicketError(409, deps.gitMessage(e));
  }

  let story: Story;
  try {
    story = deps.stories.create({ name: plan.areaName, ticket: plan.ticket, cwd: plan.worktree });
  } catch (e) {
    // Nothing runs in the new worktree yet: take it away again, with the branch made for it.
    await deps.git.removeWorktree(plan.repo, plan.worktree, { force: false, deleteBranch: !local }).catch(() => undefined);
    throw new TicketError(409, `The area could not be made: ${(e as Error).message}`);
  }

  const sessions = plan.sessions.map((s) => {
    const session = deps.createSession({ profileId: s.profileId, storyId: story.id, cwd: plan.worktree, ...(s.model ? { model: s.model } : {}) });
    if (s.prompt.trim() && traitsOf(session.kind).prompts && session.status !== 'exited') deps.deliverPrompt(session.id, s.prompt);
    return session;
  });
  await deps.refreshGit(plan.repo).catch(() => undefined);
  return { plan, story, sessions, newBranch, tracking, warning };
}
