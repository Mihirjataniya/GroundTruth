import { describe, expect, it } from 'vitest';
import { probeWith, resolveSpecifier, sourceRootsOf, type ResolveContext } from '../src/collect/imports.js';
import { parsePyproject, parseRequirements, requirementName } from '../src/collect/pymanifests.js';
import { pythonPack, PY_STDLIB } from '../src/lang/python.js';
import { blankPythonComments } from '../src/lang/strip.js';
import { packForExtension } from '../src/lang/index.js';

const TRACKED = [
  'app/__init__.py',
  'app/main.py',
  'app/models.py',
  'app/api/__init__.py',
  'app/api/routes.py',
  'app/api/deps.py',
  'app/services/billing.py',
  'lib/helpers.py',
  'stubs/thing.pyi',
  'src/packaged/__init__.py',
  'src/packaged/core.py',
  'pyproject.toml',
];

function ctx(overrides: Partial<ResolveContext> = {}): ResolveContext {
  const base: ResolveContext = {
    pack: pythonPack,
    tracked: new Set(TRACKED),
    declaredDeps: new Set(),
    sourceRoots: ['', 'src'],
    probe: () => null,
    aliasConfigs: [],
    workspaces: new Map(),
    ...overrides,
  };
  return { ...base, probe: (p: string) => probeWith(p, base.pack, base.tracked) };
}

const specs = (source: string) => pythonPack.extractSpecifiers(source);

describe('pythonPack — extraction', () => {
  it('finds plain and from-imports', () => {
    expect(specs('import os\nfrom app import main\n')).toContain('os');
    expect(specs('import os\nfrom app import main\n')).toContain('app');
  });

  it('finds imports that are indented', () => {
    // Imports inside functions, inside try, and under `if TYPE_CHECKING` are
    // ordinary Python style, not an oddity — anchoring to column 0 would miss
    // a large share of the real edges.
    expect(specs('def f():\n    import requests\n')).toContain('requests');
    expect(specs('try:\n    import ujson\nexcept ImportError:\n    pass\n')).toContain('ujson');
  });

  it('splits a multi-module import statement', () => {
    const found = specs('import os, sys\nimport app.models as m\n');
    expect(found).toEqual(expect.arrayContaining(['os', 'sys', 'app.models']));
  });

  it('emits both the module and each name it imports', () => {
    // `from app import models` cannot be told from `from app import CONSTANT`
    // without knowing what is inside app, so both candidates are offered and
    // resolution keeps whichever names a file that exists.
    const found = specs('from app import models, main\n');
    expect(found).toEqual(expect.arrayContaining(['app', 'app.models', 'app.main']));
  });

  it('keeps relative dots attached', () => {
    expect(specs('from . import models\n')).toContain('.models');
    expect(specs('from .routes import router\n')).toContain('.routes');
    expect(specs('from ..services import billing\n')).toContain('..services');
  });

  it('reads a parenthesised import list', () => {
    const found = specs('from app.api import (\n    routes,\n    deps,\n)\n');
    expect(found).toEqual(expect.arrayContaining(['app.api.routes', 'app.api.deps']));
  });

  it('ignores a star import, which binds no nameable module', () => {
    expect(specs('from app import *\n')).toEqual(['app']);
  });

  it('ignores imports inside docstrings', () => {
    // The single most likely place in a Python file to find import-shaped text
    // that is not an import.
    const source = '"""Usage:\n\n    import requests\n"""\nimport os\n';
    expect(specs(source)).toEqual(['os']);
  });

  it('ignores imports inside comments', () => {
    expect(specs('# import requests\nimport os\n')).toEqual(['os']);
  });
});

describe('blankPythonComments', () => {
  it('preserves offsets so nothing shifts', () => {
    const source = 'import os  # trailing\nx = 1\n';
    expect(blankPythonComments(source)).toHaveLength(source.length);
  });

  it('leaves a hash inside a string alone', () => {
    const source = 'url = "http://x/#frag"\nimport os\n';
    expect(blankPythonComments(source)).toContain('http://x/#frag');
  });
});

