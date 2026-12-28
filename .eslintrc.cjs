/**
 * Shared lint rules. Beyond the usual TypeScript hygiene, two rules encode
 * security requirements as static checks (spec §25 "automated static checks
 * to prevent accidental secret logging"):
 *   - logger calls may not pass object properties whose names denote secrets
 *     or raw payloads;
 *   - console.* is banned in runtime code (it bypasses pino's redaction).
 */
const SECRET_KEYS =
  "^(secret|signingSecret|password|passwordHash|apiKey|adminApiKey|token|accessToken|sessionToken|invitationToken|keyHash|authorization|rawBody|plaintext|payload|encryptionKey|currentKey|headersPlaintext|responseBody)$";

const SECRET_LOG_RULE = {
  selector: `CallExpression[callee.property.name=/^(trace|debug|info|warn|error|fatal)$/] > ObjectExpression > Property[key.name=/${SECRET_KEYS}/]`,
  message: "Do not log secrets or raw payloads (spec §22.1). Log identifiers, sizes, or hashes instead.",
};

// Magic values: statuses and units come from @pulsehook/core (HttpStatusCode, MS_PER_*, the domain enums).
const NAMED_CONSTANT_RULES = [
  {
    selector: "CallExpression[callee.name='HttpCode'] > Literal[raw=/^[0-9]{3}$/]",
    message: "Use HttpStatusCode from @pulsehook/core instead of a bare status number.",
  },
  {
    selector: "CallExpression[callee.property.name='status'] > Literal[raw=/^[0-9]{3}$/]",
    message: "Use HttpStatusCode from @pulsehook/core instead of a bare status number.",
  },
  {
    selector: "BinaryExpression[left.property.name=/^(status|statusCode|httpStatus)$/] > Literal[raw=/^[0-9]{3}$/]",
    message: "Use HttpStatusCode from @pulsehook/core instead of a bare status number.",
  },
  {
    selector: "BinaryExpression[operator=/^[*\\/]$/] > Literal[value=1000]",
    message: "Use MS_PER_SECOND from @pulsehook/core instead of 1000.",
  },
  {
    selector: "Literal[value=/^(86400000|3600000)$/], Literal[raw=/^(86_400_000|3_600_000|60_000)$/]",
    message: "Use MS_PER_DAY / MS_PER_HOUR / MS_PER_MINUTE from @pulsehook/core.",
  },
  {
    selector:
      "BinaryExpression[operator=/^[!=]==$/] > Literal[value=/^(received|queued|delivering|delivered|dead_lettered|retryable_failure|permanent_failure|ssrf_blocked|half_open|past_due|trialing|canceled|dlq-replay)$/], SwitchCase > Literal[value=/^(received|queued|delivering|delivered|dead_lettered|retryable_failure|permanent_failure|ssrf_blocked|half_open|past_due|trialing|canceled|dlq-replay)$/]",
    message: "Use the enum from @pulsehook/core (EventProcessingStatus, DeliveryOutcome, CircuitBreakerState, ...).",
  },
  {
    selector: "Property[key.name='action'] > Literal[value=/^[a-z_]+\\.[a-z_]+$/]",
    message: "Use AuditAction from @pulsehook/core instead of a literal audit action name.",
  },
  {
    selector:
      "PropertyDefinition[key.name='code'] > Literal[value=/^[A-Z][A-Z_]+$/], Property[key.name='code'] > Literal[value=/^[A-Z][A-Z_]+$/]",
    message: "Use ErrorCode from @pulsehook/core instead of a literal error code.",
  },
  {
    selector:
      "Literal[value=/^(content-type|content-length|x-request-id|idempotency-key|authorization|retry-after|user-agent|x-api-key|x-pulsehook-[a-z-]+)$/]",
    message: "Use HttpHeader from @pulsehook/core instead of a literal header name.",
  },
  {
    selector:
      "Literal[value=/^pulsehook:(circuit|concurrency|idempotency|mfa|oidc|policy|quota|ratelimit|session|sse-ticket|control|realtime)/]",
    message: "Use RedisNamespace / RedisChannel from @pulsehook/queue instead of a literal Redis key prefix.",
  },
];

// The dashboard is a separate deployable: it mirrors the API's wire values in lib/constants.ts.
const DASHBOARD_CONSTANT_RULES = [
  {
    selector:
      "BinaryExpression[operator=/^[!=]==$/] > Literal[value=/^(received|queued|delivering|delivered|dead_lettered|retryable_failure|permanent_failure|ssrf_blocked|half_open|past_due|trialing)$/], SwitchCase > Literal[value=/^(received|queued|delivering|delivered|dead_lettered|retryable_failure|permanent_failure|ssrf_blocked|half_open|past_due|trialing)$/]",
    message: "Use the constants from @/lib/constants (EventStatus, DeliveryOutcome, CircuitBreakerState, ...).",
  },
];

