import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const output = fileURLToPath(new URL('../../static/meeting/', import.meta.url));
await mkdir(join(output, 'assets'), { recursive: true });
// Stage on the same filesystem so Flask never reads a partly written manifest.
const stage = await mkdtemp(join(output, '.publish-'));
try {
    await build({ build: { outDir: stage } });
    for (const asset of await readdir(join(stage, 'assets'))) {
        await rename(join(stage, 'assets', asset), join(output, 'assets', asset));
    }
    await rename(join(stage, 'manifest.json'), join(output, 'manifest.json'));
} finally {
    await rm(stage, { recursive: true, force: true });
}

// pdf.js 在手机上解析 PDF 要用的资源：中文字符映射表、标准字体、图片解码（只有打开 PDF 时才下载）
const pdfjs = fileURLToPath(new URL('../node_modules/pdfjs-dist/', import.meta.url));
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
    await cp(join(pdfjs, dir), join(output, 'pdfjs', dir), { recursive: true, force: true });
}
