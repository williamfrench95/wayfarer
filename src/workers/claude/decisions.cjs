'use strict';
// The two `canUseTool` decision shapes the SDK understands, so every gate
// answers with exactly the same fields.

const { isObject } = require('../../shared/validate.cjs');
const deny = message => ({ behavior: 'deny', message });

/** Allow with the tool input unchanged (a non-object input becomes `{}`). */
const allowUnchanged = toolInput => ({ behavior: 'allow', updatedInput: isObject(toolInput) ? toolInput : {} });

module.exports = { allowUnchanged, deny };
