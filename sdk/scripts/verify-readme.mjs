/**
 * Verifies that `README.md` inside an assembled `onehook-mr-onehook-client` package thoroughly documents
 * every API, operation, command, method, export, model interface (and all fields), enum (and all keys/values),
 * error class/code, package export subpath, and compiles all TypeScript snippets cleanly.
 *
 * Used both at build time (`scripts/assemble.mjs`) and in tests (`test/readme.test.mjs`).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function camelCase(id) {
  return id.charAt(0).toLowerCase() + id.slice(1);
}

/** Extracts markdown section starting at a heading `#{level} \`name\`` or `#{level} name`. */
export function extractSection(markdown, name, level) {
  const hashes = '#'.repeat(level);
  const re = new RegExp(`^${hashes}\\s+(?:\`${escapeRegExp(name)}\`|${escapeRegExp(name)})(?:\\s|$)`, 'm');
  const match = re.exec(markdown);
  if (!match) return undefined;
  const start = match.index + match[0].length;
  const rest = markdown.slice(start);
  const nextHeading = new RegExp(`^#{1,${level}}\\s+`, 'm').exec(rest);
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

function extractOpenApiErrorCodes(description) {
  if (!description) return [];
  const ignored = new Set(['GET', 'POST', 'PUT', 'DELETE', 'READY', 'FREE', 'PRO', 'UUID']);
  const matches = description.match(/`([A-Z][A-Z0-9_]{2,})`/g) ?? [];
  return [...new Set(matches.map((m) => m.slice(1, -1)).filter((code) => !ignored.has(code)))];
}

function hasBacktickedToken(text, token) {
  return text.includes(`\`${token}\``);
}

/** Loads TypeScript from the assembled package's node_modules and inspects its .d.ts surface. */
export function inspectTypeScriptSurface(pkgDir) {
  const require = createRequire(join(pkgDir, 'package.json'));
  const ts = require('typescript');
  const distTypes = join(pkgDir, 'dist-types');
  const rootEntry = join(distTypes, 'index.d.ts');
  const manifestEntry = join(distTypes, 'manifest/index.d.ts');

  const program = ts.createProgram([rootEntry, manifestEntry], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();

  const exportedSymbols = (entryFile) => {
    const sf = program.getSourceFile(entryFile);
    if (!sf) throw new Error(`Missing declaration file: ${entryFile}`);
    const sym = checker.getSymbolAtLocation(sf);
    return checker.getExportsOfModule(sym);
  };

  const rootSyms = exportedSymbols(rootEntry);
  const manifestSyms = exportedSymbols(manifestEntry);

  const rootExports = rootSyms.map((s) => s.name).sort();
  const manifestExports = manifestSyms.map((s) => s.name).sort();

  const resolveSymbol = (sym) => (sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym);

  const enums = new Map();
  const modelInterfaces = new Map();
  const errorClasses = new Map();
  const commandClasses = new Set();
  const clientMethods = new Set();

  const modelsDts = resolve(distTypes, 'models/models_0.d.ts');
  const baseExceptionDts = resolve(distTypes, 'models/MrOneHookServiceServiceException.d.ts');
  const commandsDir = resolve(distTypes, 'commands');
  const manifestDts = resolve(distTypes, 'manifest/index.d.ts');
  const serviceDts = resolve(distTypes, 'MrOneHookService.d.ts');

  for (const sym of [...rootSyms, ...manifestSyms]) {
    const resolved = resolveSymbol(sym);
    const decls = resolved.getDeclarations() ?? [];
    const declFiles = new Set(decls.map((d) => resolve(d.getSourceFile().fileName)));

    if (declFiles.has(serviceDts) && (resolved.flags & ts.SymbolFlags.Interface)) {
      const ignored = new Set(['config', 'destroy', 'middlewareStack', 'initConfig', 'handlers', 'send']);
      for (const prop of checker.getDeclaredTypeOfSymbol(resolved).getProperties()) {
        if (!ignored.has(prop.name)) clientMethods.add(prop.name);
      }
    }

    if ([...declFiles].some((f) => f.startsWith(commandsDir)) && (resolved.flags & ts.SymbolFlags.Class)) {
      commandClasses.add(sym.name);
    }

    if (declFiles.has(baseExceptionDts) && (resolved.flags & ts.SymbolFlags.Class)) {
      errorClasses.set(sym.name, { base: true, props: [] });
    }

    if (declFiles.has(modelsDts)) {
      const enumDecl = decls.find((d) => ts.isVariableDeclaration(d) && d.parent?.parent && d.getSourceFile().fileName.endsWith('models_0.d.ts'));
      if (enumDecl && ts.isVariableDeclaration(enumDecl)) {
        const type = checker.getTypeOfSymbolAtLocation(resolved, enumDecl);
        const members = type.getProperties().map((p) => {
          const pt = checker.getTypeOfSymbolAtLocation(p, enumDecl);
          return { key: p.name, value: pt.isStringLiteral() ? pt.value : checker.typeToString(pt) };
        });
        enums.set(sym.name, members);
        continue;
      }

      if (resolved.flags & ts.SymbolFlags.Class) {
        const type = checker.getDeclaredTypeOfSymbol(resolved);
        const faultProp = type.getProperty('$fault');
        const faultType = faultProp ? checker.getTypeOfSymbolAtLocation(faultProp, decls[0]) : undefined;
        const fault = faultType && faultType.isStringLiteral() ? faultType.value : undefined;
        const props = type
          .getProperties()
          .filter((p) => {
            const pDecl = p.getDeclarations()?.[0];
            return pDecl && resolve(pDecl.getSourceFile().fileName) === modelsDts && p.name !== 'name' && p.name !== '$fault';
          })
          .map((p) => p.name);
        errorClasses.set(sym.name, { base: false, fault, props });
        continue;
      }

      if ((resolved.flags & ts.SymbolFlags.Interface) && !sym.name.endsWith('CommandInput') && !sym.name.endsWith('CommandOutput')) {
        const props = checker.getDeclaredTypeOfSymbol(resolved).getProperties().map((p) => p.name);
        modelInterfaces.set(sym.name, props);
      }
    }

    if (declFiles.has(manifestDts) && (resolved.flags & ts.SymbolFlags.Interface)) {
      const props = checker.getDeclaredTypeOfSymbol(resolved).getProperties().map((p) => p.name);
      modelInterfaces.set(sym.name, props);
    }
  }

  return {
    ts,
    rootExports,
    manifestExports,
    enums,
    modelInterfaces,
    errorClasses,
    commandClasses,
    clientMethods,
  };
}

/** Extracts ```ts / ```typescript fenced code blocks from markdown. */
export function extractTypeScriptSnippets(markdown) {
  const snippets = [];
  const re = /```(?:ts|typescript)\r?\n([\s\S]*?)```/g;
  let match;
  while ((match = re.exec(markdown)) !== null) {
    const line = markdown.slice(0, match.index).split(/\r?\n/).length;
    snippets.push({ line, code: match[1] });
  }
  return snippets;
}

/** Type-checks every TypeScript snippet in README.md against the assembled package. */
export function checkReadmeSnippets(pkgDir, readme, tsModule) {
  const ts = tsModule ?? createRequire(join(pkgDir, 'package.json'))('typescript');
  const snippets = extractTypeScriptSnippets(readme);
  const issues = [];
  if (snippets.length === 0) {
    issues.push('README.md contains no TypeScript usage snippets');
    return issues;
  }

  const virtualDir = join(pkgDir, '.readme-typecheck');
  const virtualFiles = new Map();
  const rootNames = [];
  for (let i = 0; i < snippets.length; i += 1) {
    const fileName = join(virtualDir, `snippet-${i + 1}.mts`);
    virtualFiles.set(resolve(fileName), { snippet: snippets[i], index: i + 1 });
    rootNames.push(fileName);
  }

  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    baseUrl: pkgDir,
    paths: {
      'onehook-mr-onehook-client': [join(pkgDir, 'dist-types/index.d.ts')],
      'onehook-mr-onehook-client/manifest': [join(pkgDir, 'dist-types/manifest/index.d.ts')],
    },
    typeRoots: [join(pkgDir, 'node_modules/@types')],
    types: ['node'],
  };

  const host = ts.createCompilerHost(options, true);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  const origGetSourceFile = host.getSourceFile.bind(host);

  host.fileExists = (f) => virtualFiles.has(resolve(f)) || origFileExists(f);
  host.readFile = (f) => virtualFiles.get(resolve(f))?.snippet.code ?? origReadFile(f);
  host.getSourceFile = (f, languageVersion, onError) => {
    const entry = virtualFiles.get(resolve(f));
    if (entry) return ts.createSourceFile(f, entry.snippet.code, languageVersion);
    return origGetSourceFile(f, languageVersion, onError);
  };

  const program = ts.createProgram(rootNames, options, host);
  for (const fileName of rootNames) {
    const sf = program.getSourceFile(fileName);
    const meta = virtualFiles.get(resolve(fileName));
    const diagnostics = [
      ...program.getSyntacticDiagnostics(sf),
      ...program.getSemanticDiagnostics(sf),
    ];
    for (const d of diagnostics) {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      issues.push(`TypeScript snippet #${meta.index} (README line ${meta.snippet.line}): ${msg}`);
    }
  }
  return issues;
}

/**
 * Verifies `README.md` inside `pkgDir` against the package's manifest, OpenAPI spec, package.json,
 * runtime exports, and compiled TypeScript declarations. Returns an array of failure messages.
 */
export function verifyReadme(pkgDir, options = {}) {
  const issues = [];
  const readmePath = join(pkgDir, 'README.md');
  if (!existsSync(readmePath)) {
    return [`Missing ${readmePath}`];
  }
  const readme = readFileSync(readmePath, 'utf8');
  if (!readme.trim()) {
    return [`Empty ${readmePath}`];
  }
  if (options.sourceReadmePath) {
    if (!existsSync(options.sourceReadmePath)) {
      issues.push(`Missing source README at ${options.sourceReadmePath}`);
    } else if (readFileSync(options.sourceReadmePath, 'utf8') !== readme) {
      issues.push(`${readmePath} differs from ${options.sourceReadmePath} (run npm run build)`);
    }
  }

  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  if (!Array.isArray(pkg.files) || !pkg.files.includes('README.md')) {
    issues.push('package.json "files" must include "README.md"');
  }

  // 1. Package exports & OpenAPI assets
  for (const subpath of Object.keys(pkg.exports ?? {})) {
    if (subpath === '.') {
      if (!readme.includes(pkg.name)) issues.push(`README missing package name "${pkg.name}"`);
      continue;
    }
    if (!hasBacktickedToken(readme, subpath)) {
      issues.push(`README missing package export subpath \`${subpath}\``);
    }
  }
  const openApiDir = join(pkgDir, 'openapi');
  const openApiFiles = existsSync(openApiDir)
    ? readdirSync(openApiDir).filter((f) => f.endsWith('.openapi.json')).sort()
    : [];
  for (const file of openApiFiles) {
    if (!readme.includes(file)) {
      issues.push(`README missing OpenAPI file reference "${file}"`);
    }
  }

  // 2. Runtime & TypeScript exports
  const require = createRequire(join(pkgDir, 'package.json'));
  const rootRuntime = require(join(pkgDir, 'dist-cjs/index.js'));
  const manifestRuntime = require(join(pkgDir, 'dist-cjs/manifest/index.js'));
  const manifestJson = JSON.parse(readFileSync(join(pkgDir, 'manifest/api-manifest.json'), 'utf8'));
  const surface = inspectTypeScriptSurface(pkgDir);

  for (const name of [...Object.keys(rootRuntime), ...Object.keys(manifestRuntime)]) {
    if (!hasBacktickedToken(readme, name)) {
      issues.push(`README missing runtime export \`${name}\``);
    }
  }
  for (const name of [...surface.rootExports, ...surface.manifestExports]) {
    if (!hasBacktickedToken(readme, name)) {
      issues.push(`README missing TypeScript export \`${name}\``);
    }
  }
  for (const essentialMethod of ['send', 'destroy']) {
    if (!readme.includes(essentialMethod)) {
      issues.push(`README missing client method "${essentialMethod}"`);
    }
  }

  // 3. Operations, routes, commands, aggregated methods, status codes, parameters, OpenAPI error codes
  const openApiOps = new Map();
  const errorStatusesByName = new Map();
  for (const file of openApiFiles) {
    const doc = JSON.parse(readFileSync(join(openApiDir, file), 'utf8'));
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      for (const [method, op] of Object.entries(item)) {
        if (!op || typeof op !== 'object' || !op.operationId) continue;
        const successStatuses = Object.keys(op.responses ?? {}).filter((c) => c.startsWith('2')).sort();
        const errorStatuses = Object.keys(op.responses ?? {}).filter((c) => !c.startsWith('2')).sort();
        for (const res of Object.values(op.responses ?? {})) {
          const match = /^([A-Za-z0-9_]+)\s+(\d{3})\s+response/.exec(res?.description ?? '');
          if (match) {
            if (!errorStatusesByName.has(match[1])) errorStatusesByName.set(match[1], new Set());
            errorStatusesByName.get(match[1]).add(match[2]);
          }
        }
        openApiOps.set(op.operationId, {
          method: method.toUpperCase(),
          path,
          description: op.description ?? '',
          parameters: (op.parameters ?? []).map((p) => ({ in: p.in, name: p.name })),
          successStatus: successStatuses[0],
          allStatuses: [...successStatuses, ...errorStatuses],
        });
      }
    }
  }

  const manifestOps = manifestJson.operations ?? [];
  if (JSON.stringify(manifestOps) !== JSON.stringify(manifestRuntime.API_OPERATIONS)) {
    issues.push('manifest/api-manifest.json differs from dist-cjs/manifest/index.js API_OPERATIONS');
  }
  if (manifestOps.length !== openApiOps.size) {
    issues.push(`Manifest operation count (${manifestOps.length}) differs from OpenAPI (${openApiOps.size})`);
  }

  for (const op of manifestOps) {
    const api = openApiOps.get(op.operationId);
    if (!api) {
      issues.push(`Manifest operation ${op.operationId} missing from OpenAPI`);
      continue;
    }
    if (api.method !== op.method || api.path !== op.path) {
      issues.push(`Manifest ${op.operationId} (${op.method} ${op.path}) disagrees with OpenAPI (${api.method} ${api.path})`);
    }
    const commandName = `${op.operationId}Command`;
    const inputName = `${op.operationId}CommandInput`;
    const outputName = `${op.operationId}CommandOutput`;
    const methodName = camelCase(op.operationId);

    if (!surface.commandClasses.has(commandName)) {
      issues.push(`Expected command class ${commandName} not exported by dist-types`);
    }
    if (!surface.clientMethods.has(methodName)) {
      issues.push(`Expected aggregated method ${methodName} not present on MrOneHookService`);
    }

    const section = extractSection(readme, op.operationId, 3);
    if (!section) {
      issues.push(`README missing operation section ### \`${op.operationId}\``);
      continue;
    }
    const routePattern = new RegExp(`\\b${escapeRegExp(op.method)}\\s+${escapeRegExp(op.path)}(?=[\\s\`]|$)`);
    if (!routePattern.test(section)) {
      issues.push(`Operation section ${op.operationId} missing route "${op.method} ${op.path}"`);
    }
    if (!hasBacktickedToken(section, op.auth)) {
      issues.push(`Operation section ${op.operationId} missing auth mode \`${op.auth}\``);
    }
    if (api.successStatus && !hasBacktickedToken(section, api.successStatus)) {
      issues.push(`Operation section ${op.operationId} missing success status \`${api.successStatus}\``);
    }
    for (const sym of [commandName, inputName, outputName, methodName]) {
      if (!section.includes(sym)) {
        issues.push(`Operation section ${op.operationId} missing "${sym}"`);
      }
    }
    for (const param of api.parameters) {
      if (!section.includes(param.name)) {
        issues.push(`Operation section ${op.operationId} missing ${param.in} parameter "${param.name}"`);
      }
    }
    for (const code of extractOpenApiErrorCodes(api.description)) {
      if (!hasBacktickedToken(section, code)) {
        issues.push(`Operation section ${op.operationId} missing documented error code \`${code}\``);
      }
      if (!hasBacktickedToken(readme, code)) {
        issues.push(`README missing documented error code \`${code}\``);
      }
    }
  }

  for (const method of surface.clientMethods) {
    const expectedOpId = method.charAt(0).toUpperCase() + method.slice(1);
    if (!manifestOps.some((o) => o.operationId === expectedOpId)) {
      issues.push(`Undocumented MrOneHookService method "${method}" (not in manifest)`);
    }
  }

  // 4. Models & interfaces (all properties)
  for (const [modelName, props] of surface.modelInterfaces.entries()) {
    const section = extractSection(readme, modelName, 4);
    if (!section) {
      issues.push(`README missing model section #### \`${modelName}\``);
      continue;
    }
    for (const prop of props) {
      if (!hasBacktickedToken(section, prop)) {
        issues.push(`Model section ${modelName} missing property \`${prop}\``);
      }
    }
  }

  // 5. Enums (all keys and values)
  for (const [enumName, members] of surface.enums.entries()) {
    const section = extractSection(readme, enumName, 4);
    if (!section) {
      issues.push(`README missing enum section #### \`${enumName}\``);
      continue;
    }
    for (const { key, value } of members) {
      if (!hasBacktickedToken(section, key)) {
        issues.push(`Enum section ${enumName} missing key \`${key}\``);
      }
      if (!hasBacktickedToken(section, `"${value}"`)) {
        issues.push(`Enum section ${enumName} missing value \`"${value}"\``);
      }
    }
  }

  // 6. Errors (classes + properties, checked per error row in Modeled Exception Classes)
  const errorSection = extractSection(readme, 'Error Handling', 2);
  const modeledErrorsSection = extractSection(readme, 'Modeled Exception Classes', 3);
  if (!errorSection) {
    issues.push('README missing ## Error Handling section');
  } else if (!modeledErrorsSection) {
    issues.push('README missing ### Modeled Exception Classes section');
  } else {
    for (const [errorName, meta] of surface.errorClasses.entries()) {
      if (meta.base) {
        if (!hasBacktickedToken(errorSection, errorName)) {
          issues.push(`Error Handling section missing base exception class \`${errorName}\``);
        }
        continue;
      }
      const row = modeledErrorsSection
        .split(/\r?\n/)
        .find((line) => hasBacktickedToken(line, errorName));
      if (!row) {
        issues.push(`Modeled Exception Classes table missing row for \`${errorName}\``);
        continue;
      }
      if (meta.fault && !hasBacktickedToken(row, meta.fault)) {
        issues.push(`Modeled Exception Classes row for ${errorName} missing fault \`${meta.fault}\``);
      }
      for (const status of errorStatusesByName.get(errorName) ?? []) {
        if (!hasBacktickedToken(row, status)) {
          issues.push(`Modeled Exception Classes row for ${errorName} missing HTTP status \`${status}\``);
        }
      }
      for (const prop of meta.props) {
        if (!hasBacktickedToken(row, prop)) {
          issues.push(`Modeled Exception Classes row for ${errorName} missing property \`${prop}\``);
        }
      }
    }
  }

  // 7. Type-check all TypeScript examples in README
  if (!options.skipSnippets) {
    issues.push(...checkReadmeSnippets(pkgDir, readme, surface.ts));
  }

  return issues;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sdkDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const pkgDir = process.argv[2] ? resolve(process.argv[2]) : join(sdkDir, 'build/package');
  const sourceReadmePath = join(sdkDir, 'README.md');
  const issues = verifyReadme(pkgDir, { sourceReadmePath });
  if (issues.length > 0) {
    console.error(`[verify-readme] ${issues.length} issue(s) found:\n  - ${issues.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(`[verify-readme] ${pkgDir}/README.md covers all APIs, models, enums, errors, exports, and snippets`);
}
