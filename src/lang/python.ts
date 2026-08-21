import path from 'node:path';
import { blankPythonComments } from './strip.js';
import type { LanguagePack, ResolveContext, Resolution } from './types.js';

/**
 * Modules that ship with CPython.
 *
 * The same role `NODE_BUILTINS` plays for the TypeScript pack: without it every
 * `import os` in the repository is reported as a package imported but declared
 * in no manifest, which is noise in the one section that should only ever hold
 * real findings.
 *
 * Taken from `sys.stdlib_module_names` on 3.12. Private modules (`_thread` and
 * friends) are included because code does import them.
 */
export const PY_STDLIB = new Set([
  '__future__', 'abc', 'aifc', 'antigravity', 'argparse', 'array', 'ast', 'asyncio', 'atexit',
  'base64', 'bdb', 'binascii', 'bisect', 'builtins', 'bz2', 'calendar', 'cgi', 'cgitb',
  'chunk', 'cmath', 'cmd', 'code', 'codecs', 'codeop', 'collections', 'colorsys',
  'compileall', 'concurrent', 'configparser', 'contextlib', 'contextvars', 'copy', 'cProfile',
  'copyreg', 'crypt', 'csv', 'ctypes', 'curses', 'dataclasses', 'datetime', 'dbm',
  'decimal', 'difflib', 'dis', 'doctest', 'email', 'encodings', 'ensurepip', 'enum',
  'errno', 'faulthandler', 'fcntl', 'filecmp', 'fileinput', 'fnmatch', 'fractions',
  'ftplib', 'functools', 'gc', 'getopt', 'getpass', 'gettext', 'glob', 'graphlib',
  'genericpath', 'grp', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'idlelib',
  'imaplib', 'imghdr', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools', 'json',
  'keyword', 'linecache', 'locale', 'logging', 'lzma', 'mailbox', 'mailcap', 'marshal',
  'math', 'mimetypes', 'mmap', 'modulefinder', 'nturl2path', 'opcode', 'pyexpat',
  'pydoc_data', 'this',
  'msilib', 'msvcrt', 'multiprocessing', 'netrc', 'nntplib', 'nt', 'ntpath', 'numbers',
  'operator', 'optparse', 'os', 'ossaudiodev', 'pathlib', 'pdb', 'pickle', 'pickletools',
  'pipes', 'pkgutil', 'platform', 'plistlib', 'poplib', 'posix', 'posixpath', 'pprint',
  'profile', 'pstats', 'pty', 'pwd', 'py_compile', 'pyclbr', 'pydoc', 'queue', 'quopri',
  'random', 're', 'readline', 'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched',
  'secrets', 'select', 'selectors', 'shelve', 'shlex', 'shutil', 'signal', 'site',
  'smtplib', 'sndhdr', 'socket', 'socketserver', 'spwd', 'sqlite3', 'sre_compile',
  'sre_constants', 'sre_parse', 'ssl', 'stat', 'statistics', 'string', 'stringprep',
  'struct', 'subprocess', 'sunau', 'symtable', 'sys', 'sysconfig', 'syslog', 'tabnanny',
  'tarfile', 'telnetlib', 'tempfile', 'termios', 'textwrap', 'threading', 'time',
  'timeit', 'tkinter', 'token', 'tokenize', 'tomllib', 'trace', 'traceback',
  'tracemalloc', 'tty', 'turtle', 'turtledemo', 'types', 'typing', 'unicodedata',
  'unittest', 'urllib', 'uu', 'uuid', 'venv', 'warnings', 'wave', 'weakref', 'webbrowser',
  'winreg', 'winsound', 'wsgiref', 'xdrlib', 'xml', 'xmlrpc', 'zipapp', 'zipfile',
  'zipimport', 'zlib', 'zoneinfo',

  // Private and C-accelerator modules. `_typeshed` is not importable at
  // runtime at all — it exists only inside `if TYPE_CHECKING`, which is
  // exactly where a type-annotated project imports it from.
  '_abc', '_ast', '_bisect', '_collections_abc', '_csv', '_ctypes', '_datetime',
  '_decimal', '_functools', '_heapq', '_io', '_json', '_locale', '_operator',
  '_pickle', '_random', '_signal', '_socket', '_sqlite3', '_ssl', '_stat', '_string',
  '_struct', '_thread', '_tracemalloc', '_typeshed', '_warnings', '_weakref',
]);

