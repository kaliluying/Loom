export { en, type EnglishCatalog } from "./locales/en/index.js";
export { default as enDefault } from "./locales/en/index.js";
export { zhCN } from "./locales/zh-CN/index.js";
export { default as zhCNDefault } from "./locales/zh-CN/index.js";

export * from "./locale-info.js";

import { en, type EnglishCatalog } from "./locales/en/index.js";
import { zhCN } from "./locales/zh-CN/index.js";

import type { AppLocale } from "./locale-info.js";

export const catalogs: Record<AppLocale, EnglishCatalog> = {
  en,
  "zh-CN": zhCN,
};
