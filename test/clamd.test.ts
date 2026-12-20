import assert from 'node:assert/strict'
import {test} from 'node:test'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {randomUUID} from 'node:crypto'
import {clamav} from '../src/registry/scanner.ts'

test('本地套接字按 clamd 版本和二进制帧格式检查，拒绝旧库或异常响应',async t=>{
  const path=process.platform==='win32'?'\\\\.\\pipe\\openskill-'+randomUUID():'/tmp/openskill-'+randomUUID()+'.sock'
  let version='ClamAV 1.5.0/31234/Wed Dec 16 09:00:00 2026'
  let response='stream: OK',scans=0
  const payload=Buffer.from('测试说明\n')
  const server=createServer(peer=>{
    let bytes=Buffer.alloc(0)
    peer.on('data',part=>{
      bytes=Buffer.concat([bytes,part])
      if(bytes.toString()==='zVERSION\0'){peer.end(version+'\0');return}
      if(bytes.length<10+8+payload.length)return
      assert.equal(bytes.subarray(0,10).toString(),'zINSTREAM\0')
      assert.equal(bytes.readUInt32BE(10),payload.length)
      assert.equal(bytes.readUInt32BE(bytes.length-4),0)
      assert.deepEqual(bytes.subarray(14,-4),payload)
      scans++
      peer.end(response+'\0')
    })
  })
  server.listen(path)
  await once(server,'listening')
  t.after(()=>server.close())
  const scan=clamav(path,()=>Date.parse('2026-12-16T10:00:00Z'))
  assert.equal((await scan(payload)).status,'clean')
  response='stream: Example FOUND'
  assert.equal((await scan(payload)).status,'infected')
  response='INSTREAM size limit exceeded. ERROR'
  await assert.rejects(scan(payload))
  version='ClamAV 1.5.0/31234/Mon Dec  7 09:00:00 2026'
  await assert.rejects(scan(payload))
  version='ClamAV 1.5.0'
  await assert.rejects(scan(payload))
  assert.equal(scans,3)
})
