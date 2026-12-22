"""Verify the runtime's static contracts and fingerprint every reviewed file.

Run from the repository root, as the second half of `npm run build`:

    python .dashboard-build/build.py

The first half, tools/build-ui.cjs, bundles bridge-ui/src/ into
bridge-ui/wayfarer.js. Everything else in the runtime is the source in this
repository. This step checks what no single test can see and refuses to write a
manifest when:

  * a runtime module names a local module that is not in the repository;
  * the content-security policy loses its nonce or admits inline code;
  * the console asset allowlist and the files in bridge-ui disagree;
  * a console document breaks the nonce contract its route depends on.

Its one output is byte-for-byte reproducible from the same inputs:

    .dashboard-build/review-manifest.json   SHA-256 of every reviewed file

tools/verify.cjs refuses to test, and tools/package.cjs to ship, a tree that no
longer matches it. Inputs are discovered, never listed by hand, so a new module
cannot be left out.
"""
from pathlib import Path
import hashlib
import json
import re

ROOT = Path('.')
REVIEW = ROOT / '.dashboard-build' / 'review-manifest.json'
VERSION_MODULE = 'src/bridge/version.cjs'
POLICY_MODULE = 'src/bridge/dashboard/routes.cjs'
ASSET_MODULE = 'src/bridge/dashboard/assets.cjs'

# What counts as a reviewed input. A None suffix set accepts every file.
ROOT_INPUTS = ('.dashboard-build/build.py', '.env.example', '.gitattributes', '.gitignore', 'LICENSE',
               'README.md', 'eslint.config.mjs', 'package-lock.json', 'package.json', 'wayfarer.cjs')
SOURCE_SUFFIXES = {'.cjs', '.js', '.json', '.mjs', '.ps1', '.py', '.yml'}
SERVED_SUFFIXES = {'.css', '.js', '.ttf'}
INPUT_TREES = (
    ('bridge-ui', None),
    ('catalog', {'.json', '.md'}),
    ('docs', {'.md'}),
    ('provenance', {'.json'}),
    ('src', SOURCE_SUFFIXES),
    ('tests', SOURCE_SUFFIXES),
    ('tools', SOURCE_SUFFIXES),
    ('wayfarer_dsh', SOURCE_SUFFIXES),
)

# Directives the console's content-security policy must declare, as written in POLICY_MODULE.
POLICY_DIRECTIVES = (
    "default-src 'none'", "script-src 'nonce-${nonce}'", "style-src 'nonce-${nonce}'",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
)

# (document, its script, the assets it must load)
DOCUMENTS = (
    ('bridge-ui/wayfarer.html', 'bridge-ui/wayfarer.js', ('wayfarer.css', 'wayfarer.js')),
    ('bridge-ui/operations.html', 'bridge-ui/operations.js', ('operations.css', 'operations.js')),
)

VERSION = re.compile(r"\bVERSION: '(\d+\.\d+\.\d+)'")
ASSET_ENTRY = re.compile(r"\['([\w.-]+)', (?:STYLESHEET|SCRIPT|FONT)\]")
ASSET_REFERENCE = re.compile(r'/dashboard/assets/([\w.-]+)')
REQUIRE_LITERAL = re.compile(r"""\brequire(?:\.resolve)?\(\s*(['"])(\.\.?/[^'"]+)\1\s*\)""")
ROOTED_PATH = re.compile(r"""\bpath\.join\(\s*REPO_ROOT\s*((?:,\s*'[^']+'\s*)+)\)""")


def fail(message):
    raise SystemExit('build.py: ' + message)


def read_text(relative):
    path = ROOT / relative
    if not path.is_file():
        fail('missing build input ' + relative + ' (run build.py from the repository root)')
    return path.read_text(encoding='utf-8')


def discover_inputs():
    """Every reviewed file as a sorted list of repository-relative POSIX paths.

    Dot-prefixed names and bytecode caches are runtime debris (test sandboxes,
    __pycache__), never source.
    """
    found = []
    for name in ROOT_INPUTS:
        if not (ROOT / name).is_file():
            fail('missing build input ' + name + ' (run build.py from the repository root)')
        found.append(name)
    for tree, suffixes in INPUT_TREES:
        if not (ROOT / tree).is_dir():
            fail('missing build input directory ' + tree)
        for path in (ROOT / tree).rglob('*'):
            relative = path.relative_to(ROOT)
            if any(part.startswith('.') or part == '__pycache__' for part in relative.parts):
                continue
            if path.is_file() and (suffixes is None or path.suffix in suffixes):
                found.append(relative.as_posix())
    return sorted(found)


def read_runtime(inputs):
    """The source of every module the launcher can reach, by repository-relative path."""
    return {name: read_text(name) for name in inputs if name == 'wayfarer.cjs'
            or (name.startswith('src/') and name.endswith(('.cjs', '.js')))}


