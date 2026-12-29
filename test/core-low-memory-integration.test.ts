import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { LibretroHost, type PX68KModule } from '../src/libretro-host';
import { buildCoreOptions } from '../src/core-options';

// SCSI の調査用コードが、SCSI を使わない通常起動でも番地0に観測用の命令列($13fc…)を
// 書いていた不具合の回帰テスト。番地0の値(本来 $00)を読むソフトが実在し、
// karatedo-f6 の F6.X は "move.b 0,(a0)+"(#0 の書き忘れ)でファイル名の終端に使うため、
// 「ファイルのオープンに失敗しました」で起動できなくなっていた。
const coreDir = process.env.WEBX68K_CORE_DIR || fileURLToPath(new URL('../public/core', import.meta.url));
const asset = (path: string) => readFileSync(fileURLToPath(new URL(`../public/${path}`, import.meta.url)));

/** 本番と同じグルーコードを Node 上で読み込む(golden-av-trace.test.ts と同じ方式)。 */
function coreFactory(): (options: Record<string, unknown>) => Promise<PX68KModule> {
  const path = join(coreDir, 'px68k_libretro.js');
  const module = { exports: {} as unknown };
  const wrapper = runInThisContext(
    `(function(module,exports,require,__filename,__dirname){${readFileSync(path, 'utf8')}\n})`,
    { filename: path },
  );
  wrapper(module, module.exports, createRequire(path), path, dirname(path));
  return module.exports as (options: Record<string, unknown>) => Promise<PX68KModule>;
}

it('SCSIなしで Human68k を起動しても、番地0〜9 に調査用スタブが書かれない', async () => {
  let now = 946684800000;
  const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData: () => {},
    }),
  } as unknown as HTMLCanvasElement;
  const host = new LibretroHost(canvas, () => {});
  const scope = globalThis as unknown as { PX68K?: unknown };
  const oldFactory = scope.PX68K;
  let mod: PX68KModule | null = null;
  scope.PX68K = async (options: Record<string, unknown>) => {
    mod = await coreFactory()({ ...options, locateFile: () => join(coreDir, 'px68k_libretro.wasm') });
    return mod;
  };
  // SCSI のベクタ設定エントリが実際に呼ばれたこと(=不具合の経路を通ったこと)の陽性対照。
  const logs: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((k) =>
    vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.join(' '))),
  );
  try {
    await host.init(asset('system/iplrom.dat'), asset('system/cgrom.dat'));
    const options = buildCoreOptions({
      cpuSpeed: '16Mhz',
      ramSize: '2MB',
      joyType1CoreValue: 'Default (2 Buttons)',
      joyType2CoreValue: 'Default (2 Buttons)',
    });
    for (const [key, value] of Object.entries(options)) host.setCoreOption(key, value);
    expect(host.loadGame(host.writeDiskImage('human302.xdf', asset('system/human302.xdf')))).toBe(true);
    for (let frame = 0; frame < 700; frame++) {
      now += 1000 / 60;
      host.runFrame();
    }
    expect(logs.some((l) => l.includes('RAMへドライバを組み立てる処理を飛ばす')), 'ベクタ設定エントリの到達').toBe(true);
    const peek = (mod as unknown as { _webx68k_peek8(addr: number): number })._webx68k_peek8;
    expect(Array.from({ length: 10 }, (_, i) => peek(i))).not.toEqual([
      0x13, 0xfc, 0x00, 0x06, 0x00, 0xe9, 0xf8, 0x02, 0x4e, 0x75,
    ]);
    expect(peek(0), '番地0(リセットベクタの先頭)').toBe(0x00);
  } finally {
    spies.forEach((s) => s.mockRestore());
    date.mockRestore();
    scope.PX68K = oldFactory;
  }
}, 60_000);
