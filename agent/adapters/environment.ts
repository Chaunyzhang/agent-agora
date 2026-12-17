// Do not give a child the gateway credentials or credentials for other agents.
export function childEnvironment(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const key of ["HOME", "PATH", "USER", "LANG", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}
