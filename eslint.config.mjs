// Correctness rules apply everywhere. Size limits apply to the code that ships.
const SIZE_LIMIT = { file: 500, function: 80 };

// Files that predate the size limits, with their current sizes as ceilings: a listed file may only
// shrink, and an unlisted one must meet SIZE_LIMIT. Lower a number when a file shrinks and delete
// the entry once it fits. `function` is the longest function in the file.
const OVERSIZED = {
  'bridge-ui/operations.js': { file: 1066, function: 122 },
  'bridge-ui/wayfarer-map.js': { file: 1203 },
  'src/bridge/cockpit-model-agents.cjs': { function: 104 },
  'src/bridge/compaction.cjs': { function: 90 },
  'src/chat/cockpit-context-compiler.cjs': { file: 784, function: 199 },
  'src/chat/cockpit-memory.cjs': { file: 625, function: 311 },
  'src/chat/cockpit-native-history.cjs': { file: 698, function: 268 },
  'src/chat/cockpit-policy.cjs': { function: 144 },
  'src/chat/cockpit-relay.cjs': { function: 119 },
  'src/telemetry/resource-worker.cjs': { file: 1368, function: 123 },
  'src/workers/cockpit-agy-worker.cjs': { file: 617, function: 386 },
  'src/workers/cockpit-claude-review.cjs': { file: 1215, function: 140 },
  'src/workers/cockpit-dsh.cjs': { file: 518, function: 331 },
  'src/workers/cockpit-plan-mcp.cjs': { file: 676, function: 108 },
  'src/workers/cockpit-plan-workers.cjs': { file: 1196, function: 300 },
  'src/workspace/cockpit-artifact-inspector.cjs': { function: 160 },
  'src/workspace/cockpit-artifacts.cjs': { file: 926, function: 160 },
  'src/workspace/cockpit-git-context.cjs': { function: 130 },
  'src/workspace/cockpit-topology.cjs': { file: 967, function: 509 },
  'src/workspace/cockpit-workmap.cjs': { function: 139 },
  'src/workspace/cockpit-workspace-inventory.cjs': { function: 106 },
  'src/workspace/cockpit-worktree-inspector.cjs': { file: 1191, function: 133 },
  'tools/adopt-legacy-state.cjs': { function: 111 },
};

const NODE_GLOBALS = ['AbortController', 'AbortSignal', 'Buffer', 'TextDecoder', 'TextEncoder', 'URL',
  'URLSearchParams', 'clearImmediate', 'clearInterval', 'clearTimeout', 'console', 'fetch', 'performance',
  'process', 'queueMicrotask', 'setImmediate', 'setInterval', 'setTimeout', 'structuredClone'];
const COMMONJS_GLOBALS = ['__dirname', '__filename', 'exports', 'module', 'require'];
// For bridge-ui, and for the Playwright callbacks that are written in a test but run in the page.
const BROWSER_GLOBALS = ['CustomEvent', 'DOMParser', 'Event', 'KeyboardEvent', 'MutationObserver', 'Node',
  'document', 'getComputedStyle', 'innerHeight', 'innerWidth', 'localStorage', 'navigator', 'requestAnimationFrame', 'window'];
const SCRIPT_HOST_GLOBALS = ['ActiveXObject', 'WScript'];
const readonly = names => Object.fromEntries(names.map(name => [name, 'readonly']));

const sizeRules = limit => ({
  'max-lines': ['error', limit.file ?? SIZE_LIMIT.file],
  'max-lines-per-function': ['error', limit.function ?? SIZE_LIMIT.function],
});

export default [
  // bridge-ui/wayfarer.js is generated: its modules in bridge-ui/src/ are linted instead, and
  // tests/console-bundle.test.cjs proves that it matches them.
  { ignores: ['.verification/', '.local/', 'dist/', 'bridge-ui/wayfarer.js'] },
  {
    files: ['**/*.{js,cjs,mjs}'],
    languageOptions: { ecmaVersion: 2025, globals: readonly(NODE_GLOBALS) },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  },
  {
    files: ['**/*.{js,cjs}'],
    ignores: ['bridge-ui/src/**'],
    languageOptions: { sourceType: 'commonjs', globals: readonly(COMMONJS_GLOBALS) },
  },
  {
    files: ['bridge-ui/src/**/*.js'],
    languageOptions: { sourceType: 'module' },
    rules: { 'no-var': 'error', 'prefer-const': 'error' },
  },
  {
    files: ['bridge-ui/**/*.js', 'tests/ui/**', 'tests/wayfarer-workspace-browser.test.cjs'],
    languageOptions: { globals: readonly(BROWSER_GLOBALS) },
  },
  { files: ['tools/Launch-Wayfarer.js'], languageOptions: { globals: readonly(SCRIPT_HOST_GLOBALS) } },
  {
    files: ['bridge-ui/**/*.js', 'src/**/*.{js,cjs}', 'tools/**/*.{js,cjs}', 'wayfarer.cjs'],
    ignores: ['**/*.test.cjs'],
    rules: sizeRules(SIZE_LIMIT),
  },
  ...Object.entries(OVERSIZED).map(([file, limit]) => ({ files: [file], rules: sizeRules(limit) })),
];
