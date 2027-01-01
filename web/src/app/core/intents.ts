/** 首页的四个入口：说清想做什么，该交给谁由群匠选 */
export const INTENTS = ['learn', 'fix', 'feature', 'dig'] as const;
export type Intent = (typeof INTENTS)[number];

/** 只看代码、不改代码的两种 */
export const readOnly = (x: Intent | null) => x === 'learn' || x === 'dig';
