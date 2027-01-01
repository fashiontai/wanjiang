/** 可以直接展示给使用者的错误 */
export class UserError extends Error {}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
