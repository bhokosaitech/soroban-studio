import type { Workflow } from "@/lib/workflow";
import { saveProject } from "@/lib/api";

/**
 * Projects for people who aren't signed in, kept in this browser's localStorage.
 * They move to the user's account once they sign in. Callers must strip private
 * keys (`extractNodeSecrets`) first, as they do before saving to the server.
 */

const PROJECTS_KEY = "soroban-studio-projects";
const SCHEDULES_KEY = "soroban-studio-schedules";
const LOCAL_PREFIX = "local_";

export interface LocalProject {
  id: string;
  updatedAt: number;
  workflow: Workflow;
}

export const isLocalId = (id: string | null | undefined): id is string => !!id?.startsWith(LOCAL_PREFIX);

/** Sign-in link that returns to the given project in the editor. */
export const loginHref = (projectId: string | null) =>
  `/login?next=${encodeURIComponent(projectId ? `/editor?project=${projectId}` : "/editor")}`;

function readList<T>(key: string): T[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/** Local projects, newest first. */
export const listLocalProjects = () => readList<LocalProject>(PROJECTS_KEY);

export const getLocalProject = (id: string) => listLocalProjects().find((p) => p.id === id);

/** Create or update a local project. Throws if browser storage is full or blocked. */
export function saveLocalProject(workflow: Workflow, id?: string | null): LocalProject {
  const project = { id: id ?? LOCAL_PREFIX + Date.now().toString(36) + Math.random().toString(36).slice(2), updatedAt: Date.now(), workflow };
  const others = listLocalProjects().filter((p) => p.id !== project.id);
  localStorage.setItem(PROJECTS_KEY, JSON.stringify([project, ...others]));
  return project;
}

function removeLocalProject(id: string) {
  localStorage.setItem(PROJECTS_KEY, JSON.stringify(listLocalProjects().filter((p) => p.id !== id)));
}

/**
 * Save to the account when signed in, otherwise to this browser. A local project
 * saved while signed in moves to the account, so the returned id can change.
 */
export async function persistProject(
  workflow: Workflow,
  id: string | null,
  signedIn: boolean
): Promise<{ id: string }> {
  if (!signedIn) return saveLocalProject(workflow, id);
  const saved = await saveProject(workflow, isLocalId(id) ? null : id);
  if (isLocalId(id)) removeLocalProject(id);
  return saved;
}

let syncing: Promise<number> | null = null;

/**
 * Move every local project to the signed-in account and return how many moved.
 * One that fails to upload stays local. Concurrent calls share a single run so
 * nothing is uploaded twice.
 */
export function syncLocalProjects(): Promise<number> {
  syncing ??= (async () => {
    let moved = 0;
    // Oldest first, so the account keeps the same most-recent order.
    for (const p of listLocalProjects().reverse()) {
      try {
        await persistProject(p.workflow, p.id, true);
        moved++;
      } catch {
        /* stays local; retried on the next dashboard visit */
      }
    }
    return moved;
  })().finally(() => {
    syncing = null;
  });
  return syncing;
}

/** Ids of the schedules created in this browser, newest first. */
export const listScheduleIds = () => readList<string>(SCHEDULES_KEY);

export function rememberSchedule(id: string) {
  localStorage.setItem(SCHEDULES_KEY, JSON.stringify([id, ...listScheduleIds()].slice(0, 50)));
}
