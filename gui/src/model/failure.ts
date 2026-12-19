// 桌面接口以 Error.message 传回原因码。跨隔离环境传来的错误不一定通过 instanceof 判断，按字段读取。
export function failureCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}
