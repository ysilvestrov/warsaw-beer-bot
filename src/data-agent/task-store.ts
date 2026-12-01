import { TaskState, type ListTasksRequest, type ListTasksResponse, type Task } from '@a2a-js/sdk';
import { InMemoryTaskStore, resolveUserScope, type ServerCallContext, type TaskStore } from '@a2a-js/sdk/server';

// The SDK's InMemoryTaskStore keeps every task for the life of the process. Refusals are cheap, so
// a caller looping on one would grow it without bound. This store keeps the same contract (tasks
// scoped by tenant and owner, copied on save and on load, `undefined` for an id it does not hold)
// and bounds it two ways: a task in a terminal state lives `ttlMs` from the moment it was first
// saved terminal, and over `maxTasks` the oldest terminal tasks go first, unfinished ones only when
// no terminal task is left. Eviction runs inside save and load: no timer keeps the process busy.

const TERMINAL = new Set<TaskState>([
  TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_REJECTED, TaskState.TASK_STATE_CANCELED,
]);

interface Entry {
  task: Task;
  /** Tenant and owner, as the caller's context named them. */
  scope: string;
  /** When the task was first saved in a terminal state; absent while it is unfinished. */
  terminalAt?: number;
}

// The scope InMemoryTaskStore uses: tenant, then the owner its default resolver names.
const scopeOf = (context: ServerCallContext) => JSON.stringify([context.tenant ?? '', resolveUserScope(context)]);
const keyOf = (context: ServerCallContext, taskId: string) => JSON.stringify([scopeOf(context), taskId]);

export function createBoundedTaskStore(opts: { ttlMs: number; maxTasks: number; now?: () => number }): TaskStore {
  if (!Number.isInteger(opts.maxTasks) || opts.maxTasks < 1) throw new Error('task store: maxTasks must be a positive integer');
  if (!(opts.ttlMs > 0)) throw new Error('task store: ttlMs must be a positive number');
  const now = opts.now ?? Date.now;
  // Insertion order is first-save order: re-setting an existing key keeps its place.
  const entries = new Map<string, Entry>();

  function dropExpired(at: number): void {
    for (const [key, entry] of entries) {
      if (entry.terminalAt !== undefined && at >= entry.terminalAt + opts.ttlMs) entries.delete(key);
    }
  }

  // The oldest terminal entry by when it became terminal (first saved on a tie), else the
  // first-saved unfinished one.
  function victim(): string | undefined {
    let oldestTerminal: { key: string; at: number } | undefined;
    let oldestOpen: string | undefined;
    for (const [key, entry] of entries) {
      if (entry.terminalAt === undefined) {
        oldestOpen ??= key;
      } else if (oldestTerminal === undefined || entry.terminalAt < oldestTerminal.at) {
        oldestTerminal = { key, at: entry.terminalAt };
      }
    }
    return oldestTerminal?.key ?? oldestOpen;
  }

  return {
    async save(task, context) {
      const at = now();
      dropExpired(at);
      const key = keyOf(context, task.id);
      const terminal = task.status !== undefined && TERMINAL.has(task.status.state);
      const terminalAt = terminal ? (entries.get(key)?.terminalAt ?? at) : undefined;
      entries.set(key, { task: structuredClone(task), scope: scopeOf(context), terminalAt });
      while (entries.size > opts.maxTasks) {
        const evict = victim();
        if (evict === undefined) break;
        entries.delete(evict);
      }
    },
    async load(taskId, context) {
      dropExpired(now());
      const entry = entries.get(keyOf(context, taskId));
      return entry ? structuredClone(entry.task) : undefined;
    },
    // Filtering, ordering and page tokens are exactly the SDK's: the caller's live tasks are put
    // into a fresh InMemoryTaskStore and the listing is its own. At most `maxTasks` copies.
    async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
      dropExpired(now());
      const scope = scopeOf(context);
      const view = new InMemoryTaskStore();
      for (const entry of entries.values()) {
        if (entry.scope === scope) await view.save(entry.task, context);
      }
      return view.list(params, context);
    },
  };
}
