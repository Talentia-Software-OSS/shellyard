// What kind of program a session runs, and what ShellYard can do with it. Every feature that
// depends on the program asks these traits instead of testing for one program by name, so that
// another AI tool can be supported by giving it traits (and, on the server, an adapter).

export const SESSION_KINDS = ['claude', 'codex', 'agent', 'shell'] as const;

/**
 * claude: Claude Code, which reports what it does to ShellYard.
 * codex: the Codex CLI, followed from its output and told apart by the end of each turn it reports.
 * agent: any other AI tool run in a terminal, followed from its output only.
 * shell: a shell or any other program, always "running".
 */
export type SessionKind = (typeof SESSION_KINDS)[number];

export interface AgentTraits {
  /** How the kind is named where the user picks it. */
  label: string;
  /**
   * Where the status of its sessions comes from. reports: the program says when it works,
   * finishes or asks for something. output: inferred from the terminal, working while the
   * program writes and possibly waiting once it goes quiet. none: always "running".
   */
  status: 'reports' | 'output' | 'none';
  /** ShellYard can type a prompt into it when it is ready for one (tickets, recipes, schedules). */
  prompts: boolean;
  /** Its conversations are saved and can be continued by a new process. */
  conversations: boolean;
  /** A model can be chosen when a session starts. */
  models: boolean;
  /** The models of the settings' list (Claude Code's aliases) are offered for it; otherwise a model is typed in. */
  listedModels: boolean;
  /**
   * The terminal sends it keys a plain terminal does not: Shift+Enter as a new line, and the
   * image-paste key when a picture is pasted. Other programs would read them as other keys.
   */
  richInput: boolean;
}

export const AGENT_TRAITS: Readonly<Record<SessionKind, AgentTraits>> = {
  claude: { label: 'Claude Code', status: 'reports', prompts: true, conversations: true, models: true, listedModels: true, richInput: true },
  // No signal says when it is ready for a prompt, so ShellYard does not type one into it.
  codex: { label: 'Codex CLI', status: 'output', prompts: false, conversations: true, models: true, listedModels: false, richInput: false },
  agent: { label: 'AI tool (any other)', status: 'output', prompts: false, conversations: false, models: false, listedModels: false, richInput: false },
  shell: { label: 'Shell or other program', status: 'none', prompts: false, conversations: false, models: false, listedModels: false, richInput: false },
};

export function traitsOf(kind: SessionKind): AgentTraits {
  return AGENT_TRAITS[kind];
}

export function isSessionKind(v: unknown): v is SessionKind {
  return typeof v === 'string' && (SESSION_KINDS as readonly string[]).includes(v);
}

/**
 * The known kind a value names, ignoring case and surrounding spaces ("Shell" is a shell), as
 * people write it by hand in config.json or send it to the API; undefined for anything else.
 */
export function parseKind(v: unknown): SessionKind | undefined {
  if (typeof v !== 'string') return undefined;
  const k = v.trim().toLowerCase();
  return isSessionKind(k) ? k : undefined;
}

/**
 * The kind of a session or launcher read from a saved file. A kind this version does not know
 * (written by a newer one, for a tool it supports) is an AI tool all the same: it is followed
 * from its output rather than taken for a shell. A missing kind is a shell, as it always was.
 */
export function kindFromSaved(v: unknown): SessionKind {
  const known = parseKind(v);
  if (known) return known;
  return typeof v === 'string' && v.trim() ? 'agent' : 'shell';
}

/** Whether ShellYard follows what sessions of this kind are doing (and so may call for the user). */
export function followsStatus(kind: SessionKind): boolean {
  return traitsOf(kind).status !== 'none';
}

/** The order kinds are offered in where the user picks one. */
export const KIND_ORDER: readonly SessionKind[] = ['shell', 'claude', 'codex', 'agent'];

/**
 * Whether "Mark as seen" applies to a session: one that finished, or (for a tool followed from
 * its output, which never reports a finish) one that is possibly waiting.
 */
export function canMarkSeen(s: { kind: SessionKind; status: string; reason: string | null }): boolean {
  if (s.status !== 'attention') return false;
  return s.reason === 'finished' || (s.reason === 'maybe-waiting' && traitsOf(s.kind).status === 'output');
}
