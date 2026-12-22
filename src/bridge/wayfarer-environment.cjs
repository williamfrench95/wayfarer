'use strict';
const path = require('node:path');

// Preserve account credentials in memory, while dropping inherited repository
// redirections. Every child gets its own object; process.env is never changed.
function buildChildEnvironment(context, base = process.env) {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  if (context) {
    for (const key of Object.keys(env)) {
      if (/^(HOME|USERPROFILE|CODEX_HOME|CLAUDE_CONFIG_DIR|APPDATA|LOCALAPPDATA)$/i.test(key)) delete env[key];
    }
    env.HOME = context.userHome;
    env.USERPROFILE = context.userHome;
    env.CODEX_HOME = path.join(context.userHome, '.codex');
    env.CLAUDE_CONFIG_DIR = path.join(context.userHome, '.claude');
    if (process.platform === 'win32') {
      env.APPDATA = path.join(context.userHome, 'AppData', 'Roaming');
      env.LOCALAPPDATA = path.join(context.userHome, 'AppData', 'Local');
    }
  }
  return env;
}
module.exports = { buildChildEnvironment };
