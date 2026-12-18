// 카드뉴스 PNG 만들기: node docs/카드뉴스/render.mjs [--scale 2]
// cards.html의 .card마다 01.png … 를 이 폴더에 저장한다(기본 1080×1080, --scale 2면 2160×2160).
// 모든 카드를 세로로 이은 긴 그림 한 장(LONG)도 함께 만든다.
// 브라우저와 puppeteer-core는 e2e와 같은 것을 쓴다(CHROME 또는 .tools/browsers, rhwp-studio의 node_modules).
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const scaleArg = process.argv.indexOf('--scale');
const scale = scaleArg > 0 ? Number(process.argv[scaleArg + 1]) : 1;
const LONG = 'rhwp공동편집_소개.png';

function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const root = join(repo, '.tools', 'browsers', 'chrome-headless-shell');
  for (const v of existsSync(root) ? readdirSync(root) : []) {
    const p = join(root, v, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
    if (existsSync(p)) return p;
  }
  throw new Error('Chrome not found: set CHROME or install chrome-headless-shell into .tools/browsers');
}

const puppeteer = (await import(pathToFileURL(join(repo, 'vendor/rhwp/rhwp-studio/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js')).href)).default;
const browser = await puppeteer.launch({ executablePath: chromePath(), args: ['--allow-file-access-from-files'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 1200, deviceScaleFactor: scale });
  await page.goto(pathToFileURL(join(here, 'cards.html')).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const missing = await page.evaluate(() => [...document.fonts].filter((f) => f.status === 'error').map((f) => `${f.family} ${f.weight}`));
  if (missing.length) throw new Error(`fonts failed to load: ${missing.join(', ')}`);
  const cards = await page.$$('.card');
  for (let i = 0; i < cards.length; i++) {
    const name = `${String(i + 1).padStart(2, '0')}.png`;
    await cards[i].screenshot({ path: join(here, name) });
    console.log(name);
  }
  // 게시판용 긴 그림 한 장: 카드를 위에서 아래로 잇고 사이에 얇은 띠를 둔다.
  await page.addStyleTag({ content: 'body { padding: 0; background: #e2e8f0; } .card { margin: 0 0 20px; } .card:last-of-type { margin-bottom: 0; }' });
  await page.setViewport({ width: 1080, height: 1080, deviceScaleFactor: scale });
  await page.screenshot({ path: join(here, LONG), fullPage: true });
  console.log(LONG);
} finally {
  await browser.close();
}
