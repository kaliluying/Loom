export function isPythonHostEnabled(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
): boolean {
  if (
    env.PI_DESKTOP_PYTHON_HOST_OPT_OUT === "1" ||
    env.PI_PYTHON_HOST_OPT_OUT === "1" ||
    argv.includes("--disable-python-host")
  ) {
    return false;
  }
  if (platform === "darwin" || platform === "linux") {
    // Default on accepted macOS releases (Ticket 35) and Linux releases (Ticket 36)
    return true;
  }
  return (
    env.PI_DESKTOP_PYTHON_HOST_OPT_IN === "1" ||
    env.PI_PYTHON_HOST_OPT_IN === "1" ||
    argv.includes("--opt-in-python-host")
  );
}
