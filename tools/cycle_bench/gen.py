# 產生 flash_syms.h（函式在韌體裡的位址）與 dataset.h（兩組比對用的動作資料）
import csv, subprocess
from paths import *
want=['filter_process','arm_fir_q15','arm_fir_f32','dtw_distance','dtw_distance_f32','dtw_distance_ff']
sym={}
for l in subprocess.check_output([BIN+'nm.exe', ELF],text=True).splitlines():
    p=l.split()
    if len(p)==3 and p[2] in want: sym[p[2]]=int(p[0],16)|1
open('flash_syms.h','w').write(''.join(f'#define A_{k} 0x{v:08x}u\n' for k,v in sym.items()))
a=[[((i*37+d*11)%255)-127 for d in range(3)] for i in range(32)]
b=[[((i*53+d*29+60)%255)-127 for d in range(3)] for i in range(32)]
rows=[list(map(int,r)) for r in list(csv.reader(open(P+'docs/swing-v12-COM5.csv')))[1:]]
hits=[i for i,r in enumerate(rows) if r[4]]
def seq(end):                                   # 跟 dtw_normalize() 一樣：每 2 筆平均，最大分量縮放到 127
    w=[[int(v/10/0.07) for v in r[1:4]] for r in rows[end-64:end]]
    t=[[int((w[2*i][d]+w[2*i+1][d])/2) for d in range(3)] for i in range(32)]
    pk=max(2143,max(abs(v) for r in t for v in r))
    return [[int(v*127/pk) for v in r] for r in t]
print('hits in recording',len(hits), 'samples', len(rows))
use=[h for h in hits if h>70][:2]
A=[a,seq(use[0])]; B=[b,seq(use[1])]
def c(n,X): return f'static const dtw_seq_t {n}[2] = {{'+','.join('{{'+','.join('{'+','.join(map(str,r))+'}' for r in s)+'}}' for s in X)+'};\n'
open('dataset.h','w').write(c('data_a',A)+c('data_b',B))