describe('resolvePythonSpecifier — internal', () => {
  it('resolves a dotted module to its file', () => {
    expect(resolveSpecifier('app/main.py', 'app.models', ctx())).toEqual({
      kind: 'internal',
      path: 'app/models.py',
    });
  });

  it('resolves a package to its __init__.py', () => {
    expect(resolveSpecifier('app/main.py', 'app.api', ctx())).toEqual({
      kind: 'internal',
      path: 'app/api/__init__.py',
    });
  });

  it('falls back to the parent when the last segment is a symbol, not a module', () => {
    // `from app.models import User` emits `app.models.User`, which is not a
    // file. Shortening until something exists lands on the module that really
    // is depended upon, instead of recording an unresolved import.
    expect(resolveSpecifier('app/main.py', 'app.models.User', ctx())).toEqual({
      kind: 'internal',
      path: 'app/models.py',
    });
  });

  it('resolves a single-dot relative import against the containing package', () => {
    expect(resolveSpecifier('app/api/routes.py', '.deps', ctx())).toEqual({
      kind: 'internal',
      path: 'app/api/deps.py',
    });
  });

  it('resolves a double-dot relative import against the parent package', () => {
    expect(resolveSpecifier('app/api/routes.py', '..models', ctx())).toEqual({
      kind: 'internal',
      path: 'app/models.py',
    });
  });

  it('resolves a bare relative import to the package __init__', () => {
    expect(resolveSpecifier('app/api/routes.py', '.', ctx())).toEqual({
      kind: 'internal',
      path: 'app/api/__init__.py',
    });
  });

  it('refuses a relative import that would climb out of the repository', () => {
    expect(resolveSpecifier('app/main.py', '...far', ctx())).toEqual({
      kind: 'unresolved',
      reason: 'relative-above-root',
    });
  });

  it('resolves against a src layout', () => {
    expect(resolveSpecifier('app/main.py', 'packaged.core', ctx())).toEqual({
      kind: 'internal',
      path: 'src/packaged/core.py',
    });
  });

  it('prefers the implementation over the stub', () => {
    const tracked = new Set(['pkg/thing.py', 'pkg/thing.pyi']);
    expect(resolveSpecifier('main.py', 'pkg.thing', ctx({ tracked }))).toEqual({
      kind: 'internal',
      path: 'pkg/thing.py',
    });
  });
});

describe('resolvePythonSpecifier — external', () => {
  it('marks the standard library as a builtin', () => {
    expect(resolveSpecifier('app/main.py', 'os.path', ctx())).toEqual({
      kind: 'external',
      name: 'os',
      builtin: true,
      declared: true,
    });
  });

  it('checks the standard library before the repository', () => {
    // A local `types.py` must not capture every `import types` in the project.
    const tracked = new Set(['types.py', 'app/main.py']);
    expect(resolveSpecifier('app/main.py', 'types', ctx({ tracked }))).toMatchObject({
      kind: 'external',
      builtin: true,
    });
  });

  it('reports an undeclared third-party package', () => {
    expect(resolveSpecifier('app/main.py', 'requests', ctx())).toEqual({
      kind: 'external',
      name: 'requests',
      builtin: false,
      declared: false,
    });
  });

  it('matches a declared dependency under PEP 503 normalisation', () => {
    const declaredDeps = new Set(['Flask-SQLAlchemy']);
    expect(
      resolveSpecifier('app/main.py', 'flask_sqlalchemy', ctx({ declaredDeps })),
    ).toMatchObject({ declared: true });
  });

  it('matches a package whose import name differs from its distribution name', () => {
    // `import yaml` against a manifest that says PyYAML is the common case that
    // makes an unmapped table fill the undeclared list with false findings.
    expect(resolveSpecifier('a.py', 'yaml', ctx({ declaredDeps: new Set(['PyYAML']) }))).toMatchObject(
      { declared: true },
    );
    expect(resolveSpecifier('a.py', 'PIL', ctx({ declaredDeps: new Set(['pillow']) }))).toMatchObject(
      { declared: true },
    );
  });
});

describe('sourceRootsOf', () => {
  it('always includes the repository root', () => {
    expect(sourceRootsOf(['a.py'])).toContain('');
  });

  it('adds src when a src layout is present', () => {
    expect(sourceRootsOf(['pyproject.toml', 'src/pkg/__init__.py'])).toEqual(
      expect.arrayContaining(['', 'src']),
    );
  });

  it('adds the directory of a nested Python project', () => {
    expect(sourceRootsOf(['services/api/pyproject.toml', 'services/api/app/main.py'])).toContain(
      'services/api',
    );
  });
});

