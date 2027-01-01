import type { FileChange } from './model.ts';

const SENSITIVE =
  /(^|\/)(__tests__|tests?|spec|e2e)\/|[._-](test|spec)\.[^/]+$|(^|\/)(test_[^/]+\.py|conftest\.py|package\.json|Makefile|jest\.config[^/]*|vitest\.config[^/]*|pytest\.ini|tox\.ini|pom\.xml|build\.gradle(\.kts)?)$|Tests?\.(java|kt|cs)$/;

/** 被改动或删除的已有测试和验证脚本。只按文件名判断，不能保证找全 */
export const touchedChecks = (files: FileChange[]) =>
  files.filter((f) => f.kind !== 'added' && SENSITIVE.test(f.path)).map((f) => f.path);
