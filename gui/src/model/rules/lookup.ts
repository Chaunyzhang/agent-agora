/** 按原因码查表。不在表里的代码返回 undefined，不读原型链上的属性。 */
export function lookup(table: Readonly<Record<string, string>>, code: string | null | undefined): string | undefined {
  return typeof code === "string" && Object.hasOwn(table, code) ? table[code] : undefined;
}
