// Writing into a directory of the unprivileged restream user (it owns /var/lib/restream, so it may have put a link
// where root expects a directory). Root never touches such a path itself: a child running as that user does.
import { spawn } from 'node:child_process';

// Fixed script; the directory comes as an argument and the content on stdin.
const SCRIPT = [
  "const fs=require('node:fs'),path=require('node:path');const dir=process.argv[1];",
  "fs.mkdirSync(dir,{recursive:true,mode:0o750});",
  "const tmp=path.join(dir,'.request-'+process.pid+'.tmp');",
  "fs.writeFileSync(tmp,fs.readFileSync(0),{mode:0o640,flag:'wx'});",
  "fs.renameSync(tmp,path.join(dir,'request.json'));",
].join('');

/** Writes `<dir>/request.json` (atomically) as uid/gid. Resolves when written; rejects with the child's error. */
export function writeRequestAsUser(dir, content, { uid, gid, node = process.execPath }) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) { reject(new Error('invalid uid/gid')); return; }
    const child = spawn(node, ['-e', SCRIPT, dir], {
      uid, gid, cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve()
      : reject(new Error(`writing ${dir}/request.json failed: ${err.trim().split('\n').filter(Boolean).pop() ?? `exit ${code}`}`))));
    child.stdin.on('error', () => { /* the child failed early; close reports it */ });
    child.stdin.end(content);
  });
}