def local_references(relative, text):
    """(name, resolved path) for every literal local module or rooted path a file names."""
    base = (ROOT / relative).resolve().parent
    root = ROOT.resolve()
    targets = [(name, base / name) for _quote, name in REQUIRE_LITERAL.findall(text)]
    for arguments in ROOTED_PATH.findall(text):
        parts = re.findall(r"'([^']+)'", arguments)
        targets.append(('/'.join(parts), root.joinpath(*parts)))
    return [(name, target.resolve()) for name, target in targets]


def check_references(inputs, runtime):
    """Refuse a runtime module that names a local module missing from the reviewed set.

    Every runtime file is checked, so the guarantee is transitive: whatever the
    entry point reaches, the module behind each literal require is both present
    and hashed.
    """
    reviewed = {(ROOT / name).resolve() for name in inputs}
    missing = {name + ' -> ' + reference
               for name, text in runtime.items()
               for reference, target in local_references(name, text)
               if target not in reviewed and not target.is_dir()}
    if missing:
        fail('the runtime references local modules that are missing: ' + ', '.join(sorted(missing)))


def check_policy(runtime):
    """The nonce policy is all that can load the console, so relaxing it stops the build."""
    for directive in POLICY_DIRECTIVES:
        if directive not in runtime.get(POLICY_MODULE, ''):
            fail(POLICY_MODULE + ' must declare ' + directive)
    for name, text in runtime.items():
        if 'unsafe-inline' in text or 'unsafe-eval' in text:
            fail(name + ' declares unsafe-inline/unsafe-eval; the nonce policy must stay strict')


def check_assets():
    """The allowlist, the files in bridge-ui and what the documents load must agree."""
    allowed = set(ASSET_ENTRY.findall(read_text(ASSET_MODULE)))
    # The icons are for the desktop launcher; the console inlines its own.
    present = {path.name for path in (ROOT / 'bridge-ui').iterdir() if path.suffix in SERVED_SUFFIXES}
    for name in sorted(allowed - present):
        fail(ASSET_MODULE + ' lists an asset that is not in bridge-ui: ' + name)
    for name in sorted(present - allowed):
        fail(ASSET_MODULE + ' does not list bridge-ui/' + name + ', so it could never be served')
    for document, _script, required in DOCUMENTS:
        loaded = set(ASSET_REFERENCE.findall(read_text(document)))
        for name in sorted(loaded - allowed):
            fail(document + ' loads an asset that is never served: ' + name)
        for name in sorted(set(required) - loaded):
            fail(document + ' must load /dashboard/assets/' + name)


def check_documents():
    """Enforce the nonce contract the dashboard routes depend on.

    A route substitutes __NONCE__ blindly and serves each script as a static
    asset that never sees the substitution. The document must therefore declare
    a token meta tag, its script must read that tag by name, and every script
    and stylesheet tag must carry the nonce.
    """
    for document_path, script_path, _assets in DOCUMENTS:
        document = read_text(document_path)
        script = read_text(script_path)
        names = []
        for tag in re.findall(r'<meta\b[^>]*>', document, re.I):
            if re.search(r'\bcontent\s*=\s*["\']__NONCE__["\']', tag, re.I):
                name = re.search(r'\bname\s*=\s*["\']([A-Za-z][A-Za-z0-9_\-]*)["\']', tag, re.I)
                names += [name.group(1)] if name else []
        if not names:
            fail(document_path + ' must carry <meta name="dashboard-token" content="__NONCE__"> '
                 'so its script can read the per-page token')
        if not any(name in script for name in names):
            fail(script_path + ' must read the per-page token from its ' + '/'.join(names) + ' meta tag')
        for tag in re.findall(r'<script\b[^>]*>|<link\b[^>]*\bstylesheet\b[^>]*>', document, re.I):
            if 'nonce="__NONCE__"' not in tag:
                fail(document_path + ' must put nonce="__NONCE__" on ' + tag)


def bridge_version(runtime):
    declared = VERSION.search(runtime.get(VERSION_MODULE, ''))
    if not declared:
        fail(VERSION_MODULE + ' must declare the bridge version')
    return declared.group(1)


def fingerprint(relative):
    data = (ROOT / relative).read_bytes()
    return {'path': relative, 'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}


def main():
    inputs = discover_inputs()
    runtime = read_runtime(inputs)
    check_references(inputs, runtime)
    check_policy(runtime)
    check_assets()
    check_documents()
    manifest = {
        'targetVersion': bridge_version(runtime),
        'note': 'Run npm test, then npm run package. No deployment is performed.',
        'inputs': [fingerprint(name) for name in inputs],
    }
    REVIEW.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8', newline='\n')
    print('Verified {0} runtime modules and wrote {1} ({2} reviewed files)'.format(
        len(runtime), REVIEW.relative_to(ROOT).as_posix(), len(inputs)))


if __name__ == '__main__':
    main()
