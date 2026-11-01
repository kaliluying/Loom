import type { ProjectGroupRecord } from "@pi-desktop/shared";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostProcess } from "./host-process";
import type { PythonHostProcess } from "./python-host-process";
import {
  PythonHostClient,
  type HostProjectGroup,
  type HostProjectMemory,
} from "./python-host-client";

type GroupCall = {
  isAvailable: () => boolean;
  call: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
};

const MIGRATION_ID = "rust-project-groups-v1";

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

function isRustOwnedGroup(group: ProjectGroupRecord): boolean {
  return Boolean(group.remote) || group.legacy || group.primaryPath.startsWith("remote-project:");
}

/** Persist intent before importing, so a crash cannot restore stale Rust authority. */
export async function initializeProjectGroups(
  dataDir: string,
  rust: HostProcess | null,
  pythonHost: Pick<PythonHostProcess, "start">,
  state: { projectGroupHost?: ProjectGroupHost | null },
): Promise<{ imported: number; alreadyComplete: boolean }> {
  const directory = join(dataDir, "python-host");
  const marker = join(directory, "project-groups-owner-v1");
  // Pre-marker development builds may already have committed the import.
  if (existsSync(marker) || existsSync(join(directory, "host.sqlite"))) {
    state.projectGroupHost = new ProjectGroupHost(rust, null);
  }
  const client = await pythonHost.start();
  const route = new ProjectGroupHost(rust, client);
  state.projectGroupHost = route;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(marker, "python-v1\n", { mode: 0o600, flush: true });
  return route.migrateFromRust();
}

/**
 * Routes only the Project Groups capability to Python while leaving Rust as
 * the owner of remote groups and every other desktop capability.
 */
export class ProjectGroupHost implements GroupCall {
  private readonly rustOwnedIds = new Set<string>();
  private readonly rustOwnedPaths = new Set<string>();
  private readonly rust: HostProcess | null;
  private readonly client: PythonHostClient | null;

  constructor(rust: HostProcess | null, python: PythonHostClient | null) {
    this.rust = rust;
    this.client = python;
  }

  private get python(): PythonHostClient {
    if (!this.client) throw new Error("project group host unavailable");
    return this.client;
  }

  isAvailable(): boolean {
    return (this.rust ? this.rust.isAvailable() : true) && this.client?.isAvailable() === true;
  }

  async migrateFromRust(): Promise<{ imported: number; alreadyComplete: boolean }> {
    const rust = this.rust;
    if (!rust) {
      return { imported: 0, alreadyComplete: true };
    }
    const listed = await rust.call<{ groups?: ProjectGroupRecord[] }>(
      "project.groups.list",
      undefined,
      5_000,
    );
    const groups = listed.groups ?? [];
    for (const group of groups) {
      if (isRustOwnedGroup(group)) {
        this.rustOwnedIds.add(group.id);
        for (const root of group.roots) this.rustOwnedPaths.add(root.path);
      }
    }
    const local = groups.filter((group) => !isRustOwnedGroup(group));
    const imports = await Promise.all(
      local.map(async (group) => {
        const [memory, instructions] = await Promise.all([
          rust.call<{ memory?: HostProjectMemory }>("project.group.memory.get", {
            groupId: group.id,
          }),
          rust.call<{ content?: string }>("project.group.instructions.get", {
            groupId: group.id,
          }),
        ]);
        return {
          ...group,
          memory: memory.memory ?? { content: "", entries: [], updatedAt: 0 },
          instructions: instructions.content ?? "",
        };
      }),
    );
    const sessions = await rust.call<{
      sessions?: Array<{ projectPath?: string | null }>;
    }>("session.list", undefined, 5_000);
    const sessionRoots = (sessions.sessions ?? [])
      .map((session) => session.projectPath?.trim())
      .filter((path): path is string => typeof path === "string")
      .filter((path) => !path.startsWith("remote-project:"));
    return this.python.importProjectGroups({
      migrationId: MIGRATION_ID,
      groups: imports,
      sessionRoots,
    });
  }

  private async refreshRustOwnedGroups(): Promise<void> {
    if (!this.rust) {
      this.rustOwnedIds.clear();
      this.rustOwnedPaths.clear();
      return;
    }
    const result = await this.rust.call<{ groups?: ProjectGroupRecord[] }>(
      "project.groups.list",
      undefined,
      5_000,
    );
    this.rustOwnedIds.clear();
    this.rustOwnedPaths.clear();
    for (const group of result.groups ?? []) {
      if (isRustOwnedGroup(group)) {
        this.rustOwnedIds.add(group.id);
        for (const root of group.roots) this.rustOwnedPaths.add(root.path);
      }
    }
  }

  private async rustOwnedGroup(groupId: string): Promise<boolean> {
    if (!this.rust) return false;
    if (this.rustOwnedIds.has(groupId)) return true;
    await this.refreshRustOwnedGroups();
    return this.rustOwnedIds.has(groupId);
  }