describe('parseRequirements', () => {
  it('strips version constraints, extras and markers', () => {
    const raw = [
      'Django>=4.2,<5',
      'requests',
      'django-storages[boto3]==1.14',
      'uvicorn ; python_version >= "3.9"',
    ].join('\n');
    expect(parseRequirements(raw)).toEqual(['Django', 'requests', 'django-storages', 'uvicorn']);
  });

  it('skips comments, flags and includes', () => {
    const raw = '# core\n-r base.txt\n--index-url https://example.com\n-e .\nrequests\n';
    expect(parseRequirements(raw)).toEqual(['requests']);
  });

  it('returns nothing for an empty file', () => {
    expect(parseRequirements('\n\n')).toEqual([]);
  });
});

describe('requirementName', () => {
  it('rejects a bare URL, which names no distribution reliably', () => {
    expect(requirementName('https://example.com/pkg.tar.gz')).toBeNull();
  });
});

describe('parsePyproject', () => {
  it('reads PEP 621 dependencies and extras', () => {
    const raw = `
[project]
name = "demo"
version = "1.2.0"
requires-python = ">=3.11"
dependencies = ["fastapi>=0.100", "pydantic"]

[project.optional-dependencies]
dev = ["pytest", "ruff"]
`;
    const { manifest } = parsePyproject(raw, 'pyproject.toml');
    expect(manifest).toMatchObject({
      name: 'demo',
      version: '1.2.0',
      requiresPython: '>=3.11',
      dependencies: ['fastapi', 'pydantic'],
      optionalDependencies: ['pytest', 'ruff'],
    });
  });

  it('reads Poetry, whose dependencies are table keys rather than strings', () => {
    // A parser that knew only PEP 621 would report a large share of real
    // Python projects as declaring nothing at all.
    const raw = `
[tool.poetry]
name = "demo"
version = "0.1.0"

[tool.poetry.dependencies]
python = "^3.11"
requests = "^2.31"

[tool.poetry.group.dev.dependencies]
pytest = "^8.0"
`;
    const { manifest } = parsePyproject(raw, 'pyproject.toml');
    expect(manifest?.dependencies).toEqual(['requests']);
    expect(manifest?.optionalDependencies).toEqual(['pytest']);
  });

  it('does not treat the interpreter constraint as a package', () => {
    const raw = '[tool.poetry.dependencies]\npython = "^3.11"\n';
    expect(parsePyproject(raw, 'pyproject.toml').manifest?.dependencies).toEqual([]);
  });

  it('reports malformed TOML rather than claiming no dependencies', () => {
    const { manifest, error } = parsePyproject('[project\nname = ', 'pyproject.toml');
    expect(manifest).toBeNull();
    expect(error).toBeTruthy();
  });
});

describe('pack registry', () => {
  it('claims Python sources and stubs', () => {
    expect(packForExtension('.py')?.id).toBe('python');
    expect(packForExtension('.pyi')?.id).toBe('python');
  });

  it('leaves TypeScript to its own pack', () => {
    expect(packForExtension('.ts')?.id).toBe('ts-js');
  });
});

describe('parsePyproject — PEP 735', () => {
  it('reads dependency-groups, where modern projects declare dev deps', () => {
    // Flask declares every development dependency here. Reading only
    // [project] reported all of them as imported but declared nowhere.
    const raw = `
[project]
name = "demo"
dependencies = ["click"]

[dependency-groups]
dev = ["ruff", "tox"]
tests = ["pytest", "cryptography"]
`;
    const { manifest } = parsePyproject(raw, 'pyproject.toml');
    expect(manifest?.dependencies).toEqual(['click']);
    expect(manifest?.optionalDependencies).toEqual(['cryptography', 'pytest', 'ruff', 'tox']);
  });

  it('ignores an include-group reference, which names no package', () => {
    const raw = '[dependency-groups]\nall = [{include-group = "dev"}]\ndev = ["ruff"]\n';
    expect(parsePyproject(raw, 'pyproject.toml').manifest?.optionalDependencies).toEqual(['ruff']);
  });
});

describe('PY_STDLIB coverage', () => {
  it('includes the modules real code imports most', () => {
    // `logging` and `locale` were missing from the first pass, and showed up
    // as third-party packages imported but declared nowhere.
    for (const m of ['logging', 'locale', 'linecache', 'cProfile', 'pyexpat', '_typeshed']) {
      expect(PY_STDLIB.has(m)).toBe(true);
    }
  });
});
