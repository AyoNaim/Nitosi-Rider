import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(__dirname, '../assets');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

const chromeBin = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromeBin) {
  throw new Error('Headless Chromium binary not found. Set CHROME_PATH to rasterize SVG assets.');
}

function renderSvgToPng({ svgPath, outPath, size, fullBleedBg }) {
  let svg = fs.readFileSync(svgPath, 'utf8');
  if (fullBleedBg) {
    // Strip outer rounded rect rx and inner rounded rim on full-bleed launcher icon
    svg = svg.replace(/rx="112"/g, 'rx="0"').replace(/<rect id="inner-rim"[^>]*\/>\s*/g, '');
  }
  const encodedSvg = Buffer.from(svg, 'utf8').toString('base64');
  const html = `<!doctype html><html><body style="margin:0;padding:0;width:${size}px;height:${size}px;background:${fullBleedBg || 'transparent'};overflow:hidden;"><img src="data:image/svg+xml;base64,${encodedSvg}" width="${size}" height="${size}" style="display:block;" /></body></html>`;

  const tmpHtml = path.join('/tmp', `nitosi-asset-${path.basename(outPath)}.html`);
  fs.writeFileSync(tmpHtml, html, 'utf8');
  try {
    execFileSync(
      chromeBin,
      [
        '--headless',
        '--no-sandbox',
        '--disable-gpu',
        '--hide-scrollbars',
        `--window-size=${size},${size}`,
        '--default-background-color=00000000',
        `--screenshot=${outPath}`,
        `file://${tmpHtml}`,
      ],
      { stdio: 'pipe' },
    );
  } finally {
    fs.rmSync(tmpHtml, { force: true });
  }
}

const specs = [
  {
    svgPath: path.join(assetsDir, 'nitosi-rider-icon.svg'),
    outPath: path.join(assetsDir, 'icon.png'),
    size: 1024,
    fullBleedBg: '#22221F',
  },
  {
    svgPath: path.join(assetsDir, 'nitosi-rider-foreground.svg'),
    outPath: path.join(assetsDir, 'adaptive-icon.png'),
    size: 1024,
    fullBleedBg: null,
  },
  {
    svgPath: path.join(assetsDir, 'nitosi-rider-monochrome.svg'),
    outPath: path.join(assetsDir, 'monochrome-icon.png'),
    size: 1024,
    fullBleedBg: null,
  },
  {
    svgPath: path.join(assetsDir, 'nitosi-rider-splash.svg'),
    outPath: path.join(assetsDir, 'splash-icon.png'),
    size: 1024,
    fullBleedBg: null,
  },
  {
    svgPath: path.join(assetsDir, 'nitosi-rider-monochrome.svg'),
    outPath: path.join(assetsDir, 'notification-icon.png'),
    size: 96,
    fullBleedBg: null,
  },
];

for (const spec of specs) {
  renderSvgToPng(spec);
  const stat = fs.statSync(spec.outPath);
  console.log(`Generated ${path.relative(assetsDir, spec.outPath)} (${spec.size}x${spec.size}, ${stat.size} bytes)`);
}
