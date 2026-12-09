import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "eslint.config.js"]
  },
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    // Browser assets of the dashboard are plain ES modules without type information.
    files: ["src/dashboard/web/**/*.js"],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      sourceType: "module",
      globals: Object.fromEntries([
        "window", "document", "location", "history", "localStorage", "navigator", "console",
        "fetch", "URL", "URLSearchParams", "Node", "HTMLElement", "Event", "HashChangeEvent",
        "KeyboardEvent", "ResizeObserver", "IntersectionObserver", "matchMedia", "getComputedStyle",
        "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout",
        "setInterval", "clearInterval", "performance", "Intl", "AbortController", "Blob",
        "devicePixelRatio", "Path2D", "DOMParser", "CustomEvent", "MouseEvent", "MutationObserver"
      ].map((name) => [name, "readonly"]))
    }
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-explicit-any": "error"
    }
  }
);
