/** URL handles for organizations, projects and environments: lower-case ASCII, digits and single dashes. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export function isValidSlug(value: string): boolean {
  return SLUG_PATTERN.test(value) && !value.includes("--");
}

/** Derives a slug from a display name; empty results fall back to `fallback`. */
export function slugify(name: string, fallback = "org"): string {
  const base = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");

  return base.length > 0 ? base : fallback;
}
