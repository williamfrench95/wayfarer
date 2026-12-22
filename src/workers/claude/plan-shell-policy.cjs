'use strict';
// Plan mode shell policy: a conservative classifier for common read-only
// inspection commands and a denial for syntax that is known to mutate. Anything
// not denied here still reaches a per-call human review.

// Recognizes common inspections for approval context, not a shell parser or OS sandbox.
// A non-match requires explicit read-only review; it is not a denial or a safety verdict.
// Even a match never grants permission by itself (aliases/configuration can execute code).
function isReadOnlyInspectionCommand(command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 16000
    || /[\x00-\x1f\x7f;&<>$`{}()]/.test(command)) return false;
  const psOptions = {
    'get-content': ['literalpath','path','totalcount','tail','raw','encoding','readcount'],
    'get-childitem': ['literalpath','path','filter','include','exclude','recurse','depth','file','directory','name','force'],
    'get-item': ['literalpath','path','force'], 'test-path': ['literalpath','path','pathtype'],
    'resolve-path': ['literalpath','path','relative'], 'get-location': [],
    'get-filehash': ['literalpath','path','algorithm'],
    'select-object': ['first','last','skip','skiplast','property','expandproperty','unique'],
    'select-string': ['literalpath','path','pattern','simplematch','casesensitive','list','quiet','context','allmatches','encoding'],
  };
  return command.split('|').every((part, index) => {
    const matches = [...part.matchAll(/"[^"]*"|'[^']*'|[^\s"']+/g)];
    if (!matches.length) return false;
    let end = 0;
    for (const match of matches) {
      if (part.slice(end, match.index).trim() || (end > 0 && match.index === end)) return false;
      end = match.index + match[0].length;
    }
    if (part.slice(end).trim()) return false;
    const words = matches.map(m => m[0].replace(/^(['"])(.*)\1$/, '$2'));
    if (words.some(w => w.includes('\\') && !/^[A-Za-z]:[\\/]/.test(w))) return false;
    const name = words.shift().toLowerCase();
    // PowerShell providers such as Env:/Variable: can expose credentials/state.
    if (words.some(w => /(?:^|::)(?:env|variable|function|alias|hklm|hkcu):/i.test(w))) return false;
    if (Object.hasOwn(psOptions, name)) {
      if (index && !['select-object', 'select-string'].includes(name)) return false;
      return words.every(w => !w.startsWith('-') || /^-\d+$/.test(w)
        || psOptions[name].includes(w.slice(1).toLowerCase()));
    }
    if (index) return ['head', 'tail', 'wc'].includes(name)
      && words.every(w => /^-?[a-z0-9]+$/i.test(w));
    if (['pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'realpath', 'readlink', 'sha256sum', 'sha512sum', 'shasum'].includes(name)) return true;
    if (name === 'rg') {
      const safe = /^(?:--(?:files|files-with-matches|files-without-match|line-number|count|count-matches|ignore-case|fixed-strings|glob|type|type-not|max-count|context|before-context|after-context|no-heading|heading|color|sort|sortr|no-ignore)(?:=.*)?|-[nilFwcovq]+|-[gtemABC]\d*|--help|--version)$/;
      return words.every(w => !w.startsWith('-') || safe.test(w));
    }
    if (name === 'git') {
      let i = 0;
      while (i < words.length) {
        if (['--no-pager', '--no-optional-locks', '--literal-pathspecs'].includes(words[i])) i++;
        else if (words[i] === '-C' && words[i + 1]) i += 2;
        else break;
      }
      if (['--version', '-v'].includes(words[i])) return i === words.length - 1;
      const subcommand = words[i++];
      if (!['version','status','diff','log','show','ls-files','ls-tree','rev-parse'].includes(subcommand)) return false;
      const args = words.slice(i);
      if (args.some(w => /^--(?:output|ext-diff|textconv|exec|config|paginate)/.test(w)
        || ['-c', '-o'].includes(w))) return false;
      // Patch-producing git commands may invoke configured external diff/textconv.
      if (['diff','log','show'].includes(subcommand)
        && !(args.includes('--no-ext-diff') && args.includes('--no-textconv'))) return false;
      return true;
    }
    return false;
  });
}

// This detects explicit mutation signatures, not every possible shell side effect.
// Everything else, including scripts and indirect execution, must still reach
// native Plan and a per-call human review; never infer safety from a non-match.
function planShellDenial(input) {
  if (input?.dangerouslyDisableSandbox === true) return 'Plan inspections cannot disable the native sandbox.';
  const command = input?.command;
  if (typeof command !== 'string' || !command.trim() || command.length > 16000
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) return 'Plan requires a valid inspection command.';
  if (/(?:^|[\s"'(:$])(?:env|variable|function|alias|hklm|hkcu):/i.test(command)
    || /\b(?:process\.env|os\.environ)\b/.test(command)) {
    return 'Plan cannot inspect credential-bearing environment or runtime providers.';
  }
  // Ignore quoted text for redirection detection; strings such as rg "a>b"
  // are not writes. Indirect/evaluated code still needs explicit review below.
  const outsideQuotes = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '');
  if (/(?:^|[^>])>{1,2}(?!&[12](?:\s|$))/.test(outsideQuotes)) return 'Plan forbids shell output redirection to files.';
  const mutation = /(?:^|[;&|\n({]\s*|\$\()\s*(?:["']?(?:[^\s"';|&()]+[\\/])?)(?:rm|rmdir|rd|del|erase|unlink|mv|move|cp|copy|mkdir|md|touch|truncate|tee|chmod|chown|kill|pkill|taskkill|Remove-Item|Set-Content|Add-Content|Clear-Content|Out-File|New-Item|Set-Item|Clear-Item|Copy-Item|Move-Item|Rename-Item|Set-ItemProperty|Remove-ItemProperty|Stop-Process|Start-Process)(?:\.exe)?["']?(?=\s|$)/i;
  if (mutation.test(command)
    || /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|rmdir(?:Sync)?|mkdir(?:Sync)?|write_text|write_bytes)\s*\(/.test(command)
    || /\b(?:sed|perl)\b[^;|\n]*\s-i(?:\s|[a-z'".])/.test(command)) {
    return 'Plan forbids this explicit mutation command.';
  }
  // Locate Git's verb after standard global options, including -c/-C pairs.
  // Unknown options/verbs remain reviewable rather than becoming an allowlist.
  for (const part of command.split(/[;|\n]/)) {
    const words = (part.match(/"[^"]*"|'[^']*'|[^\s"']+/g) || []).map(w => w.replace(/^(['"])(.*)\1$/, '$2'));
    const git = words.findIndex(w => /(?:^|[\\/])git(?:\.exe)?$/i.test(w));
    if (git < 0) continue;
    let i = git + 1;
    while (i < words.length && words[i].startsWith('-')) {
      if (['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(words[i])) i += 2;
      else i++;
    }
    const verb = words[i], args = words.slice(i + 1);
    const namedMutation = (['branch', 'tag'].includes(verb) && args.some(w => /^-(?:[dDmMcC]|-delete|-move|-copy|-force)$/.test(w)))
      || (verb === 'worktree' && ['add', 'remove', 'move', 'prune', 'repair', 'lock', 'unlock'].includes(args[0]))
      || (verb === 'remote' && ['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'prune', 'update'].includes(args[0]))
      || (verb === 'config' && args.some(w => /^(?:set|unset|rename-section|remove-section|--(?:add|unset(?:-all)?|replace-all|rename-section|remove-section|edit))$/.test(w)));
    if (namedMutation || ['add','am','apply','bisect','checkout','cherry-pick','clean','clone','commit','fetch','gc','init','merge','mv','pull','push','rebase','reset','restore','revert','rm','stash','switch','update-index','update-ref'].includes(verb)
      || args.some(w => /^--output(?:=|$)/.test(w))) return 'Plan forbids this Git mutation.';
  }
  return null;
}

module.exports = { isReadOnlyInspectionCommand, planShellDenial };
