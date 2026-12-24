# 印出板子量到的週期。raw 檔由 run.gdb 從 RAM 讀出來；加檔名可另存 CSV
from paths import *
import struct,sys
raw=open('build/out.bin','rb').read(); m,n,base,_=struct.unpack_from('<4I',raw); print(hex(m),n,'空呼叫',base)
for i in range(n):
    nm,f,b,l,r=struct.unpack_from('<16s4I',raw,16+32*i); nm=nm.split(b'\0')[0].decode()
    fir=i<10; blk=nm.split('blk'); u=int(blk[1]) if len(blk)>1 else 6 if fir else 472
    print(f'{nm:16s} first {f if f<1<<31 else f-(1<<32):7d}  best {b if b<1<<31 else b-(1<<32):7d}  last {l if l<1<<31 else l-(1<<32):7d}   每{"軸" if fir else "格"} {(b if b<1<<31 else 0)/u:7.2f}   {b/80 if b<1<<31 else 0:8.2f} us  答案 {r}')
