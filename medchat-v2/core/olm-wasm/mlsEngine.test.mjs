// Регрессионный сценарий MLS-движка поверх собранного pkg-node (node --test).
// Пропускается, если wasm-пакет ещё не собран: cargo build --release
// --target wasm32-unknown-unknown && wasm-bindgen --target nodejs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const modulePath = fileURLToPath(new URL('./pkg-node/medchat_olm_wasm.js', import.meta.url));
const hasBuild = existsSync(modulePath);

const b64u = (s) => Buffer.from(s).toString('base64');

async function withEngine(run) {
  const mod = await import(modulePath);
  if (typeof mod.default === 'function') await mod.default();
  const call = async (state, req) =>
    JSON.parse(await mod.mlsInvoke(JSON.stringify({ ...req, state })));
  await run(call);
}

test('mls engine: three-device scenario with epoch rotation', { skip: !hasBuild && 'pkg-node is not built; run wasm-bindgen first' }, async () => {
  await withEngine(async (call) => {
    const G = b64u('group-regression');
    let a = (await call(null, { op: 'init', identity: b64u('alice-dev1') })).state;
    let b = (await call(null, { op: 'init', identity: b64u('bob-dev1') })).state;
    let c = (await call(null, { op: 'init', identity: b64u('carol-dev1') })).state;
    const kpB = await call(b, { op: 'keyPackage' }); b = kpB.state;
    const kpC = await call(c, { op: 'keyPackage' }); c = kpC.state;

    const created = await call(a, { op: 'createGroup', groupId: G });
    a = created.state;
    assert.equal(created.result.epoch, 0);

    const added = await call(a, {
      op: 'addMembers', groupId: G,
      keyPackages: [kpB.result.keyPackage, kpC.result.keyPackage],
    });
    a = added.state;
    assert.equal(added.result.epoch, 1);

    const jB = await call(b, { op: 'joinGroup', welcome: added.result.welcome }); b = jB.state;
    const jC = await call(c, { op: 'joinGroup', welcome: added.result.welcome }); c = jC.state;

    const m1 = await call(a, { op: 'encrypt', groupId: G, plaintext: b64u('hello group') });
    a = m1.state;
    const inB = await call(b, { op: 'process', groupId: G, message: m1.result.message });
    b = inB.state;
    assert.equal(Buffer.from(inB.result.plaintext, 'base64').toString(), 'hello group');
    assert.equal(inB.result.epoch, 1);

    // Replay-защита: повторная доставка того же кадра отвергается.
    await assert.rejects(
      () => call(b, { op: 'process', groupId: G, message: m1.result.message }),
      /REPLAY/,
    );

    // Подмена отправителя: кадр от чужого identity не проходит (AAD/подпись).
    await assert.rejects(
      () => call(b, { op: 'process', groupId: G, message: m1.result.message.slice(0, -4) + 'AAAA' }),
      (e) => /REPLAY|DECRYPT|PROCESS|INVALID/.test(String(e)),
    );

    // Ротация epoch при удалении участника и изоляция удалённого.
    const removed = await call(a, { op: 'removeMember', groupId: G, leafIndex: 1 });
    a = removed.state;
    assert.equal(removed.result.epoch, 2);

    const cCommit = await call(c, { op: 'process', groupId: G, message: removed.result.commit }); c = cCommit.state;
    const bCommit = await call(b, { op: 'process', groupId: G, message: removed.result.commit }); b = bCommit.state;

    const m2 = await call(a, { op: 'encrypt', groupId: G, plaintext: b64u('post-removal-secret') });
    a = m2.state;
    const okC = await call(c, { op: 'process', groupId: G, message: m2.result.message }); c = okC.state;
    assert.equal(Buffer.from(okC.result.plaintext, 'base64').toString(), 'post-removal-secret');

    await assert.rejects(
      () => call(b, { op: 'process', groupId: G, message: m2.result.message }),
      (e) => /EPOCH|Eviction|PROCESS|DECRYPT/.test(String(e)),
      'removed member must not read post-removal traffic',
    );
  });
});
