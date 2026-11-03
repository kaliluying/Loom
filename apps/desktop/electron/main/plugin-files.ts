const failure = (code: string, message: string) => Object.assign(new Error(message), { code });

export function assertLocalPluginRoot(root: string | null): void {
  if (root?.startsWith("remote-project:")) {
    throw failure("UNSUPPORTED", "This file operation does not support remote workspaces");
  }
}
