#!/usr/bin/env node
// Generate invite codes for tarot.victorhkok.cn and optionally write them
// to the Cloudflare Worker secret USER_CODES.
//
// Usage:
//   node worker/scripts/gen-user-codes.mjs                 # init: 叶哥500 + 家人4x200 + 内测10x30
//   node worker/scripts/gen-user-codes.mjs --add 内测11:30  # add one user
//   node worker/scripts/gen-user-codes.mjs --add 家人05:200 --add 内测11:30
//   node worker/scripts/gen-user-codes.mjs --list           # show current codes
//   node worker/scripts/gen-user-codes.mjs --remove 内测03  # remove by name
//   node worker/scripts/gen-user-codes.mjs --write          # write to Cloudflare
//
// Codes are kept in worker/user-codes.local.json (gitignored). Keep a copy
// in Bitwarden too. --write needs either:
//   - wrangler logged in (wrangler secret put USER_CODES --name tarot), or
//   - env CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
import { randomInt } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const storePath = join(here, '..', 'user-codes.local.json')
const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newCode = () =>
  Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join('')

const load = () =>
  existsSync(storePath) ? JSON.parse(readFileSync(storePath, 'utf8')) : {}
const save = (data) =>
  writeFileSync(storePath, JSON.stringify(data, null, 2) + '\n')

const args = process.argv.slice(2)
let data = load()

if (Object.keys(data).length === 0 && !args.includes('--list')) {
  data = { [newCode()]: { name: '叶哥', dailyLimit: 500 } }
  for (let i = 1; i <= 4; i++)
    data[newCode()] = { name: `家人${String(i).padStart(2, '0')}`, dailyLimit: 200 }
  for (let i = 1; i <= 10; i++)
    data[newCode()] = { name: `内测${String(i).padStart(2, '0')}`, dailyLimit: 30 }
  console.log('已初始化邀请码清单')
}

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--add') {
    const [name, limit] = (args[++i] || '').split(':')
    if (!name) throw new Error('--add 格式：名称:每日上限，如 内测11:30')
    if (Object.values(data).some((v) => v.name === name))
      throw new Error(`已存在同名用户：${name}`)
    const code = newCode()
    data[code] = { name, dailyLimit: Number(limit) || 30 }
    console.log(`已添加 ${name}：${code}（${data[code].dailyLimit}次/天）`)
  } else if (args[i] === '--remove') {
    const name = args[++i]
    const entry = Object.entries(data).find(([, v]) => v.name === name)
    if (!entry) throw new Error(`找不到用户：${name}`)
    delete data[entry[0]]
    console.log(`已删除 ${name}`)
  }
}

save(data)

console.log('\n当前邀请码清单（一人一码，只发本人）：')
for (const [code, v] of Object.entries(data))
  console.log(`  ${v.name}\t${code}\t${v.dailyLimit}次/天`)
console.log(`\n清单已存 ${storePath}（勿提交 git，另存一份 Bitwarden）`)
console.log('\nUSER_CODES JSON（可整段复制到 Cloudflare 后台）：')
console.log(JSON.stringify(data))

if (args.includes('--write')) {
  const json = JSON.stringify(data)
  const token = process.env.CLOUDFLARE_API_TOKEN
  const account = process.env.CLOUDFLARE_ACCOUNT_ID
  if (token && account) {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/tarot/secrets`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'USER_CODES', text: json, type: 'secret_text' }),
      },
    )
    const body = await res.json()
    if (!body.success) throw new Error(`写入失败：${JSON.stringify(body.errors)}`)
    console.log('\n已通过 API 写入 Cloudflare 机密 USER_CODES，立即生效')
  } else {
    const r = spawnSync(
      'wrangler',
      ['secret', 'put', 'USER_CODES', '--name', 'tarot'],
      { input: json, stdio: ['pipe', 'inherit', 'inherit'] },
    )
    if (r.status !== 0)
      throw new Error(
        'wrangler 写入失败。先 wrangler login，或设置 CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID 后重试',
      )
    console.log('\n已通过 wrangler 写入 Cloudflare 机密 USER_CODES，立即生效')
  }
} else {
  console.log('\n未写入 Cloudflare。确认无误后加 --write 写入，或复制上面的 JSON 到后台手动填。')
}
