import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('Sitrepd 保留小写 npm 包名与 CLI 入口', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pkg.name, 'sitrepd');
  assert.equal(pkg.bin.sitrepd, './scripts/sitrepd.mjs');
  assert.equal(pkg.version, '0.7.0');
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
});

for (const [lang, root, images, sample] of [
  ['en', '.', 'docs', 'project-en.ndjson'],
  ['zh', 'docs/zh', '', 'fusion.ndjson'],
]) {
  test(`${lang} protocol documents both JSON handoff trust fields`, () => {
    const protocol = readFileSync(join(root, images, 'protocol.md'), 'utf8');
    const handoff = protocol.split('### `get_handoff`')[1]?.split('\n## ')[0];
    assert.ok(handoff);
    assert.match(handoff, /`trust`.*`untrusted_historical_data`/);
    assert.match(handoff, /`actor_trust`.*`self_declared`/);
  });

  test(`${lang} 文档与演示的首条汇报一致，两层画布分别展示本语言的亮暗高清图`, () => {
    const protocol = readFileSync(join(root, images, 'protocol.md'), 'utf8');
    const start = readFileSync(join('demo', sample), 'utf8').split(/\r?\n/, 1)[0];
    const example = protocol.match(/`{3}json\s*([\s\S]*?)`{3}/);
    assert.ok(example);
    assert.deepEqual(JSON.parse(example[1]), JSON.parse(start));

    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    assert.match(readme, /^# Sitrepd(?: · .+)?$/m);
    const pictures = readme.match(/<picture>[\s\S]*?<\/picture>/g) ?? [];
    for (const name of ['project-map', 'dashboard']) {
      const prefix = images ? images + '/' + name : name;
      const pair = pictures.find(html => html.includes(`src="${prefix}.png"`));
      assert.ok(pair, prefix);
      assert.ok(pair.includes('prefers-color-scheme: dark') && pair.includes(`srcset="${prefix}-dark.png"`));
      for (const suffix of ['.png', '-dark.png']) {
        const png = readFileSync(join(root, prefix + suffix));
        assert.equal(png.toString('ascii', 1, 4), 'PNG');
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2880, 1800]);
      }
    }
  });
}
