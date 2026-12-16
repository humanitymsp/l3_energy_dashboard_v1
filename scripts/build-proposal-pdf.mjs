// Build PROPOSAL.pdf from PROPOSAL.md using marked + Microsoft Edge headless.
// Run: node scripts/build-proposal-pdf.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const mdPath = resolve(root, 'docs', 'PROPOSAL.md');
const htmlPath = resolve(root, 'docs', 'PROPOSAL.html');
const pdfPath = resolve(root, 'docs', 'PROPOSAL.pdf');

const { marked } = await import('marked');

const md = readFileSync(mdPath, 'utf8');
const body = marked.parse(md);

const css = `
  @page { size: Letter; margin: 18mm 16mm; }
  html, body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 10.5pt; color: #1a1a1a; line-height: 1.45; }
  h1 { font-size: 22pt; margin: 0 0 4pt 0; color: #0a3d62; border-bottom: 2px solid #0a3d62; padding-bottom: 4pt; }
  h2 { font-size: 15pt; margin: 18pt 0 6pt 0; color: #0a3d62; border-bottom: 1px solid #ccc; padding-bottom: 3pt; page-break-after: avoid; }
  h3 { font-size: 12pt; margin: 12pt 0 4pt 0; color: #1a4f7a; page-break-after: avoid; }
  p { margin: 4pt 0; }
  ul, ol { margin: 4pt 0 4pt 18pt; padding: 0; }
  li { margin: 2pt 0; }
  hr { border: 0; border-top: 1px solid #ddd; margin: 12pt 0; }
  table { border-collapse: collapse; width: 100%; margin: 6pt 0 10pt 0; font-size: 9.5pt; page-break-inside: avoid; }
  th, td { border: 1px solid #ccc; padding: 4pt 6pt; text-align: left; vertical-align: top; }
  th { background: #f0f4f8; color: #0a3d62; font-weight: 600; }
  td:last-child, th:last-child { text-align: right; }
  tr:nth-child(even) td { background: #fafbfc; }
  code { font-family: 'Consolas', monospace; background: #f4f4f4; padding: 1pt 4pt; border-radius: 2pt; font-size: 9.5pt; }
  strong { color: #0a3d62; }
  em { color: #555; }
  blockquote { border-left: 3px solid #0a3d62; margin: 6pt 0; padding: 2pt 10pt; background: #f7faff; color: #333; }
`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Energy & Utility Intelligence Platform — Client Proposal</title>
<style>${css}</style>
</head>
<body>
${body}
</body>
</html>`;

writeFileSync(htmlPath, html, 'utf8');
console.log('Wrote', htmlPath);

// Find Edge.
const candidates = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = candidates.find(p => existsSync(p));
if (!edge) {
  console.error('Microsoft Edge not found at expected paths.');
  process.exit(1);
}

const fileUrl = pathToFileURL(htmlPath).href;
console.log('Rendering PDF via Edge headless...');
execFileSync(edge, [
  '--headless=new',
  '--disable-gpu',
  '--no-pdf-header-footer',
  `--print-to-pdf=${pdfPath}`,
  fileUrl,
], { stdio: 'inherit' });

console.log('Wrote', pdfPath);
