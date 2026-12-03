export interface Info { version: number; epoch: string; paired: boolean; push_key: string | null }
export interface SessionSummary { id: string; title: string; project: string | null; provider: string; harness?: string; status: string; parent: string | null }
export interface Entry { index: number; kind: string; tool_kind?: string | null; text: string; title: string | null; status: string | null; has_more: boolean }
export interface Question { id: string; title: string; multi_select: boolean; takes_text: boolean; options: { id: string; name: string; description?: string; kind: string }[] }
export interface Model { id: string; name: string; provider: string; refusal: string | null }
export interface Controls {
  generation: string; revision: string; working: boolean; waiting: boolean; loading: boolean; error: string | null; idle: boolean;
  inline_visuals?: boolean;
  turn: number; background_work: boolean; question: Question | null; permission: string | null; permissions: string[];
  permission_pending: boolean; options_pending: boolean; model: string | null; models: Model[]; effort: string | null; efforts: [string, string][];
  context: [number, number] | null; cache: string | null; compaction: string; compact_supported: boolean; queue_held: boolean; queued: string[];
  continue_refusal: string | null; plan: { text: string; status: string }[];
}
export interface Session {
  epoch: string; id: string; title: string; cwd: string; branch: string | null; controls: Controls;
  page: { entries: Entry[]; before: number; total: number }; auto_compact: boolean | null; auto_compact_effective: boolean;
  precompute_compact: boolean | null; git_available: boolean; git_busy: boolean;
  links: { id: string; title: string }[]; children: SessionSummary[]; outline: { row: number; preview: string; turn: number }[];
}
export type Command =
  | { kind: 'send'; text: string; follow_up: 'queue' | 'steer' }
  | { kind: 'interrupt' | 'resume_queue' | 'continue_fresh' | 'commit_push' | 'pull' }
  | { kind: 'answer'; question_id: string; options: string[]; text: string | null; decline: boolean }
  | { kind: 'permission'; permission: string }
  | { kind: 'model'; model: string; effort: string | null }
  | { kind: 'worktree'; target: string; create: boolean }
  | { kind: 'confirm'; operation: string; accept: boolean }
  | { kind: 'auto_compact'; enabled: boolean | null }
  | { kind: 'precompute_compact'; enabled: boolean }
export interface Mutation { id: string; epoch: string; session_id: string; generation: string; command: Command }
export interface Operation { id: string; state: 'running' | 'needs_confirmation' | 'completed' | 'failed'; message: string | null }
export interface Worktree { target: string; name: string | null; branch: string | null; current: boolean }
