/**
 * Runtime-usable string enums. A `const` object and a type share one name, so
 * `EventProcessingStatus.Delivered` is the value and `EventProcessingStatus` is
 * the union type. Every place that needs the full list (DTO validation, Mongoose
 * `enum:`) derives it with `valuesOf` instead of retyping the literals.
 */
export type ValueOf<T> = T[keyof T];

export function valuesOf<T extends Readonly<Record<string, string>>>(enumObject: T): ValueOf<T>[] {
  return Object.values(enumObject) as ValueOf<T>[];
}
