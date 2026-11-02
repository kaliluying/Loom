import type { ProjectGroupRecord } from "@pi-desktop/shared";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PythonHostProcess } from "./python-host-process";
import { PythonHostClient, type HostProjectGroup, type HostProjectMemory } from "./python-host-client";

type GroupCall = {
  isAvailable: () => boolean;
  call: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
};

function localGroup(group: HostProjectGroup): ProjectGroupRecord {
  return {
    id: group.id,
    name: group.name,
    primaryPath: group.primaryPath,
    roots: group.roots,
    createdAt: group.createdAtMs,
    updatedAt: group.updatedAtMs,
    pinned: group.pinned,
    lastOpenedAt: group.lastOpenedAtMs,
    legacy: group.legacy,
    detachedPaths: group.detachedPaths,
  };
}

/** Persist ownership before startup completes so a restart cannot reintroduce a legacy host. */
export async function initializeProjectGroups(
  dataDir: string,
  pythonHost: Pick<PythonHostProcess, "start">,
  state: { projectGroupHost?: ProjectGroupHost | null },
): Promise<{ imported: number; alreadyComplete: boolean }> {
  const directory = join(dataDir, "python-host");
  const marker = join(directory, "project-groups-owner-v1");
  const client = await pythonHost.start();
  const route = new ProjectGroupHost(client);
  state.projectGroupHost = route;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!existsSync(marker)) writeFileSync(marker, "python-v1\n", { mode: 0o600, flush: true });
  return { imported: 0, alreadyComplete: true };
}

/** Local project-group state is owned exclusively by Python Host. */
export class ProjectGroupHost implements GroupCall {
  private readonly client: PythonHostClient | null;

  constructor(client: PythonHostClient | null) {
    this.client = client;
  }

  private get python(): PythonHostClient {
    if (!this.client) throw new Error("project group host unavailable");
    return this.client;
  }

  isAvailable(): boolean {
    return this.client?.isAvailable() === true;
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (!this.isAvailable()) throw new Error("project group host unavailable");
    const input = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "project.groups.list": {
        const local = await this.python.listProjectGroups();
        return { groups: local.groups.map(localGroup) } as T;
      }
      case "project.group.create": {
        const result = await this.python.createProjectGroup(
          String(input.name ?? ""),
          Array.isArray(input.folders) ? input.folders.filter((item): item is string => typeof item === "string") : [],
        );
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.update": {
        const result = await this.python.updateProjectGroup(
          String(input.groupId ?? ""),
          String(input.name ?? ""),
          Array.isArray(input.folders) ? input.folders.filter((item): item is string => typeof item === "string") : [],
          typeof input.primary === "string" ? input.primary : undefined,
        );
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.rename": {
        const result = await this.python.renameProjectGroup(String(input.groupId ?? ""), String(input.name ?? ""));
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.memory.get":
        return this.python.getProjectGroupMemory(String(input.groupId ?? "")) as Promise<T>;
      case "project.group.memory.set":
        return this.python.setProjectGroupMemory(
          String(input.groupId ?? ""),
          (input.entries ?? []) as HostProjectMemory["entries"],
        ) as Promise<T>;
      case "project.group.instructions.get":
        return this.python.getProjectGroupInstructions(String(input.groupId ?? "")) as Promise<T>;
      case "project.group.instructions.set":
        return this.python.setProjectGroupInstructions(
          String(input.groupId ?? ""), String(input.content ?? ""),
        ) as Promise<T>;
      case "project.group.context":
        return this.python.getProjectGroupContext(String(input.path ?? "")) as Promise<T>;
      case "project.memory.get":
        return this.call<T>("project.group.context", { path: input.path }).then(async (context) => {
          const groupId = (context as { context?: { groupId?: string } | null }).context?.groupId;
          return groupId ? this.call<T>("project.group.memory.get", { groupId }) : ({ memory: { content: "", entries: [], updatedAt: 0 } } as T);
        });
      case "project.memory.set": {
        const context = await this.call<{ context?: { groupId?: string } | null }>("project.group.context", { path: input.path }, timeoutMs);
        const groupId = context.context?.groupId;
        if (!groupId) return { ok: true } as T;
        const entries = Array.isArray(input.entries) ? input.entries : typeof input.content === "string" && input.content.trim() ? [{ id: "legacy", title: "", content: input.content }] : [];
        return this.call<T>("project.group.memory.set", { groupId, entries }, timeoutMs);
      }
      case "project.group.createRemote":
        throw new Error("remote project groups are not supported by the local Python Host");
      default:
        throw new Error(`Project Group Host does not expose ${method}`);
    }
  }
}