/**
 * Packages whose import name is not their distribution name.
 *
 * Python is the one ecosystem where these routinely differ, and without a map
 * the "imported but declared nowhere" list fills with packages that are in fact
 * declared — `import yaml` against a manifest that says `PyYAML`. The map is
 * knowingly partial, which is recorded as a gap rather than presented as
 * complete.
 */
export const PY_IMPORT_TO_DISTRIBUTION: Record<string, string[]> = {
  attr: ['attrs'],
  attrs: ['attrs'],
  bs4: ['beautifulsoup4'],
  cv2: ['opencv-python', 'opencv-python-headless', 'opencv-contrib-python'],
  Crypto: ['pycryptodome', 'pycryptodomex'],
  dateutil: ['python-dateutil'],
  dns: ['dnspython'],
  dotenv: ['python-dotenv'],
  fitz: ['pymupdf'],
  git: ['gitpython'],
  jose: ['python-jose'],
  jwt: ['pyjwt'],
  magic: ['python-magic'],
  mpl_toolkits: ['matplotlib'],
  OpenSSL: ['pyopenssl'],
  PIL: ['pillow'],
  pkg_resources: ['setuptools'],
  psycopg2: ['psycopg2-binary', 'psycopg2'],
  pydantic_settings: ['pydantic-settings'],
  serial: ['pyserial'],
  setuptools: ['setuptools'],
  skimage: ['scikit-image'],
  sklearn: ['scikit-learn'],
  slugify: ['python-slugify'],
  socks: ['pysocks'],
  usb: ['pyusb'],
  win32api: ['pywin32'],
  win32com: ['pywin32'],
  yaml: ['pyyaml'],
  zoneinfo: ['backports.zoneinfo'],
};

/**
 * Every statement that names another module.
 *
 * Not anchored to the start of a line, unlike the TypeScript patterns. Python
 * imports inside functions, inside `try`, and under `if TYPE_CHECKING` are
 * ordinary style rather than an oddity, so an anchored pattern would miss a
 * large share of the real edges. Indentation is allowed and nothing else is:
 * the keyword must still open its line.
 */
const FROM_IMPORT = /^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)/gm;
const PLAIN_IMPORT = /^[ \t]*import[ \t]+([^\n#(]+)/gm;

export const pythonPack: LanguagePack = {
  id: 'python',

  extensions: ['.py', '.pyi'],

  // `.py` before `.pyi`: where both exist the implementation is the file a
  // reader should be sent to, and the stub only restates its signatures.
  resolveExtensions: ['.py', '.pyi'],

  // A directory is a package when it holds this, which makes it the exact
  // analogue of index.js — the file you reach by naming the directory.
  indexNames: ['__init__'],

  extractSpecifiers(source: string): string[] {
    const clean = blankPythonComments(source);
    const found: string[] = [];

    FROM_IMPORT.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FROM_IMPORT.exec(clean)) !== null) {
      const module = m[1]!;
      found.push(module);
      // `from pkg import thing` cannot be told from `from pkg import submodule`
      // without knowing what is inside pkg. Both candidates are emitted and the
      // resolver keeps whichever names a file that exists — an import of a
      // submodule genuinely depends on both it and the package.
      for (const name of importedNames(m[2] ?? '')) {
        found.push(module.endsWith('.') ? `${module}${name}` : `${module}.${name}`);
      }
    }

    PLAIN_IMPORT.lastIndex = 0;
    while ((m = PLAIN_IMPORT.exec(clean)) !== null) {
      // `import a.b, c as d` — one statement, several modules.
      for (const part of m[1]!.split(',')) {
        const name = part.trim().split(/[ \t]+as[ \t]+/)[0]?.trim();
        if (name && /^[.\w]+$/.test(name)) found.push(name);
      }
    }

    return [...new Set(found)];
  },

  // Python specifiers never carry an extension, so there is nothing to rewrite.
  rewriteExtension(ext: string): string[] {
    return [ext];
  },

  resolve: resolvePythonSpecifier,
};

