import type { ProjectGroupRecord } from "@loom/shared";
import type { LocalHostProcess } from "./local-host-process";
import type { LocalHostClient, HostProjectGroup, HostProjectMemory } from "./local-host-client";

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

export async function initializeProjectGroups(
  localHost: Pick<LocalHostProcess, "start">,
  state: { projectGroupHost?: ProjectGroupHost | null },
): Promise<void> {
  const client = await localHost.start();
  state.projectGroupHost = new ProjectGroupHost(client);
}

/** Local project-group state is owned exclusively by Local Host. */
export class ProjectGroupHost implements GroupCall {
  private readonly client: LocalHostClient | null;

  constructor(client: LocalHostClient | null) {
    this.client = client;
  }

  private get localHost(): LocalHostClient {
    if (!this.client) throw new Error("project group host unavailable");
    return this.client;
  }

  isAvailable(): boolean {
    return this.client?.isAvailable() === true;
  }

  private async syncSessionRoots(): Promise<void> {
    const { sessions } = await this.localHost.listSessions({ includeArchived: true });
    const roots = [
      ...new Set(
        sessions
          .map((session) => session.projectRoot.trim())
          .filter((path) => path.length > 0 && !path.startsWith("remote-project:")),
      ),
    ];
    await this.localHost.syncProjectGroupSessionRoots(roots);
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (!this.isAvailable()) throw new Error("project group host unavailable");
    const input = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "project.groups.list": {
        const local = await this.localHost.listProjectGroups();
        return { groups: local.groups.map(localGroup) } as T;
      }
      case "project.group.create": {
        const result = await this.localHost.createProjectGroup(
          String(input.name ?? ""),
          Array.isArray(input.folders) ? input.folders.filter((item): item is string => typeof item === "string") : [],
        );
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.update": {
        await this.syncSessionRoots();
        const result = await this.localHost.updateProjectGroup(
          String(input.groupId ?? ""),
          String(input.name ?? ""),
          Array.isArray(input.folders) ? input.folders.filter((item): item is string => typeof item === "string") : [],
          typeof input.primary === "string" ? input.primary : undefined,
        );
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.rename": {
        const result = await this.localHost.renameProjectGroup(String(input.groupId ?? ""), String(input.name ?? ""));
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.memory.get":
        return this.localHost.getProjectGroupMemory(String(input.groupId ?? "")) as Promise<T>;
      case "project.group.memory.set":
        return this.localHost.setProjectGroupMemory(
          String(input.groupId ?? ""),
          (input.entries ?? []) as HostProjectMemory["entries"],
        ) as Promise<T>;
      case "project.group.instructions.get":
        return this.localHost.getProjectGroupInstructions(String(input.groupId ?? "")) as Promise<T>;
      case "project.group.instructions.set":
        return this.localHost.setProjectGroupInstructions(
          String(input.groupId ?? ""), String(input.content ?? ""),
        ) as Promise<T>;
      case "project.group.context":
        return this.localHost.getProjectGroupContext(String(input.path ?? "")) as Promise<T>;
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
      default:
        throw new Error(`Project Group Host does not expose ${method}`);
    }
  }
}
