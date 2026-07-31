import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ignoredDirectories = new Set(['.git', 'node_modules', 'output', 'dist']);
const ignoredFiles = new Set([
  path.join('scripts', 'scan-secrets.mjs'),
]);
const textExtensions = new Set([
  '.js', '.mjs', '.json', '.md', '.html', '.yml', '.yaml', '.txt',
  '.editorconfig', '.gitattributes', '.gitignore',
]);

const rules = [
  { name: 'Feishu App ID', pattern: /\bcli_[a-z0-9]{12,}\b/gi },
  { name: 'Feishu Base Token', pattern: /\bbascn[a-z0-9]{12,}\b/gi },
  { name: 'Feishu Table ID', pattern: /\btbl[a-z0-9]{12,}\b/gi },
  { name: 'Windows user path', pattern: /\b[A-Z]:\\Users\\[^\\\s]+/gi },
  { name: 'workspace absolute path', pattern: /\b[A-Z]:\\(?:codex|Claude_code)\\/gi },
  { name: 'non-empty App Secret literal', pattern: /appSecret\s*:\s*['"][^'"]{8,}['"]/gi },
];

function collectFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(fullPath));
    else files.push(fullPath);
  }
  return files;
}

const findings = [];
for (const fullPath of collectFiles(root)) {
  const relativePath = path.relative(root, fullPath);
  if (ignoredFiles.has(relativePath)) continue;
  const extension = path.extname(fullPath);
  if (!textExtensions.has(extension) && !textExtensions.has(path.basename(fullPath))) continue;

  const text = fs.readFileSync(fullPath, 'utf8');
  for (const rule of rules) {
    rule.pattern.lastIndex = 0;
    let match;
    while ((match = rule.pattern.exec(text))) {
      const line = text.slice(0, match.index).split(/\r?\n/).length;
      findings.push(`${relativePath}:${line} ${rule.name}`);
    }
  }
}

if (findings.length) {
  console.error('Potential secrets or personal paths found:');
  for (const finding of findings) console.error(`- ${finding}`);
  process.exit(1);
}

console.log('secret scan passed');