module.exports = {
  root: true,
  parser: "@typescript-eslint/parser",
  parserOptions: { ecmaVersion: 2022, sourceType: "module" },
  plugins: ["@typescript-eslint", "import", "@stylistic"],
  extends: ["eslint:recommended", "plugin:@typescript-eslint/recommended", "prettier"],
  env: { node: true, es2022: true },
  ignorePatterns: [
    "dist",
    "node_modules",
    "generated",
    ".next",
    "*.config.ts",
    "*.config.js",
    "*.config.mjs",
    "binding.js",
    "binding.d.ts",
    "scripts/*.cjs",
  ],
  rules: {
    // Readability: blank lines separate steps. Prettier keeps single blank
    // lines but never adds them, so these (autofixable) rules do.
    "@stylistic/padding-line-between-statements": [
      "error",
      // Blank line before control flow and exports.
      {
        blankLine: "always",
        prev: "*",
        next: ["return", "throw", "try", "if", "for", "while", "switch", "class", "export"],
      },
      // Blank line after a run of variable declarations; consecutive ones stay together.
      { blankLine: "always", prev: ["const", "let", "var"], next: "*" },
      { blankLine: "any", prev: ["const", "let", "var"], next: ["const", "let", "var"] },
      // Blank line after directives and after the import block.
      { blankLine: "always", prev: "directive", next: "*" },
      { blankLine: "any", prev: "directive", next: "directive" },
      { blankLine: "always", prev: "import", next: "*" },
      { blankLine: "any", prev: "import", next: "import" },
      // Multi-line blocks and function declarations stand apart from their neighbours.
      { blankLine: "always", prev: "*", next: ["multiline-block-like", "function"] },
      { blankLine: "always", prev: ["multiline-block-like", "function"], next: "*" },
      // Multi-line declarations and calls stand apart too (they override the "any" above).
      { blankLine: "always", prev: "*", next: ["multiline-const", "multiline-let", "multiline-expression"] },
      { blankLine: "always", prev: ["multiline-const", "multiline-let", "multiline-expression"], next: "*" },
      // Whatever follows a control-flow statement, even a one-line `if (x) break;`, starts a new paragraph.
      { blankLine: "always", prev: ["if", "for", "while", "do", "switch", "try"], next: "*" },
    ],
    // Class members are separated, except runs of single-line fields.
    "@stylistic/lines-between-class-members": ["error", "always", { exceptAfterSingleLine: true }],
    "no-console": "error",
    "@typescript-eslint/no-explicit-any": "error",
    "@typescript-eslint/no-unused-vars": [
      "error",
      { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" },
    ],
    "@typescript-eslint/consistent-type-imports": [
      "error",
      { fixStyle: "inline-type-imports", disallowTypeAnnotations: false },
    ],
    "import/no-duplicates": "error",
    "no-restricted-syntax": ["error", SECRET_LOG_RULE],
    // The dependency points one way (ADR-026, ADR-027): an extension imports the gateway through its declared
    // entries, never the reverse. Nothing here may name an extension's packages, even where one is installed beside it.
    "no-restricted-imports": [
      "error",
      {
        patterns: [
          {
            group: ["@pulsehook-cloud", "@pulsehook-cloud/*"],
            message: "The gateway never imports an extension; add a seam in @pulsehook/core instead (ADR-027).",
          },
        ],
      },
    ],
  },
  overrides: [
    {
      // Gateway sources share one vocabulary of statuses and units (packages/core).
      files: [
        "apps/api/src/**/*.ts",
        "apps/worker/src/**/*.ts",
        "packages/{core,queue,platform,storage,security,config}/src/**/*.ts",
      ],
      rules: { "no-restricted-syntax": ["error", SECRET_LOG_RULE, ...NAMED_CONSTANT_RULES] },
    },
    {
      files: ["apps/dashboard/{app,lib,components}/**/*.{ts,tsx}"],
      rules: { "no-restricted-syntax": ["error", ...DASHBOARD_CONSTANT_RULES] },
    },
    {
      // The registries themselves hold the literals.
      files: [
        "packages/queue/src/redis-keys.ts",
        "packages/core/src/http-headers.ts",
        "packages/storage/src/contract/**/*.ts",
      ],
      rules: { "no-restricted-syntax": "off" },
    },
    {
      files: ["**/*.test.ts", "**/test/**/*.ts", "packages/testing/**/*.ts"],
      rules: {
        "@typescript-eslint/no-explicit-any": "off",
        "@typescript-eslint/no-non-null-assertion": "off",
        "no-restricted-syntax": "off",
      },
    },
    {
      // Nest's DI resolves constructor parameters from emitted decorator
      // metadata, which requires value (not type-only) imports of injected classes.
      files: ["apps/api/src/**/*.ts"],
      rules: { "@typescript-eslint/consistent-type-imports": "off" },
    },
  ],
};
