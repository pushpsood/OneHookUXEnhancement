/**
 * Build-time documentation verification tests for onehook-mr-onehook-client.
 *
 * Ensures sdk/README.md (packaged as build/package/README.md) documents every API operation,
 * command, aggregated method, export, model interface & field, enum key & value, error class & code,
 * package export subpath, and that all TypeScript examples in README.md compile cleanly against the
 * assembled package. Also verifies negative cases so future API changes cannot silently drift.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkReadmeSnippets,
  extractSection,
  inspectTypeScriptSurface,
  verifyReadme,
} from '../scripts/verify-readme.mjs';

const sdkDir = fileURLToPath(new URL('..', import.meta.url));
const pkgDir = join(sdkDir, 'build/package');
const sourceReadmePath = join(sdkDir, 'README.md');

function withTempPackage(fn) {
  const work = mkdtempSync(join(tmpdir(), 'readme-verify-test-'));
  const copy = join(work, 'package');
  try {
    cpSync(pkgDir, copy, {
      recursive: true,
      filter: (src) => !src.endsWith('/node_modules') && !src.includes('/node_modules/'),
    });
    symlinkSync(join(pkgDir, 'node_modules'), join(copy, 'node_modules'), 'dir');
    return fn(copy);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test('assembled package README.md exists, matches sdk/README.md, and is included in package.json files', () => {
  const builtReadme = join(pkgDir, 'README.md');
  assert.ok(existsSync(builtReadme), 'build/package/README.md must exist');
  assert.equal(readFileSync(builtReadme, 'utf8'), readFileSync(sourceReadmePath, 'utf8'));
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('README.md'));
});

test('README.md passes full API, model, enum, error, export, and snippet verification', () => {
  const issues = verifyReadme(pkgDir, { sourceReadmePath });
  assert.deepEqual(issues, [], `Unexpected README verification issues:\n${issues.join('\n')}`);
});

test('README.md covers every TypeScript export, model field, enum member, and error class', () => {
  const readme = readFileSync(join(pkgDir, 'README.md'), 'utf8');
  const surface = inspectTypeScriptSurface(pkgDir);

  assert.ok(surface.rootExports.length >= 130, `Expected full root exports, got ${surface.rootExports.length}`);
  assert.deepEqual(surface.manifestExports, ['API_OPERATIONS', 'ApiAuth', 'ApiOperation']);
  assert.equal(surface.commandClasses.size, 15);
  assert.equal(surface.clientMethods.size, 15);
  assert.ok(surface.enums.size >= 17);
  assert.ok(surface.modelInterfaces.size >= 30);
  assert.ok(surface.errorClasses.size >= 14);

  for (const sym of [...surface.rootExports, ...surface.manifestExports]) {
    assert.ok(readme.includes(`\`${sym}\``), `Missing backticked symbol \`${sym}\``);
  }
  for (const [modelName, props] of surface.modelInterfaces.entries()) {
    const section = extractSection(readme, modelName, 4);
    assert.ok(section, `Missing model section #### \`${modelName}\``);
    for (const prop of props) {
      assert.ok(section.includes(`\`${prop}\``), `${modelName} missing \`${prop}\``);
    }
  }
  for (const [enumName, members] of surface.enums.entries()) {
    const section = extractSection(readme, enumName, 4);
    assert.ok(section, `Missing enum section #### \`${enumName}\``);
    for (const { key, value } of members) {
      assert.ok(section.includes(`\`${key}\``), `${enumName} missing key \`${key}\``);
      assert.ok(section.includes(`\`"${value}"\``), `${enumName} missing value \`"${value}"\``);
    }
  }
});

test('all TypeScript snippets in README.md compile cleanly against the built package', () => {
  const readme = readFileSync(join(pkgDir, 'README.md'), 'utf8');
  const issues = checkReadmeSnippets(pkgDir, readme);
  assert.deepEqual(issues, []);
});

test('verifyReadme catches missing operation docs, model properties, enum values, exports, and broken snippets', () => {
  withTempPackage((copy) => {
    const original = readFileSync(join(copy, 'README.md'), 'utf8');

    // 1. Missing operation section
    writeFileSync(join(copy, 'README.md'), original.replace('### `GetHealth`', '### `Removed`'));
    assert.ok(
      verifyReadme(copy, { skipSnippets: true }).some((i) => i.includes('GetHealth')),
      'must fail when an operation section is missing',
    );

    // 2. Missing model property
    writeFileSync(join(copy, 'README.md'), original.replace('`usedPercent`', '`renamedField`'));
    assert.ok(
      verifyReadme(copy, { skipSnippets: true }).some((i) => i.includes('usedPercent')),
      'must fail when a model property is missing',
    );

    // 3. Missing enum value
    writeFileSync(join(copy, 'README.md'), original.replace('`"Thinking"`', '`"Confused"`'));
    assert.ok(
      verifyReadme(copy, { skipSnippets: true }).some((i) => i.includes('Thinking')),
      'must fail when an enum value is missing',
    );

    // 4. Missing error code
    writeFileSync(join(copy, 'README.md'), original.replaceAll('`PRO_REQUIRED`', '`PRO_NEEDED`'));
    assert.ok(
      verifyReadme(copy, { skipSnippets: true }).some((i) => i.includes('PRO_REQUIRED')),
      'must fail when an OpenAPI error code is missing',
    );

    // 5. Missing header parameter in operation section
    writeFileSync(join(copy, 'README.md'), original.replaceAll('X-Attachment-Name', 'X-File-Name'));
    assert.ok(
      verifyReadme(copy, { skipSnippets: true }).some((i) => i.includes('X-Attachment-Name')),
      'must fail when a wire header parameter is missing from its operation section',
    );

    // 6. Missing error HTTP status in Modeled Exception Classes row
    writeFileSync(join(copy, 'README.md'), original.replace('| `UnsupportedMediaTypeError` | `415` |', '| `UnsupportedMediaTypeError` | `400` |'));
    assert.ok(
      verifyReadme(copy, { skipSnippets: true }).some((i) => i.includes('UnsupportedMediaTypeError') && i.includes('415')),
      'must fail when an error class HTTP status is missing or wrong',
    );

    // 7. Broken TypeScript snippet
    writeFileSync(
      join(copy, 'README.md'),
      `${original}\n\n\`\`\`ts\nimport { NonExistentSymbol } from "onehook-mr-onehook-client";\n\`\`\`\n`,
    );
    assert.ok(
      verifyReadme(copy).some((i) => i.includes('TypeScript snippet') && i.includes('NonExistentSymbol')),
      'must fail when a TypeScript example fails type-checking',
    );

    // 8. New undocumented operation added to OpenAPI / manifest
    writeFileSync(join(copy, 'README.md'), original);
    const manifestPath = join(copy, 'manifest/api-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.operations.push({
      operationId: 'FutureFeature',
      method: 'GET',
      path: '/api/member/future',
      service: 'mr-onehook',
      auth: 'cognito',
    });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    assert.ok(
      verifyReadme(copy, { skipSnippets: true }).some((i) => i.includes('FutureFeature') || i.includes('differs')),
      'must fail when a new API operation is added without documentation',
    );
  });
});
