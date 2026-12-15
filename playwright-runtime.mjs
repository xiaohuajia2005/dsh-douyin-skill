import { createRequire } from 'node:module';

// 2026-12-15 审计：直接依赖稳定版 playwright-core（package.json 锁定 1.64.1），
// 不再通过 @playwright/mcp / @playwright/cli 的 alpha 传递依赖，也不再用它们的兼容入口。
const require = createRequire(import.meta.url);
export const { chromium } = require('playwright-core');