  private async syncSessionRoots(): Promise<void> {
    if (!this.rust) return;
    const sessions = await this.rust.call<{
      sessions?: Array<{ projectPath?: string | null }>;
    }>("session.list", undefined, 5_000);
    const sessionRoots = (sessions.sessions ?? [])
      .map((session) => session.projectPath?.trim())
      .filter((path): path is string => typeof path === "string")
      .filter((path) => !path.startsWith("remote-project:"));
    await this.python.syncProjectGroupSessionRoots(sessionRoots);
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (!this.isAvailable()) throw new Error("project group host unavailable");
    const input = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "project.memory.get":
      case "project.memory.set": {
        const path = String(input.path ?? "");
        const { context } = await this.call<{ context: { groupId: string } | null }>(
          "project.group.context", { path },
        );
        if (!context) {
          if (!this.rust) {
            return (method === "project.memory.get"
              ? { memory: { content: "", entries: [], updatedAt: 0 } }
              : { ok: true }) as T;
          }
          return this.rust.call<T>(method, params, timeoutMs);
        }
        if (method === "project.memory.get") {
          return this.call<T>("project.group.memory.get", { groupId: context.groupId });
        }
        const entries = Array.isArray(input.entries)
          ? input.entries
          : typeof input.content === "string" && input.content.trim()
            ? [{ id: "legacy", title: "", content: input.content }]
            : [];
        return this.call<T>("project.group.memory.set", { groupId: context.groupId, entries });
      }
      case "project.groups.list": {
        const local = await this.python.listProjectGroups();
        if (!this.rust) {
          return { groups: local.groups.map(localGroup) } as T;
        }
        const remote = await this.rust.call<{ groups?: ProjectGroupRecord[] }>("project.groups.list", undefined, timeoutMs);
        const rustOwnedGroups = (remote.groups ?? []).filter(isRustOwnedGroup);
        this.rustOwnedIds.clear();
        this.rustOwnedPaths.clear();
        for (const group of rustOwnedGroups) {
          this.rustOwnedIds.add(group.id);
          for (const root of group.roots) this.rustOwnedPaths.add(root.path);
        }
        return { groups: [...local.groups.map(localGroup), ...rustOwnedGroups] } as T;
      }
      case "project.group.create": {
        const result = await this.python.createProjectGroup(
          String(input.name ?? ""),
          Array.isArray(input.folders) ? input.folders.filter((item): item is string => typeof item === "string") : [],
        );
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.update": {
        if (await this.rustOwnedGroup(String(input.groupId ?? ""))) {
          return this.rust!.call<T>(method, params, timeoutMs);
        }
        await this.syncSessionRoots();
        const result = await this.python.updateProjectGroup(
          String(input.groupId ?? ""),
          String(input.name ?? ""),
          Array.isArray(input.folders) ? input.folders.filter((item): item is string => typeof item === "string") : [],
          typeof input.primary === "string" ? input.primary : undefined,
        );
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.rename": {
        if (await this.rustOwnedGroup(String(input.groupId ?? ""))) {
          return this.rust!.call<T>(method, params, timeoutMs);
        }
        const result = await this.python.renameProjectGroup(
          String(input.groupId ?? ""),
          String(input.name ?? ""),
        );
        return { group: localGroup(result.group) } as T;
      }
      case "project.group.memory.get":
        if (await this.rustOwnedGroup(String(input.groupId ?? ""))) {
          return this.rust!.call<T>(method, params, timeoutMs);
        }
        return (await this.python.getProjectGroupMemory(String(input.groupId ?? ""))) as T;
      case "project.group.memory.set":
        if (await this.rustOwnedGroup(String(input.groupId ?? ""))) {
          return this.rust!.call<T>(method, params, timeoutMs);
        }
        return (await this.python.setProjectGroupMemory(
          String(input.groupId ?? ""),
          (input.entries ?? []) as HostProjectMemory["entries"],
        )) as T;
      case "project.group.instructions.get":
        if (await this.rustOwnedGroup(String(input.groupId ?? ""))) {
          return this.rust!.call<T>(method, params, timeoutMs);
        }
        return (await this.python.getProjectGroupInstructions(String(input.groupId ?? ""))) as T;
      case "project.group.instructions.set":
        if (await this.rustOwnedGroup(String(input.groupId ?? ""))) {
          return this.rust!.call<T>(method, params, timeoutMs);
        }
        return (await this.python.setProjectGroupInstructions(
          String(input.groupId ?? ""),
          String(input.content ?? ""),
        )) as T;
      case "project.group.context": {
        const path = String(input.path ?? "");
        if (path.startsWith("remote-project:") || this.rustOwnedPaths.has(path)) {
          return this.rust!.call<T>(method, params, timeoutMs);
        }
        return (await this.python.getProjectGroupContext(path)) as T;
      }
      case "project.group.createRemote":
        if (!this.rust) throw new Error("remote project groups require Rust host");
        return this.rust.call<T>(method, params, timeoutMs);
      default:
        throw new Error(`Project Group Host does not expose ${method}`);
    }
  }
}
