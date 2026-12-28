import { readFileSync } from "node:fs";
import { ConfigValidationError, type RawEnv } from "./schema";

/**
 * Settings that hold secret material and can be supplied as a file instead of an environment variable, by the
 * `<NAME>_FILE` convention used by Docker and Kubernetes secrets. Environment variables are visible to anyone who
 * can read `/proc/<pid>/environ`, `docker inspect` or a crash dump; a mounted file can be given tighter permissions
 * and rotated by whatever writes it. This is also the seam for a secret manager or KMS: a sidecar or CSI driver that
 * decrypts a secret writes it to a file, and PulseHook reads it without any provider SDK inside the gateway.
 */
export const FILE_BACKED_SETTINGS = [
  "DATABASE_URL",
  "REDIS_URL",
  "ADMIN_API_KEY",
  "API_KEYS_JSON",
  "ENCRYPTION_KEY_CURRENT",
  "ENCRYPTION_KEYS_JSON",
  "METRICS_AUTH_TOKEN",
] as const;

/**
 * Returns a copy of `env` where each `<NAME>_FILE` has been replaced by the trimmed contents of the file it names.
 * Setting both `<NAME>` and `<NAME>_FILE` is an error (which one wins would be a guess), as is a missing, unreadable
 * or empty file. The value itself is never echoed in an error.
 */
export function resolveFileSecrets(
  env: RawEnv,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
  names: readonly string[] = FILE_BACKED_SETTINGS,
): RawEnv {
  const out: RawEnv = { ...env };

  for (const name of names) {
    const fileVar = `${name}_FILE`;
    const path = env[fileVar];

    if (path === undefined || path === "") continue;

    if (env[name] !== undefined && env[name] !== "") {
      throw new ConfigValidationError(`Set either ${name} or ${fileVar}, not both`, [
        `${name} and ${fileVar} are both set`,
      ]);
    }

    let contents: string;

    try {
      contents = read(path);
    } catch {
      throw new ConfigValidationError(`${fileVar} cannot be read`, [`${fileVar}: the file "${path}" cannot be read`]);
    }

    // Secret files conventionally end in a newline; nothing else is trimmed.
    const value = contents.replace(/\r?\n$/, "");

    if (value === "") {
      throw new ConfigValidationError(`${fileVar} is empty`, [`${fileVar}: the file "${path}" is empty`]);
    }

    out[name] = value;
    delete out[fileVar];
  }

  return out;
}
