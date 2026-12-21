import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const sourceRoot = path.join(root, 'src');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : [full];
  });
}

describe('v0.3.4 只保留粉色 AI 总结入口', () => {
  it('源码不再引用蓝色原生小助手的控制器、消息或接口', () => {
    const forbidden = /NativeAssistant|bili-ai-native|view\/conclusion\/|NATIVE_BILI_/;
    const hits = sourceFiles(sourceRoot)
      .filter((file) => forbidden.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file));
    expect(hits).toEqual([]);
  });

  it('工具栏控制器仅定义并渲染粉色 AI 总结按钮', () => {
    const button = fs.readFileSync(path.join(sourceRoot, 'content', 'button.ts'), 'utf8');
    expect(button).toContain("const BUTTON_ID = 'bili-ai-summary-trigger-btn'");
    expect(button).not.toContain('NATIVE_BUTTON_ID');
    expect(button).toContain('rgba(251, 114, 153, 0.08)');
    expect(button).not.toContain('AI 视频总结');
  });

  it('后台消息类型不再包含原生小助手请求，且发布版本已递增', () => {
    const types = fs.readFileSync(path.join(sourceRoot, 'shared', 'types.ts'), 'utf8');
    expect(types).not.toMatch(/BILI_NATIVE_|NATIVE_RESOLVE|NATIVE_CONCLUSION|NATIVE_FEEDBACK|NATIVE_DETAIL/);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public', 'manifest.json'), 'utf8')) as { version: string };
    const [major, minor, patch] = pkg.version.split('.').map(Number);
    expect(major > 0 || minor > 3 || (minor === 3 && patch >= 4)).toBe(true);
    expect(manifest.version).toBe(pkg.version);
  });
});
