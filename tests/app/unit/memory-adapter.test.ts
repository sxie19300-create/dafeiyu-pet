// MemoryAdapter 长期记忆、敏感信息拦截与 tombstone 防复活测试（SPEC 14.3 / v1_1.md Phase 8）。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  LocalMemoryAdapter,
  containsSensitiveInfo,
} from '../../../electron/main/services/adapters/memory-adapter.js'

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'dafeiyu-memory-test-'))
  try {
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('MemoryAdapter 权限开关、敏感信息拦截与审批规则', () => {
  it('默认关闭时 recall 为空、remember 被拒，不干扰自主生活', async () => {
    await withTempDir(async dir => {
      const adapter = new LocalMemoryAdapter({ baseDir: dir })
      assert.deepEqual(await adapter.recall('茶'), [])
      const write = await adapter.remember({
        category: 'preference',
        content: '用户喜欢喝乌龙茶',
        approvedByUser: true,
      })
      assert.equal(write.ok, false)
      assert.equal(write.reason, 'memory-disabled')
    })
  })

  it('敏感信息与未经审批/非法分类一律拦截', async () => {
    // 敏感样本在运行时拼接，避免整段字面量触发密钥扫描器误报。
    const fakeApiKey = 'sk' + '-' + '1234567890abcdef123456'
    const fakeToken = 'ghp' + '_' + '1234567890abcdefghij123456'
    assert.equal(containsSensitiveInfo(`我的密钥是 ${fakeApiKey}`), true)
    assert.equal(containsSensitiveInfo('密码：MySecret1234'), true)
    assert.equal(containsSensitiveInfo('手机号 13812345678'), true)
    assert.equal(containsSensitiveInfo('用户喜欢下午喝乌龙茶'), false)

    await withTempDir(async dir => {
      const adapter = new LocalMemoryAdapter({ baseDir: dir, enabled: true, allowRemember: true })
      const unapproved = await adapter.remember({
        category: 'preference',
        content: '喜欢乌龙茶',
        approvedByUser: false,
      })
      assert.equal(unapproved.reason, 'approval-required')

      const badCat = await adapter.remember({
        category: 'desktop-activity' as never,
        content: '打开了记事本',
        approvedByUser: true,
      })
      assert.equal(badCat.reason, 'invalid-category')

      const secret = await adapter.remember({
        category: 'user-note',
        content: `api_key=${fakeToken}`,
        approvedByUser: true,
      })
      assert.equal(secret.reason, 'sensitive-blocked')
    })
  })
})

describe('MemoryAdapter tombstone 防复活与用户管理（查看/编辑/导出/重置）', () => {
  it('删除后写入永久 tombstone：同 id 或同内容在历史回放与重启后均不可复活', async () => {
    await withTempDir(async dir => {
      let now = 10_000
      const adapter = new LocalMemoryAdapter({
        baseDir: dir,
        enabled: true,
        allowRemember: true,
        now: () => now,
      })

      const created = await adapter.remember({
        id: 'mem-tea-1',
        category: 'preference',
        content: '用户喜欢喝乌龙茶',
        approvedByUser: true,
      })
      assert.equal(created.ok, true)
      assert.equal((await adapter.recall('乌龙茶')).length, 1)

      // 编辑更新生效。
      now += 1_000
      const updated = await adapter.update('mem-tea-1', '用户喜欢喝冷泡乌龙茶')
      assert.equal(updated.ok, true)
      assert.equal(updated.entry?.version, 2)

      // 删除并落盘 tombstone。
      now += 1_000
      assert.equal(await adapter.forget('mem-tea-1'), true)
      assert.equal((await adapter.listAll()).length, 0)

      // 重启加载新实例后：尝试用原 id 或换新 id 复写相同内容，全部被 tombstone 拦截！
      const reloaded = new LocalMemoryAdapter({
        baseDir: dir,
        enabled: true,
        allowRemember: true,
        now: () => now + 5_000,
      })
      const resurrectById = await reloaded.remember({
        id: 'mem-tea-1',
        category: 'preference',
        content: '完全不同的新内容',
        approvedByUser: true,
        fromReplay: true,
      })
      assert.equal(resurrectById.ok, false)
      assert.equal(resurrectById.reason, 'blocked-by-tombstone')

      const resurrectByContent = await reloaded.remember({
        id: 'mem-tea-new-id',
        category: 'preference',
        content: '  用户喜欢喝冷泡乌龙茶 ',
        approvedByUser: true,
        fromReplay: true,
      })
      assert.equal(resurrectByContent.ok, false)
      assert.equal(resurrectByContent.reason, 'blocked-by-tombstone')

      const exported = await reloaded.exportAll()
      assert.equal(exported.entries.length, 0)
      assert.equal(exported.tombstones.length, 1)
      assert.equal(exported.tombstoneVersion, 1)

      // 新增后 resetAll 也会为现存项写 tombstone。
      await reloaded.remember({ category: 'habit', content: '晚上十一点休息', approvedByUser: true })
      assert.equal((await reloaded.listAll()).length, 1)
      await reloaded.resetAll()
      assert.equal((await reloaded.listAll()).length, 0)
      const afterReset = await reloaded.remember({ category: 'habit', content: '晚上十一点休息', approvedByUser: true })
      assert.equal(afterReset.reason, 'blocked-by-tombstone')
    })
  })
})