/**
 * Resolve one Python specifier.
 *
 * The dotted path is walked from longest to shortest. `from a.b import c`
 * emits `a.b.c`, which may be a module or may be a function inside `a/b.py`;
 * trying the full path first and shortening until something exists lands on
 * whichever it actually is, rather than guessing from the name.
 */
export function resolvePythonSpecifier(
  fromFile: string,
  spec: string,
  ctx: ResolveContext,
): Resolution {
  const dots = leadingDots(spec);

  if (dots > 0) {
    // One dot means the containing package, two means its parent, and so on.
    const base = path.posix.dirname(fromFile);
    const up = ascend(base, dots - 1);
    if (up === null) return { kind: 'unresolved', reason: 'relative-above-root' };

    const rest = spec.slice(dots);
    const hit = walkDown(up, rest, ctx);
    return hit
      ? { kind: 'internal', path: hit }
      : { kind: 'unresolved', reason: 'target-missing' };
  }

  const segments = spec.split('.').filter(Boolean);
  const root = segments[0];
  if (!root) return { kind: 'unresolved', reason: 'empty-specifier' };

  // The standard library is checked before the repository, so a local file
  // called `types.py` does not capture every `import types` in the project.
  if (PY_STDLIB.has(root)) {
    return { kind: 'external', name: root, builtin: true, declared: true };
  }

  for (const sourceRoot of ctx.sourceRoots) {
    const hit = walkDown(sourceRoot, spec, ctx);
    if (hit) return { kind: 'internal', path: hit };
  }

  const declared = isDeclared(root, ctx.declaredDeps);
  return { kind: 'external', name: root, builtin: false, declared };
}

/**
 * Try the dotted path, then drop trailing segments until something exists.
 *
 * Returns the deepest tracked file the specifier names.
 */
function walkDown(base: string, dotted: string, ctx: ResolveContext): string | null {
  const segments = dotted.split('.').filter(Boolean);

  for (let end = segments.length; end > 0; end--) {
    const candidate = segments.slice(0, end).join('/');
    const hit = ctx.probe(base === '' || base === '.' ? candidate : `${base}/${candidate}`);
    if (hit) return hit;
  }

  // `from . import x` where x is defined in the package's own __init__.py.
  if (segments.length === 0) return ctx.probe(base);
  return null;
}

/** Climb `levels` directories, or null when that would leave the repository. */
function ascend(dir: string, levels: number): string | null {
  let current = dir === '.' ? '' : dir;
  for (let i = 0; i < levels; i++) {
    if (current === '') return null;
    const parent = path.posix.dirname(current);
    current = parent === '.' ? '' : parent;
  }
  return current;
}

function leadingDots(spec: string): number {
  let n = 0;
  while (spec[n] === '.') n++;
  return n;
}

/**
 * Whether a manifest declares this import.
 *
 * Distribution names are compared under PEP 503 normalisation — case, and runs
 * of `-`, `_` and `.` collapsed — because `Flask-SQLAlchemy`, `flask_sqlalchemy`
 * and `flask-sqlalchemy` are the same package written three ways.
 */
export function isDeclared(importName: string, declaredDeps: Set<string>): boolean {
  const candidates = [importName, ...(PY_IMPORT_TO_DISTRIBUTION[importName] ?? [])];
  const normalised = new Set(candidates.map(normaliseDistribution));

  for (const declared of declaredDeps) {
    if (normalised.has(normaliseDistribution(declared))) return true;
  }
  return false;
}

/** PEP 503: lowercase, and any run of `-`, `_` or `.` becomes a single `-`. */
export function normaliseDistribution(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-');
}

/** Names bound by a `from x import a, b as c` clause. */
function importedNames(clause: string): string[] {
  const body = clause.trim().replace(/^\(/, '').replace(/\)$/, '');
  if (body.trim() === '*') return [];

  const names: string[] = [];
  for (const part of body.split(',')) {
    const name = part.trim().split(/[ \t]+as[ \t]+/)[0]?.trim();
    if (name && /^\w+$/.test(name)) names.push(name);
  }
  return names;
}
