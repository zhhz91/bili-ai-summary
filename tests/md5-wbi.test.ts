import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { md5 } from '../src/shared/md5';
import {
  extractWbiKeyFromUrl,
  getMixinKey,
  signWbiParams
} from '../src/background/bilibili';

describe('MD5 与 B 站 WBI 签名', () => {
  it('MD5 实现与 Node 原生 crypto 结果完全一致', () => {
    const samples = [
      '',
      'a',
      'abc',
      'message digest',
      'abcdefghijklmnopqrstuvwxyz',
      '中文UTF8测试字符串!@#$%^&*()',
      'aid=170001&cid=279786&wts=1702204169ea1db124af3c7062474693fa704f4ff8'
    ];

    for (const s of samples) {
      const expected = createHash('md5').update(s, 'utf8').digest('hex');
      expect(md5(s)).toBe(expected);
    }
  });

  it('正确提取 WBI Key 并按规范置换生成 32 位 mixinKey', () => {
    const imgKey = extractWbiKeyFromUrl(
      'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png'
    );
    const subKey = extractWbiKeyFromUrl(
      'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
    );
    expect(imgKey).toBe('7cd084941338484aae1ad9425b84077c');
    expect(subKey).toBe('4932caff0ff746eab6f01bf08b70ac45');

    // B 站公开文档标准用例期望值
    const mixinKey = getMixinKey(imgKey + subKey);
    expect(mixinKey).toBe('ea1db124af3c7062474693fa704f4ff8');
  });

  it('WBI 参数排序、过滤特殊字符并正确计算 w_rid', () => {
    const imgKey = '7cd084941338484aae1ad9425b84077c';
    const subKey = '4932caff0ff746eab6f01bf08b70ac45';
    const mixinKey = getMixinKey(imgKey + subKey);
    const wts = 1702204169;

    // 包含特殊字符 !'()* 与空格，验证过滤与 %20 编码
    const signed = signWbiParams(
      { foo: "114!'()*", bar: '5 14', baz: 1919810 },
      imgKey,
      subKey,
      wts
    );

    const expectedQuery = 'bar=5%2014&baz=1919810&foo=114&wts=1702204169';
    const expectedRid = createHash('md5')
      .update(expectedQuery + mixinKey, 'utf8')
      .digest('hex');

    expect(signed).toBe(`${expectedQuery}&w_rid=${expectedRid}`);
  });
});
